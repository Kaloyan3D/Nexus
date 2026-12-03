#!/usr/bin/env python3
"""
Trace-driven study: how often do real coding agents reuse OLD tool output, and what do memory policies cost once prompt caching is counted?

Input: local coding-agent transcripts (JSON lines in the Claude Code format). Output: AGGREGATE numbers only; no text from a transcript is
printed or stored. Nothing leaves the machine.

    python3 docs/architecture/evidence/continuum/trace_study.py <transcript.jsonl> [...]

What a "dependency" is: a request whose output (an edit's old text, a tool argument or its reply) repeats a distinctive line that, in the
context at that moment, exists ONLY in an earlier tool result (not in the user's text and not in anything the model itself wrote). If a
policy has moved that result out of context, that is a MISS. This is a LOWER BOUND on real need: a model also relies on information it
never quotes. The replay cannot show how a model would have behaved with less context.

Cost model, per request: input price 1 for uncached tokens (times a cache-write factor where stated) and pc for cached ones; cached = the
longest unchanged prefix of the previous request. A miss adds one recovery request (the whole prompt again, cached) plus the recovered
text appended as new, uncached input. Output tokens are not counted. Tokens are characters / 4.
"""
import json, re, sys, collections, statistics

STUB = 60           # tokens a stub with a recall reference costs
K = int(__import__('os').environ.get('TRACE_K', '10'))   # recent requests whose results are always kept (10: the window of the observation-masking study)
BATCH = 20000       # stale tokens that justify one batched rewrite
CLIFF = 100000      # context size that triggers a threshold compaction
CAP_AT, CAP_HEAD, CAP_TAIL = 4000, 2000, 500
HORIZON = 20        # assumed remaining requests for the cost gate

