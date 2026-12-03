#!/usr/bin/env python3
"""
Turn local coding-agent transcripts into replayable segments. The output holds PRIVATE transcript text: write it outside the repository.

    python3 load_traces.py <out dir> <transcript.jsonl> [...]

A segment is one context lifetime (it ends where the original agent compacted). Per request it gives the user text that preceded it, what the
model wrote, its tool calls, and the DEPENDENCIES: distinctive lines the request's output repeats that existed only in earlier tool results.
"""
import json, os, re, sys

NAMES = {'Read': 'read', 'Edit': 'edit', 'Write': 'write', 'Bash': 'bash', 'Grep': 'grep', 'Glob': 'glob'}
ARGS = ('file_path', 'path', 'command', 'pattern', 'offset', 'limit', 'old_string', 'new_string', 'content')
NUM = re.compile(r'^\s*\d+(\t|→)')

def lines_of(text, floor=40):
    out = set()
    for raw in text.split('\n'):
        s = NUM.sub('', raw).strip()
        if len(s) >= floor and len(set(s)) >= 12: out.add(s)
    return out

def text_of(content):
    if isinstance(content, str): return content
    parts = []
    for b in content or []:
        if isinstance(b, dict):
            if b.get('type') == 'text': parts.append(b.get('text', ''))
            elif b.get('type') == 'image': parts.append('[image]' + 'x' * 6000)
        elif isinstance(b, str): parts.append(b)
    return '\n'.join(parts)

def tool_name(name):
    return NAMES.get(name) or ('tool_' + re.sub(r'[^A-Za-z0-9_]', '_', str(name)))[:60]

def call_args(name, inp):
    if name in NAMES:
        return {k: str(inp[k]) for k in ARGS if k in inp and inp[k] is not None}
    return {'payload': json.dumps(inp, ensure_ascii=False)}

def load(path):
    segments = []
    def fresh(): return {'steps': [], 'results': {}, 'order': []}
    seg = fresh(); by_message = {}; pending_user = []; known = {}
    def close():
        if len(seg['steps']) >= 5: segments.append(seg)
    for line in open(path, errors='replace'):
        try: o = json.loads(line)
        except Exception: continue
        if o.get('isSidechain') and '/subagents/' not in path: continue
        t = o.get('type')
        if t == 'system' and o.get('subtype') == 'compact_boundary':
            close(); seg = fresh(); by_message = {}; pending_user = []; known = {}
            continue
        if t not in ('assistant', 'user'): continue
        m = o.get('message') or {}; content = m.get('content')
        if t == 'assistant':
            mid = m.get('id') or o.get('uuid')
            if mid not in by_message:
                by_message[mid] = len(seg['steps']); seg['steps'].append({'users': pending_user, 'text': '', 'calls': []}); pending_user = []
            step = seg['steps'][by_message[mid]]
            for b in content if isinstance(content, list) else []:
                if b.get('type') == 'text' and b.get('text'): step['text'] += b['text']
                elif b.get('type') == 'tool_use':
                    cid = str(b.get('id'))
                    if cid in known: continue
                    known[cid] = b.get('name'); step['calls'].append({'id': cid, 'name': tool_name(b.get('name')), 'args': call_args(b.get('name'), b.get('input') or {})})
        else:
            blocks = content if isinstance(content, list) else [{'type': 'text', 'text': content or ''}]
            for b in blocks:
                if isinstance(b, dict) and b.get('type') == 'tool_result':
                    cid = str(b.get('tool_use_id'))
                    if cid in known and cid not in seg['results']:
                        seg['results'][cid] = {'text': text_of(b.get('content')) or '(no output)', 'isError': bool(b.get('is_error'))}
                        seg['order'].append((len(seg['steps']), cid))
                elif isinstance(b, dict) and b.get('type') == 'text' and b.get('text'):
                    pending_user.append(b['text'])
    close()
    return segments

def dependencies(seg):
    """per step: {source call id: [needed lines]}; only lines that, at that moment, exist in no user text and nothing the model wrote"""
    in_results = {}; elsewhere = set(); deps = []; cursor = 0
    for i, step in enumerate(seg['steps']):
        while cursor < len(seg['order']) and seg['order'][cursor][0] <= i:
            cid = seg['order'][cursor][1]
            for l in lines_of(seg['results'][cid]['text']): in_results[l] = cid
            cursor += 1
        for u in step['users']: elsewhere |= lines_of(u)
        needed = {}
        probes = [step['text']]
        for c in step['calls']:
            probes.append(c['args'].get('old_string', '') if c['name'] == 'edit' else '\n'.join(c['args'].values()))
        for probe in probes:
            for l in lines_of(probe):
                src = in_results.get(l)
                if src is not None and l not in elsewhere: needed.setdefault(src, set()).add(l)
        deps.append({k: sorted(v) for k, v in needed.items()})
        elsewhere |= lines_of(step['text'])
        for c in step['calls']: elsewhere |= lines_of('\n'.join(c['args'].values()))
    return deps

def main(out, paths):
    os.makedirs(out, exist_ok=True)
    n = 0; requests = 0
    for p in sorted(paths):
        for s in load(p):
            # every call needs a result for the replay to run it
            for step in s['steps']:
                for c in step['calls']: s['results'].setdefault(c['id'], {'text': '(no result recorded)', 'isError': True})
            s['deps'] = dependencies(s); del s['order']
            json.dump(s, open(os.path.join(out, 'segment-%03d.json' % n), 'w'))
            n += 1; requests += len(s['steps'])
    print(json.dumps({'transcripts': len(paths), 'segments': n, 'requests': requests}))

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2:])
