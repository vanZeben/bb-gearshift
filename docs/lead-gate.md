# Lead gate

The expensive model makes decisions; cheap models do the bulk work. On the hosts you list, the lead gate makes
that a rule instead of a suggestion.

## What it does

A **lead** is a top-level thread with Gearshift on, running on a host in the `leadGateHosts` setting. Gearshift
marks its Claude Code session with `GEARSHIFT_ROLE=lead`. The hook in `gate/lead-gate.mjs` then applies four
rules to the lead's own tool calls (sub-agent calls are never gated):

| Rule | What happens |
| --- | --- |
| Every worker names its model | An `Agent`/`Task` call without `model` is pinned: read, search and check jobs to `haiku`, code to `sonnet`, review and design to `opus`. `gearshift_spawn` roles always carry their policy model. |
| No bulk work in the lead | Denied, with a message naming the role to spawn: `Edit`/`Write`/`MultiEdit`/`NotebookEdit` outside handoff paths, `Glob`, `Grep` over a directory, shell searches (`rg`, `grep -r`, `git grep`, `find -name`, ...), MCP search tools (`*__search_*`, `*__query*`), and `Read` of more than ~2k tokens. A small known-path `Read` (or one with `limit` of ~150 lines) is fine. Thread storage, `/tmp` and `~/.claude` are handoff paths: always open. |
| Answers, not dumps | Worker briefs (Agent prompts and `gearshift_spawn` briefs) get a line asking for at most ~2k tokens: a summary plus file:line pointers. Returns over the cap are logged. |
| Measure | Every lead tool call, deny, pin, handoff and sub-agent return goes to `~/.claude/gearshift/gate.jsonl`. |

**Escape hatch:** `[solo]`, "do it yourself" or "no sub-agents" in the user's latest prompt lifts the bulk-work
rule for that prompt (logged as `solo:<reason>`). Home threads and projects in `offProjects` have Gearshift off,
so they are never leads. Children are never leads.

## Turn it on for a host

```sh
node gate/install.mjs                                   # on the host: copies the hook, adds it to ~/.claude/settings.json
bb plugin config gearshift set leadGateHosts host_abc   # threads that start after this are gated
node gate/report.mjs                                    # per-day numbers from the log
```

The hook entries run `node` only when `GEARSHIFT_ROLE=lead`, so the install costs nothing in other sessions.
`node gate/install.mjs --uninstall` removes them; clearing `leadGateHosts` turns the gate off without touching the
host. The env is set when a thread's session starts, so a thread already running keeps its state until it
restarts.

## Baseline

`scripts/gate-baseline.py [from] [to]` reads the host's Claude Code transcripts and prints lead tool calls by model,
the shell calls that were searches, big reads, handoffs per day (Agent, gearshift_spawn, `bb thread spawn`) and
how many Agent calls named no model. Cost by model and role and the rewake share come from Studio Meter.