tok = lambda s: max(1, len(s) // 4)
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

def path_of(name, inp):
    for k in ('file_path', 'path', 'notebook_path'):
        if isinstance(inp.get(k), str): return inp[k]
    if name == 'Bash':
        m = re.search(r'([\w./~-]+\.(?:c?js|mjs|ts|py|ps1|md|json|ya?ml|sh|rs))\b', str(inp.get('command', '')))
        return m.group(1) if m else None
    return None

def load(path):
    """-> segments; a segment is {'items': [...], 'requests': [item index of each request's first output], 'base': system+tools estimate, 'usage': [...]}"""
    segments = []; seg = None; msg_seen = {}; calls = {}
    def fresh(): return {'items': [], 'requests': [], 'outputs': [], 'usage': []}
    seg = fresh()
    for line in open(path, errors='replace'):
        try: o = json.loads(line)
        except Exception: continue
        if o.get('isSidechain'): continue
        t = o.get('type')
        if (t == 'system' and o.get('subtype') == 'compact_boundary') or o.get('isCompactSummary'):
            if t == 'system':
                if seg['requests']: segments.append(seg)
                seg = fresh(); msg_seen = {}; calls = {}
                continue
        if t not in ('assistant', 'user'): continue
        m = o.get('message') or {}
        content = m.get('content')
        if t == 'assistant':
            mid = m.get('id') or o.get('uuid')
            if mid not in msg_seen:
                msg_seen[mid] = len(seg['requests']); seg['requests'].append(len(seg['items'])); seg['outputs'].append([])
                u = m.get('usage') or {}
                if u: seg['usage'].append((u.get('input_tokens', 0) or 0, u.get('cache_read_input_tokens', 0) or 0, u.get('cache_creation_input_tokens', 0) or 0))
            r = msg_seen[mid]
            for b in content if isinstance(content, list) else []:
                if b.get('type') == 'text' and b.get('text'):
                    item = {'kind': 'assistant', 'text': b['text'], 'tok': tok(b['text']), 'req': r}
                elif b.get('type') == 'tool_use':
                    inp = b.get('input') or {}; s = json.dumps(inp, ensure_ascii=False)
                    item = {'kind': 'call', 'name': b.get('name'), 'input': inp, 'text': s, 'tok': tok(s), 'path': path_of(b.get('name'), inp), 'req': r}
                    calls[b.get('id')] = item
                else: continue
                seg['items'].append(item); seg['outputs'][r].append(len(seg['items']) - 1)
        else:
            blocks = content if isinstance(content, list) else [{'type': 'text', 'text': content or ''}]
            for b in blocks:
                if isinstance(b, dict) and b.get('type') == 'tool_result':
                    text = text_of(b.get('content')); call = calls.get(b.get('tool_use_id'))
                    seg['items'].append({'kind': 'result', 'text': text, 'tok': tok(text), 'error': bool(b.get('is_error')), 'name': call and call['name'], 'path': call and call['path'], 'req': len(seg['requests'])})
                elif isinstance(b, dict) and b.get('type') == 'text' and b.get('text'):
                    seg['items'].append({'kind': 'user', 'text': b['text'], 'tok': tok(b['text']), 'req': len(seg['requests'])})
    if seg['requests']: segments.append(seg)
    for s in segments:
        before = sum(i['tok'] for i in s['items'][:s['requests'][0]])
        s['base'] = max(2000, sum(s['usage'][0]) - before) if s['usage'] else 20000
    return segments

def dependencies(seg):
    """per request: {result item index: set of needed lines} (verbatim reuse of text that is only available from tool results)"""
    in_results = {}; elsewhere = set(); deps = [dict() for _ in seg['requests']]; edits = []
    cursor = 0
    for r, start in enumerate(seg['requests']):
        while cursor < start:
            it = seg['items'][cursor]
            if it['kind'] == 'result':
                for l in lines_of(it['text']): in_results[l] = cursor
            elif it['kind'] != 'result': elsewhere |= lines_of(it['text'] if it['kind'] != 'call' else '\n'.join(str(v) for v in it['input'].values()))
            cursor += 1
        for idx in seg['outputs'][r]:
            it = seg['items'][idx]
            if it['kind'] == 'call':
                is_edit = it['name'] == 'Edit'
                probe = str(it['input'].get('old_string', '')) if is_edit else '\n'.join(str(v) for v in it['input'].values())
            else: is_edit = False; probe = it['text']
            for l in lines_of(probe):
                src = in_results.get(l)
                if src is not None and l not in elsewhere:
                    deps[r].setdefault(src, set()).add(l)
                    if is_edit: edits.append((r - seg['items'][src]['req'] + 1, sum(x['tok'] for x in seg['items'][src + 1:start])))
    return deps, edits

def simulate(seg, deps, policy, prices, fill=0.0):
    # fill > 0: content missing from the transcript (measured request size is larger), modelled as growing with history and never evictable
    items = seg['items']; starts = seg['requests']
    stub = {}                 # result index -> tokens it occupies when moved out (or capped)
    removed_lines = {}        # capped results: the lines no longer visible
    appended = []             # recovered copies: (request at which appended, source index, tokens)
    last_touch = {}           # path -> last request that accessed it
    error_open = {}           # (tool, path) -> result index of an unresolved error
    seen_content = {}         # identical content -> result index
    prev_layout = None; logical = 0; cost = [0.0] * len(prices); misses = 0; used = 0; extra = 0; rewrites = 0; cursor = 0
    recovered_at = {}; reused = set()
    def size(i): return stub.get(i, items[i]['tok']) + int(items[i]['tok'] * fill)
    for r, start in enumerate(starts):
        arrived = []
        while cursor < start:
            it = items[cursor]
            if it['kind'] == 'result':
                arrived.append(cursor)
                key = (it['name'], it['path'])
                if it['error']: error_open[key] = cursor
                elif key in error_open: del error_open[key]
            if it['kind'] == 'call' and it['path']: last_touch[it['path']] = it['req']
            cursor += 1
        # ── reductions applied to results before they are first sent (never rewrite anything already sent) ──
        for i in arrived:
            it = items[i]
            if policy in ('dedup', 'arrival', 'arrival+cliff', 'arrival+signals'):
                j = seen_content.get(it['text'])
                if j is not None and j not in stub and it['tok'] > STUB: stub[i] = STUB
                else: seen_content[it['text']] = i
            if policy in ('cap', 'arrival', 'arrival+cliff', 'arrival+signals') and i not in stub and it['tok'] > CAP_AT:
                text = it['text']; head = text[:CAP_HEAD * 4]; tail = text[-CAP_TAIL * 4:]
                stub[i] = CAP_HEAD + CAP_TAIL + STUB; removed_lines[i] = lines_of(text) - lines_of(head) - lines_of(tail)
        # ── policies that move already-sent results out of context ──
        results = [i for i in range(start) if items[i]['kind'] == 'result' and (i not in stub or i in removed_lines) and items[i]['tok'] > STUB * 2]
        stale = [i for i in results if r - items[i]['req'] >= K]
        def hot(i):
            it = items[i]
            if it['path'] and r - last_touch.get(it['path'], -10**9) < K: return True
            if error_open.get((it['name'], it['path'])) == i: return True
            return r - recovered_at.get(i, -10**9) < K
        context_tokens = seg['base'] + sum(size(i) for i in range(start))
        victims = []
        if policy == 'mask-every-step': victims = stale
        elif policy == 'mask-batched':
            if sum(size(i) for i in stale) >= BATCH: victims = stale
        elif policy in ('cliff', 'arrival+cliff'):
            if context_tokens >= CLIFF and sum(items[i]['tok'] for i in stale) >= BATCH: victims = stale
        elif policy in ('signals-batched', 'signals-gated', 'arrival+signals'):
            cold = [i for i in stale if not hot(i)]
            freed = sum(size(i) - STUB for i in cold)
            if freed >= BATCH:
                if policy != 'signals-gated': victims = cold
                else:
                    first = min(cold); after = sum(size(i) for i in range(first, start)) - freed
                    if all(HORIZON * freed * pc > after * (1 - pc) for pc, _ in prices[1:2]): victims = cold
        elif policy == 'reuse-batched':
            # protect what has already been reused once (causal: only reuses seen in earlier requests); recency protects the rest
            if sum(size(i) for i in stale if i not in reused) >= BATCH: victims = [i for i in stale if i not in reused]
        elif policy in ('oracle-eager', 'oracle-batched'):
            # HYPOTHETICAL: knows exactly which results are reused later. Batched = same rewrite cadence as mask-batched, perfect choice.
            future = set()
            for later in deps[r:]: future |= set(later)
            dead = [i for i in results if i not in future and r - items[i]['req'] >= 1]
            if policy == 'oracle-eager' or sum(items[i]['tok'] for i in dead) >= BATCH: victims = dead
        if victims:
            rewrites += 1
            for i in victims: stub[i] = STUB; removed_lines.pop(i, None)
        # ── the request ──
        layout = [(i, size(i)) for i in range(start)]
        merged = []; a = 0
        for i, s in layout:
            while a < len(appended) and appended[a][0] <= items[i]['req']: merged.append(('copy', appended[a][1], appended[a][2])); a += 1
            merged.append(('item', i, s))
        while a < len(appended): merged.append(('copy', appended[a][1], appended[a][2])); a += 1
        total = seg['base'] + sum(x[2] for x in merged)
        cached = 0
        if prev_layout is not None:
            cached = seg['base']; n = 0
            while n < min(len(prev_layout), len(merged)) and prev_layout[n] == merged[n]: cached += merged[n][2]; n += 1
        logical += total
        for p, (pc, write) in enumerate(prices): cost[p] += cached * pc + (total - cached) * write
        prev_layout = merged
        # ── did this request need something that is no longer visible? ──
        for src, needed in deps[r].items():
            used += 1; reused.add(src)
            gone = src in stub and (src not in removed_lines or needed & removed_lines[src])
            if gone and src not in recovered_at:
                misses += 1; extra += 1; back = items[src]['tok']
                logical += total + back
                for p, (pc, write) in enumerate(prices): cost[p] += total * pc + back * write
                appended.append((r, src, back)); recovered_at[src] = r
    return {'logical': logical, 'cost': cost, 'misses': misses, 'used': used, 'extra': extra, 'rewrites': rewrites, 'requests': len(starts)}

PRICES = [(0.02, 1.0), (0.1, 1.0), (0.2, 1.0), (0.1, 1.25)]
POLICIES = ['keep', 'dedup', 'cap', 'arrival', 'mask-every-step', 'mask-batched', 'cliff', 'signals-batched', 'signals-gated', 'arrival+cliff', 'arrival+signals', 'reuse-batched', 'oracle-eager', 'oracle-batched']

def main(paths):
    segments = [s for p in paths for s in load(p)]
    segments = [s for s in segments if len(s['requests']) >= 5]
    comp = collections.Counter(); result_sizes = []; dup_tok = 0; reread_same = reread_changed = reads = 0
    usage = [0, 0, 0]; all_edges = []; edit_edges = []; dep_requests = 0; requests = 0; per_seg = []
    for s in segments:
        seen = set(); read_state = {}
        for it in s['items']:
            comp[it['kind']] += it['tok']
            if it['kind'] == 'result':
                result_sizes.append(it['tok'])
                if it['tok'] > STUB and it['text'] in seen: dup_tok += it['tok']
                seen.add(it['text'])
                if it['name'] == 'Read' and it['path']:
                    reads += 1
                    if it['path'] in read_state:
                        if read_state[it['path']] == it['text']: reread_same += 1
                        else: reread_changed += 1
                    read_state[it['path']] = it['text']
        for u in s['usage']:
            for k in range(3): usage[k] += u[k]
        deps, edits = dependencies(s); per_seg.append((s, deps)); edit_edges += edits; requests += len(s['requests'])
        for r, d in enumerate(deps):
            if d: dep_requests += 1
            for src in d:
                age = r - s['items'][src]['req'] + 1
                all_edges.append((age, sum(x['tok'] for x in s['items'][src + 1:s['requests'][r]])))
    ratios = []
    for s, _ in per_seg:
        if len(s['usage']) == len(s['requests']):
            running = 0; cursor = 0
            for r, start in enumerate(s['requests']):
                while cursor < start: running += s['items'][cursor]['tok']; cursor += 1
                if r % 10 == 9 and sum(s['usage'][r]) > 0: ratios.append((s['base'] + running) / sum(s['usage'][r]))
    # how well does each deterministic signal predict that an OLD result will be used again? Sampled every 10th request, results at least K old
    buckets = collections.defaultdict(lambda: [0, 0])
    for s, deps in per_seg:
        last_use = {}
        for r, d in enumerate(deps):
            for src in d: last_use[src] = r
        touches = collections.defaultdict(list); open_err = {}; err_at = collections.defaultdict(set)
        for i, it in enumerate(s['items']):
            if it['kind'] == 'call' and it['path']: touches[it['path']].append(it['req'])
        results = [(i, it) for i, it in enumerate(s['items']) if it['kind'] == 'result' and it['tok'] > STUB * 2]
        resolved = {}
        for i, it in results:
            key = (it['name'], it['path'])
            if it['error']: open_err[key] = (i, it['req'])
            elif key in open_err: resolved[open_err.pop(key)[0]] = it['req']
        used_before = collections.defaultdict(list)
        for r, d in enumerate(deps):
            for src in d: used_before[src].append(r)
        for r in range(K, len(s['requests']), 10):
            for i, it in results:
                age = r - it['req']
                if age < K: continue
                again = last_use.get(i, -1) >= r
                def add(name): buckets[name][0] += 1; buckets[name][1] += again
                add('all old results')
                add('age 10-19' if age < 20 else 'age 20-39' if age < 40 else 'age 40-79' if age < 80 else 'age 80+')
                add('same file touched in last 10 requests' if it['path'] and any(r - K <= q < r for q in touches[it['path']]) else 'file not touched recently (or no file)')
                if it['error'] and resolved.get(i, 10**9) >= r: add('unresolved error')
                add('already reused once before' if any(q < r for q in used_before.get(i, [])) else 'never reused before')
                add('result over 2k tokens' if it['tok'] > 2000 else 'result up to 2k tokens')
    share = lambda xs, f: 100.0 * sum(1 for x in xs if f(x)) / max(1, len(xs))
    desc = {
        'transcripts': len(paths), 'segments': len(segments), 'requests': requests, 'median_requests_per_segment': statistics.median(len(s['requests']) for s in segments),
        'context_token_share_percent': {k: round(100 * v / sum(comp.values()), 1) for k, v in comp.items()},
        'tool_results': len(result_sizes), 'result_tokens_median': statistics.median(result_sizes),
        'share_of_result_tokens_in_results_over_2k_percent': round(100 * sum(x for x in result_sizes if x > 2000) / sum(result_sizes), 1),
        'identical_repeat_share_of_result_tokens_percent': round(100 * dup_tok / sum(result_sizes), 2),
        'file_reads': reads, 'rereads_identical': reread_same, 'rereads_changed': reread_changed,
        'measured_provider_input_split_percent': {n: round(100 * v / max(1, sum(usage)), 1) for n, v in zip(('uncached', 'cache_read', 'cache_write'), usage)},
        'requests_with_a_verbatim_dependency_percent': round(100 * dep_requests / requests, 1),
        'dependency_edges': len(all_edges),
        'dependency_age_requests_percent_older_than': {str(k): round(share(all_edges, lambda e: e[0] > k), 1) for k in (1, 3, 5, 10, 20, 40, 80)},
        'dependency_age_tokens_percent_older_than': {str(k): round(share(all_edges, lambda e: e[1] > k), 1) for k in (5000, 20000, 50000, 100000)},
        'sim_request_size_over_provider_measured': {'median': round(statistics.median(ratios), 2), 'p10': round(sorted(ratios)[len(ratios) // 10], 2), 'p90': round(sorted(ratios)[len(ratios) * 9 // 10], 2), 'samples': len(ratios)} if ratios else None,
        'chance_an_old_result_is_reused_later_percent': {k: [round(100.0 * v[1] / v[0], 2), v[0]] for k, v in sorted(buckets.items())},
        'edit_old_text_dependencies': len(edit_edges),
        'edit_dependency_age_requests_percent_older_than': {str(k): round(share(edit_edges, lambda e: e[0] > k), 1) for k in (1, 5, 10, 20, 40)},
    }
    print(json.dumps(desc, indent=1))
    FILL = max(0.0, 1.0 / desc['sim_request_size_over_provider_measured']['median'] - 1.0) if desc['sim_request_size_over_provider_measured'] else 0.0
    def run(selected, label, fill=0.0):
        table = {}
        for policy in POLICIES:
            agg = {'logical': 0, 'cost': [0.0] * len(PRICES), 'misses': 0, 'used': 0, 'extra': 0, 'rewrites': 0, 'requests': 0}
            for s, deps in selected:
                got = simulate(s, deps, policy, PRICES, fill)
                for k in ('logical', 'misses', 'used', 'extra', 'rewrites', 'requests'): agg[k] += got[k]
                agg['cost'] = [a + b for a, b in zip(agg['cost'], got['cost'])]
            table[policy] = agg
        keep = table['keep']; rows = {}
        print('\n== %s: %d segments, %d requests (all values relative to keeping everything)' % (label, len(selected), keep['requests']))
        print('%-17s %9s %s %8s %9s %8s' % ('policy', 'logical', ' '.join('%11s' % ('cost pc=%s%s' % (pc, ' w' if w != 1 else '')) for pc, w in PRICES), 'missed', 'extra req', 'rewrites'))
        for policy in POLICIES:
            a = table[policy]
            row = {'logical_input_percent': round(100 * a['logical'] / keep['logical'], 1), 'cost_percent': {('pc%s_w%s' % p): round(100 * c / k, 1) for p, c, k in zip(PRICES, a['cost'], keep['cost'])},
                   'dependencies_missed_percent': round(100 * a['misses'] / max(1, a['used']), 2), 'extra_requests_percent': round(100 * a['extra'] / a['requests'], 1), 'history_rewrites': a['rewrites']}
            rows[policy] = row
            print('%-17s %8.1f%% %s %7.2f%% %8.1f%% %8d' % (policy, row['logical_input_percent'], ' '.join('%10.1f%%' % v for v in row['cost_percent'].values()), row['dependencies_missed_percent'], row['extra_requests_percent'], row['history_rewrites']))
        return rows
    short = [x for x in per_seg if len(x[0]['requests']) <= 20]; medium = [x for x in per_seg if 20 < len(x[0]['requests']) <= 100]; long_ = [x for x in per_seg if len(x[0]['requests']) > 100]
    out = {'description': desc, 'parameters': {'K': K, 'BATCH': BATCH, 'CLIFF': CLIFF, 'CAP_AT': CAP_AT, 'HORIZON': HORIZON, 'STUB': STUB}, 'all': run(per_seg, 'all segments')}
    out['all, missing content assumed never evictable (pessimistic bound)'] = run(per_seg, 'PESSIMISTIC BOUND: content missing from transcripts (x%.2f of history) can never be evicted' % FILL, FILL)
    for sel, label in ((short, 'short segments (5-20 requests)'), (medium, 'medium segments (21-100 requests)'), (long_, 'long segments (over 100 requests)')):
        if sel: out[label] = run(sel, label)
    return out

if __name__ == '__main__':
    result = main(sys.argv[1:])
    import os
    json.dump(result, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), os.environ.get('STUDY_OUT', 'trace-study.json')), 'w'), indent=1)
