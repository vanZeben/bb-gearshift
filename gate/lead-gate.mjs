#!/usr/bin/env node
// Gearshift lead gate: a Claude Code hook for lead threads. Gearshift marks a lead by contributing
// GEARSHIFT_ROLE=lead to its session (only on hosts in the leadGateHosts setting); anywhere else this
// script does nothing. Rules (docs/lead-gate.md):
//   1. every Agent/Task call names a model: an unnamed one is pinned (read/search/check -> haiku, code -> sonnet)
//   2. the lead does no bulk work: multi-file search, reads over ~2k tokens, file edits are denied
//   3. sub-agents are asked for answers, not dumps (~2k tokens), and over-cap returns are logged
//   4. every lead tool call is logged, so the numbers can be measured before and after
// "[solo]" or "do it yourself" in the user's latest prompt lifts rule 2 for that prompt.
// Usage: node lead-gate.mjs pre|post  (stdin: the hook input). Fails open: any error -> exit 0, no output.
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const READ_CAP_TOKENS = 2000;
export const RETURN_CAP_TOKENS = 2000;
const BYTES_PER_TOKEN = 4;
const LINE_TOKENS = 12; // a code line is ~10-15 tokens
export const RETURN_RULE = `Return an answer, not a dump: at most about ${RETURN_CAP_TOKENS} tokens, a short summary plus file:line pointers. Write anything longer to a file and return its path.`;

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const SOLO_RX = /\[solo\]|\bdo it yourself\b|\bno sub-?agents\b/i;
// Shell commands that search many files.
const BASH_SEARCH_RX = /(^|[|;&(]\s*|\bxargs\s+)(rg|ag|ack|fd|git\s+grep|grep\s+(-\w*[rR]\w*|--recursive)|find\s+\S+.*\s-(name|iname|path|regex|type|exec|newer|mtime|size)\b)/;
// MCP tools that search across many documents (vault search_notes, Slack/Confluence/Gmail search, ...).
const MCP_SEARCH_RX = /^mcp__.+__(.*_)?(search|query)(_\w+)?$/i;
const CHEAP_RX = /\b(explore|search|find|locate|look ?up|lookup|read|scan|grep|list|check|verify|qa|test|audit|inventory|summari[sz]e|gather|survey)\b/i;
const CODE_RX = /\b(implement|build|write|edit|fix|refactor|change|add|create|update|migrate|port|wire)\b/i;
const JUDGE_RX = /\b(review|judge|critique|architect|design|decide|plan)\b/i;

const env0 = process.env;
export const isLead = (env = env0) => env.GEARSHIFT_ROLE === 'lead';
const logPath = (env = env0) => env.GEARSHIFT_GATE_LOG || join(env.HOME || homedir(), '.claude', 'gearshift', 'gate.jsonl');

export function log(fields, env = env0) {
  try {
    const p = logPath(env);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, `${JSON.stringify({ ts: new Date().toISOString(), thread: env.BB_THREAD_ID ?? null, ...fields })}\n`);
  } catch { /* best effort */ }
}

/** The latest prompt the user typed, from the tail of the transcript. Null when unknown. */
export function lastUserPrompt(transcriptPath, maxBytes = 512 * 1024) {
  if (!transcriptPath) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = statSync(transcriptPath).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.includes('"user"')) continue;
      let e; try { e = JSON.parse(l); } catch { continue; }
      if (e.type !== 'user' || e.isSidechain || e.isMeta) continue;
      const c = e.message?.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) {
        if (c.some((b) => b?.type === 'tool_result')) continue;
        const t = c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
        if (t) return t;
      }
    }
  } catch { /* unknown */ } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
  return null;
}

const expandHome = (p, env) => String(p).replace(/^~(?=\/|$)/, env.HOME || homedir());
/** Handoff and scratch locations the lead may always read and write: thread storage, /tmp, ~/.claude. */
export function handoffPath(file, cwd, env = env0) {
  if (!file) return false;
  const abs = isAbsolute(file) ? resolve(file) : resolve(cwd || '/', file);
  const roots = [env.BB_THREAD_STORAGE, '/tmp', join(env.HOME || homedir(), '.claude'), ...(env.GEARSHIFT_GATE_ALLOW || '').split(':')]
    .filter(Boolean).map((r) => resolve(expandHome(r, env)));
  return roots.some((r) => abs === r || abs.startsWith(`${r}/`));
}

/** Estimated tokens a Read call brings into context. Null when the file can't be sized. */
export function readTokens(input, cwd) {
  const file = input?.file_path;
  if (!file) return null;
  const abs = isAbsolute(file) ? file : resolve(cwd || '/', file);
  let size;
  try { size = statSync(abs).size; } catch { return null; }
  const whole = Math.ceil(size / BYTES_PER_TOKEN);
  const limit = Number(input.limit);
  return Number.isFinite(limit) && limit > 0 ? Math.min(whole, limit * LINE_TOKENS) : whole;
}

