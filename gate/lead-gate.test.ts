import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs hook, no types
import { agentJob, judge, lastUserPrompt, post, pre, RETURN_RULE } from "./lead-gate.mjs";
// @ts-expect-error plain .mjs
import { mergeGate } from "./install.mjs";
// @ts-expect-error plain .mjs
import { summarize } from "./report.mjs";
import { RETURN_RULE as SERVER_RULE } from "../lib/team";

const dir = mkdtempSync(join(tmpdir(), "gs-gate-"));
const workRoot = join(process.cwd(), "node_modules", ".gate-test"); mkdirSync(workRoot, { recursive: true });
const work = mkdtempSync(join(workRoot, "w-")); // a repo outside the handoff roots (/tmp is one)
const big = join(work, "big.ts"); writeFileSync(big, "x".repeat(20_000));
const small = join(work, "small.ts"); writeFileSync(small, "export const a = 1;\n");
const logFile = join(dir, "gate.jsonl");
const env = { GEARSHIFT_ROLE: "lead", GEARSHIFT_GATE_LOG: logFile, BB_THREAD_STORAGE: join(dir, "storage"), BB_THREAD_ID: "thr_lead", HOME: join(dir, "home") };
const transcript = (prompt: string) => {
  const p = join(dir, `t-${Math.random()}.jsonl`);
  writeFileSync(p, [
    JSON.stringify({ type: "user", message: { content: prompt } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } }),
  ].join("\n") + "\n");
  return p;
};
const call = (tool_name: string, tool_input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ tool_name, tool_input, cwd: work, session_id: "s1", transcript_path: transcript("fix the bug"), ...extra });
const decision = (o: unknown) => (o as { hookSpecificOutput?: { permissionDecision?: string } } | null)?.hookSpecificOutput?.permissionDecision ?? null;

describe("lead gate", () => {
  it("does nothing outside a lead session or for sub-agent calls", () => {
    expect(pre(call("Edit", { file_path: big }), { ...env, GEARSHIFT_ROLE: "" })).toBeNull();
    expect(pre(call("Edit", { file_path: big }, { agent_id: "a1" }), env)).toBeNull();
  });
  it("denies edits outside handoff paths, allows them in thread storage and /tmp", () => {
    expect(decision(pre(call("Edit", { file_path: small }), env))).toBe("deny");
    expect(pre(call("Write", { file_path: join(env.BB_THREAD_STORAGE, "plan.md") }), env)).toBeNull();
    expect(pre(call("Write", { file_path: "/tmp/x/handoff.md" }), env)).toBeNull();
  });
  it("denies multi-file search and allows a single-file grep", () => {
    expect(decision(pre(call("Glob", { pattern: "**/*.ts" }), env))).toBe("deny");
    expect(decision(pre(call("Grep", { pattern: "x", path: work }), env))).toBe("deny");
    expect(pre(call("Grep", { pattern: "x", path: small }), env)).toBeNull();
    expect(decision(pre(call("Bash", { command: "rg -n foo src" }), env))).toBe("deny");
    expect(decision(pre(call("Bash", { command: "grep -rn foo ." }), env))).toBe("deny");
    expect(decision(pre(call("Bash", { command: "find . -name '*.ts'" }), env))).toBe("deny");
    expect(decision(pre(call("mcp__vault__search_notes", { query: "x" }), env))).toBe("deny");
    expect(pre(call("Bash", { command: "bb thread status thr_x && git status" }), env)).toBeNull();
    expect(pre(call("mcp__vault__read_note", { path: "a" }), env)).toBeNull();
  });
  it("allows small known-path reads and denies big ones unless limited", () => {
    expect(pre(call("Read", { file_path: small }), env)).toBeNull();
    expect(decision(pre(call("Read", { file_path: big }), env))).toBe("deny");
    expect(pre(call("Read", { file_path: big, limit: 100 }), env)).toBeNull();
    const handoff = join(dir, "storage", "result.md");
    expect(pre(call("Read", { file_path: handoff }), env)).toBeNull();
  });
  it("lifts the bulk-work rule for a [solo] or 'do it yourself' prompt", () => {
    expect(pre(call("Edit", { file_path: small }, { transcript_path: transcript("[solo] rename it") }), env)).toBeNull();
    expect(pre(call("Glob", { pattern: "*" }, { transcript_path: transcript("just do it yourself please") }), env)).toBeNull();
    expect(lastUserPrompt(transcript("hello"))).toBe("hello");
  });
  it("pins an unnamed Agent call to its job's model and adds the return cap", () => {
    const out = pre(call("Agent", { description: "Find where routing is configured", prompt: "search the repo" }), env) as { hookSpecificOutput: { updatedInput: { model: string; prompt: string } } };
    expect(out.hookSpecificOutput.updatedInput.model).toBe("haiku");
    expect(out.hookSpecificOutput.updatedInput.prompt).toContain(RETURN_RULE);
    const named = pre(call("Agent", { description: "x", prompt: "y", model: "opus" }), env) as { hookSpecificOutput: { updatedInput: { model: string } } };
    expect(named.hookSpecificOutput.updatedInput.model).toBe("opus");
    expect(agentJob({ description: "Implement the parser", prompt: "" })).toBe("code");
    expect(agentJob({ subagent_type: "Explore", description: "Implement" })).toBe("read");
    expect(agentJob({ description: "Review the diff", prompt: "" })).toBe("judge");
  });
  it("keeps the return rule equal to the server's", () => { expect(RETURN_RULE).toBe(SERVER_RULE); });
  it("logs every lead call and over-cap returns, and the report counts them", () => {
    post({ tool_name: "Agent", tool_input: { model: "haiku" }, tool_response: { content: [{ type: "text", text: "y".repeat(10_000) }] }, session_id: "s1" }, env);
    const rows = summarize(readFileSync(logFile, "utf8").split("\n"));
    const r = rows.at(-1);
    expect(r.leadCalls).toBeGreaterThan(10);
    expect(r.denies.multi_file_search).toBeGreaterThan(0);
    expect(r.handoffs).toBeGreaterThan(0);
    expect(r.overCap).toBe(1);
    expect(judge(call("gearshift_spawn", { role: "explore" }), env).handoff).toBe(true);
  });
});

describe("install", () => {
  it("adds its hooks once, keeps other hooks, and removes only its own", () => {
    const base = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node /opt/aria-hooks/budget-guard.mjs" }] }] } };
    const once = mergeGate(base);
    const twice = mergeGate(once);
    expect(twice).toEqual(once);
    expect(once.hooks.PreToolUse).toHaveLength(2);
    expect(once.hooks.PostToolUse).toHaveLength(1);
    expect(mergeGate(once, false)).toEqual(base);
  });
});
