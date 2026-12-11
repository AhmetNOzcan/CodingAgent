"""Print a service log (JSON lines) compactly. Usage: python3 scripts/debug/logview.py <log file> [from line]"""
import json, sys
start = int(sys.argv[2]) if len(sys.argv) > 2 else 0
for n, line in enumerate(open(sys.argv[1])):
    if n < start: continue
    try: d = json.loads(line)
    except Exception: print(n, 'RAW', line.rstrip()[:300]); continue
    for k in ('pid', 'hostname', 'time', 'name', 'jiraUser'): d.pop(k, None)
    lvl = d.pop('level', ''); msg = d.pop('msg', '')
    print(n, lvl, msg, json.dumps(d, ensure_ascii=False)[:500] if d else '')
