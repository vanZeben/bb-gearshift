# Baseline from Claude Code transcripts on this host: lead tool calls, handoffs per day, by model.
import json, os, sys, glob, collections, datetime
root = os.path.expanduser('~/.claude/projects')
since = sys.argv[1] if len(sys.argv) > 1 else '2026-11-08'
until = sys.argv[2] if len(sys.argv) > 2 else '2026-12-07'
tools = collections.Counter(); tools_opus = collections.Counter()
hand = collections.Counter(); hand_kind = collections.Counter()
agent_model = collections.Counter()
lead_calls_day = collections.Counter(); sessions = set(); opus_sessions = set()
bash_class = collections.Counter()
big_reads = 0; reads = 0
SEARCH = ('rg ', 'grep -r', 'grep -R', 'grep -rn', 'git grep', 'find ', 'ag ')
for f in glob.glob(f'{root}/*/*.jsonl'):  # main sessions only; sub-agent transcripts live in */subagents/
    try: fh = open(f)
    except: continue
    model = None
    for line in fh:
        if '"tool_use"' not in line and '"model"' not in line: continue
        try: e = json.loads(line)
        except: continue
        if e.get('type') != 'assistant' or e.get('isSidechain'): continue
        ts = (e.get('timestamp') or '')[:10]
        if not (since <= ts <= until): continue
        m = e.get('message') or {}
        model = m.get('model') or model
        for c in m.get('content') or []:
            if not isinstance(c, dict) or c.get('type') != 'tool_use': continue
            n = c.get('name', ''); i = c.get('input') or {}
            fam = 'opus' if model and 'opus' in model else 'sonnet' if model and 'sonnet' in model else 'haiku' if model and 'haiku' in model else 'other'
            tools[(fam, n if not n.startswith('mcp__') else 'mcp:' + n.split('__')[1] + ':' + n.split('__')[-1])] += 1
            sessions.add(f); lead_calls_day[ts] += 1
            if fam == 'opus': opus_sessions.add(f)
            if n in ('Agent', 'Task'):
                hand[ts] += 1; hand_kind['Agent'] += 1; agent_model[i.get('model') or '(none: inherits lead)'] += 1
            elif n.endswith('gearshift_spawn'):
                hand[ts] += 1; hand_kind['gearshift_spawn'] += 1
            elif n == 'Bash':
                cmd = str(i.get('command', ''))
                if 'bb thread spawn' in cmd or 'spawn-child' in cmd: hand[ts] += 1; hand_kind['bb thread spawn'] += 1
                k = 'search' if any(s in cmd for s in SEARCH) else 'bb/gh/git' if cmd.lstrip().startswith(('bb ', 'gh ', 'git ', 'cd ')) else 'other'
                bash_class[(fam, k)] += 1
            elif n == 'Read':
                reads += 1
                lim = i.get('limit')
                p = i.get('file_path', '')
                try: sz = os.path.getsize(p)
                except: sz = 0
                if (lim is None and sz > 8000) or (lim and lim > 200): big_reads += 1
days = sorted(set(lead_calls_day) | set(hand))
out = {
  'window': [since, until], 'main_sessions': len(sessions), 'opus_sessions': len(opus_sessions),
  'lead_tool_calls': sum(lead_calls_day.values()),
  'lead_tool_calls_by_model': {fam: sum(v for (f2, _), v in tools.items() if f2 == fam) for fam in ('opus', 'sonnet', 'haiku', 'other')},
  'top_tools_opus': [[n, v] for (f2, n), v in tools.most_common() if f2 == 'opus'][:15],
  'bash_by_class': {f'{a}:{b}': v for (a, b), v in bash_class.most_common()},
  'reads': reads, 'reads_over_2k_tokens_est': big_reads,
  'handoffs_total': sum(hand.values()), 'handoffs_by_kind': dict(hand_kind),
  'handoffs_per_day_avg': round(sum(hand.values()) / max(1, len(days)), 1),
  'agent_calls_by_model_param': dict(agent_model),
  'per_day': [[d, lead_calls_day[d], hand[d]] for d in days],
}
print(json.dumps(out, indent=1))
