#!/usr/bin/env node
// Per-day numbers from the lead gate log: lead tool calls, denies by reason, pinned spawns by job,
// handoffs, and sub-agent returns over the cap. Cost by model/role and rewake share come from Studio Meter.
// Usage: node gate/report.mjs [--log <path>] [--json]
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function summarize(lines) {
  const days = new Map();
  const day = (d) => days.get(d) ?? days.set(d, { day: d, leadCalls: 0, denies: {}, solo: 0, pins: {}, handoffs: 0, returns: 0, overCap: 0, returnTokens: 0, leads: new Set() }).get(d);
  for (const l of lines) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    const d = day(String(e.ts).slice(0, 10));
    if (e.thread) d.leads.add(e.thread);
    if (e.kind === 'pre') {
      d.leadCalls++;
      if (e.verdict === 'deny') d.denies[e.reason] = (d.denies[e.reason] ?? 0) + 1;
      if (String(e.reason).startsWith('solo:')) d.solo++;
      if (e.verdict === 'pin') d.pins[e.job] = (d.pins[e.job] ?? 0) + 1;
      if (e.handoff) d.handoffs++;
    } else if (e.kind === 'return') { d.returns++; d.returnTokens += e.tokens ?? 0; if (e.over_cap) d.overCap++; }
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day)).map((d) => ({ ...d, leads: d.leads.size }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2);
  const i = a.indexOf('--log');
  const path = i >= 0 ? a[i + 1] : join(homedir(), '.claude', 'gearshift', 'gate.jsonl');
  let raw = '';
  try { raw = readFileSync(path, 'utf8'); } catch { console.error(`no gate log at ${path}`); process.exit(1); }
  const rows = summarize(raw.split('\n'));
  if (a.includes('--json')) console.log(JSON.stringify(rows, null, 1));
  else for (const r of rows) console.log(`${r.day}  leads ${r.leads}  calls ${r.leadCalls}  handoffs ${r.handoffs}  denies ${JSON.stringify(r.denies)}  solo ${r.solo}  pins ${JSON.stringify(r.pins)}  returns ${r.returns} (over cap ${r.overCap})`);
}
