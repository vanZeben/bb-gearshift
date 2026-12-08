#!/usr/bin/env node
// Installs the lead gate into Claude Code on this host: copies lead-gate.mjs to ~/.claude/gearshift/ and adds
// PreToolUse/PostToolUse entries to ~/.claude/settings.json. Idempotent; other hooks are left alone.
// The hook only acts in sessions where Gearshift set GEARSHIFT_ROLE=lead (hosts in the leadGateHosts setting).
// Usage: node gate/install.mjs [--uninstall] [--settings <path>]
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARK = '/.claude/gearshift/lead-gate.mjs';
const cmd = (mode) => `[ "$GEARSHIFT_ROLE" = lead ] && node "$HOME${MARK}" ${mode} || true`;
export const GATE_HOOKS = {
  PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd('pre'), timeout: 3 }] }],
  PostToolUse: [{ matcher: 'Agent|Task', hooks: [{ type: 'command', command: cmd('post'), timeout: 3 }] }],
};
const ours = (h) => typeof h?.command === 'string' && h.command.includes(MARK);

export function mergeGate(settings, install = true) {
  const next = { ...(settings ?? {}) };
  const hooks = { ...(next.hooks ?? {}) };
  for (const [ev, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !ours(h)) } : g))
      .filter((g) => !(Array.isArray(g?.hooks) && g.hooks.length === 0));
    if (kept.length) hooks[ev] = kept; else delete hooks[ev];
  }
  if (install) for (const [ev, groups] of Object.entries(GATE_HOOKS)) hooks[ev] = [...(hooks[ev] ?? []), ...groups];
  next.hooks = hooks;
  return next;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const uninstall = args.includes('--uninstall');
  const i = args.indexOf('--settings');
  const settingsPath = i >= 0 ? args[i + 1] : join(homedir(), '.claude', 'settings.json');
  const target = join(homedir(), MARK.slice(1));
  if (!uninstall) {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'lead-gate.mjs'), target);
  }
  const cur = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  const tmp = `${settingsPath}.gearshift-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(mergeGate(cur, !uninstall), null, 2)}\n`);
  renameSync(tmp, settingsPath);
  console.log(`${uninstall ? 'removed' : 'installed'} lead gate (${settingsPath}${uninstall ? '' : `, ${target}`})`);
}