/** Which job a sub-agent call is, for its default model. */
export function agentJob(ti) {
  const type = String(ti?.subagent_type || '');
  if (/^explore$/i.test(type)) return 'read';
  if (/^plan$/i.test(type)) return 'judge';
  const head = `${ti?.description || ''}\n${String(ti?.prompt || '').slice(0, 400)}`;
  if (CODE_RX.test(ti?.description || '')) return 'code';
  if (JUDGE_RX.test(ti?.description || '')) return 'judge';
  if (CHEAP_RX.test(head)) return 'read';
  if (CODE_RX.test(head)) return 'code';
  if (JUDGE_RX.test(head)) return 'judge';
  return 'read';
}
export const JOB_MODEL = { read: 'haiku', code: 'sonnet', judge: 'opus' };

const delegate = (what) => `Gearshift lead gate: ${what} is bulk work, and the lead plans, splits, unblocks and synthesizes instead. `
  + 'Hand it to a worker: gearshift_spawn role=explore (Haiku) to read and search, qa or verify (Haiku) to check, implement (Sonnet) to edit; '
  + 'or the Agent tool with model "haiku" (read/search/check) or "sonnet" (code). Batch every question for one worker into one spawn. '
  + `A single known-path Read under ~${READ_CAP_TOKENS} tokens (or a Read with limit of about 150 lines) is fine, and handoff files in thread storage or /tmp are always open. `
  + 'If the user wants you to do it yourself, they put [solo] in their prompt.';
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

/** What the gate says about one lead tool call: { verdict: allow|deny|pin, reason, ...metrics, out? }. */
export function judge(input, env = env0) {
  const tool = String(input?.tool_name || '');
  const ti = input?.tool_input || {};
  const cwd = input?.cwd;
  if (AGENT_TOOLS.has(tool)) {
    const prompt = String(ti.prompt || '');
    const job = agentJob(ti);
    const model = ti.model || JOB_MODEL[job];
    const updated = { ...ti, model, prompt: prompt.includes(RETURN_RULE) ? prompt : `${prompt}\n\n${RETURN_RULE}` };
    return { verdict: ti.model ? 'allow' : 'pin', reason: ti.model ? 'named_model' : `pinned_${job}`, model, job, handoff: true,
      out: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: updated } } };
  }
  if (tool.endsWith('gearshift_spawn')) return { verdict: 'allow', reason: 'spawn', handoff: true, role: ti.role ?? null };
  const solo = () => SOLO_RX.test(lastUserPrompt(input?.transcript_path) || '');
  const gated = (reason, what, extra = {}) => solo() ? { verdict: 'allow', reason: `solo:${reason}`, ...extra } : { verdict: 'deny', reason, ...extra, out: deny(delegate(what)) };
  if (EDIT_TOOLS.has(tool)) {
    const file = ti.file_path || ti.notebook_path;
    if (handoffPath(file, cwd, env)) return { verdict: 'allow', reason: 'handoff_path' };
    return gated('edit', 'Editing files');
  }
  if (tool === 'Glob') return gated('multi_file_search', 'Searching across files');
  if (tool === 'Grep') {
    const p = ti.path ? (isAbsolute(ti.path) ? ti.path : resolve(cwd || '/', ti.path)) : null;
    let single = false;
    try { single = !!p && statSync(p).isFile(); } catch { /* not a file */ }
    if (single || handoffPath(p, cwd, env)) return { verdict: 'allow', reason: 'single_file_grep' };
    return gated('multi_file_search', 'Searching across files');
  }
  if (tool === 'Read') {
    const tokens = readTokens(ti, cwd);
    if (handoffPath(ti.file_path, cwd, env)) return { verdict: 'allow', reason: 'handoff_path', tokens };
    if (tokens !== null && tokens > READ_CAP_TOKENS) return gated('big_read', `Reading ~${tokens} tokens`, { tokens });
    return { verdict: 'allow', reason: 'small_read', tokens };
  }
  if (tool === 'Bash') {
    const cmd = String(ti.command || '');
    if (BASH_SEARCH_RX.test(cmd)) return gated('multi_file_search', 'Searching across files from the shell');
    return { verdict: 'allow', reason: 'bash' };
  }
  if (MCP_SEARCH_RX.test(tool)) return gated('multi_doc_search', `Searching (${tool.split('__').pop()})`);
  return { verdict: 'allow', reason: 'other' };
}

export function pre(input, env = env0) {
  if (!isLead(env) || !input || input.agent_id || input.agentId) return null; // sub-agents and non-leads are never gated
  const r = judge(input, env);
  const { out, ...fields } = r;
  log({ kind: 'pre', session: input.session_id ?? null, tool: input.tool_name, ...fields }, env);
  return out ?? null;
}

/** Sub-agent returns: log their size against the cap (the cap itself is asked for in the prompt). */
export function post(input, env = env0) {
  if (!isLead(env) || !input || input.agent_id || input.agentId || !AGENT_TOOLS.has(input.tool_name)) return null;
  const r = input.tool_response;
  const text = typeof r === 'string' ? r : Array.isArray(r?.content) ? r.content.map((b) => b?.text || '').join('') : JSON.stringify(r ?? '');
  const tokens = Math.ceil(text.length / BYTES_PER_TOKEN);
  log({ kind: 'return', session: input.session_id ?? null, tool: input.tool_name, model: input.tool_input?.model ?? null, tokens, over_cap: tokens > RETURN_CAP_TOKENS }, env);
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  setTimeout(() => process.exit(0), 2500);
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || '{}');
    const out = process.argv[2] === 'post' ? post(input) : pre(input);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch { /* fail open */ }
  process.exit(0);
}
