#!/usr/bin/env python3
"""Aggregate replay runs into evidence/replay.json and print the tables. Numbers only: no transcript text. usage: summarize.py <runs dir> <out json>"""
import glob, json, os, sys

def main(runs, out):
    R = {}
    for f in glob.glob(os.path.join(runs, 'r-*.json')):
        d = json.load(open(f)); R[(d['arm'], d['activation'], d['recovery'])] = d
    native = R[('native', None, 'silent')]['totals']
    rows = []
    for (arm, act, rec), d in sorted(R.items(), key=lambda kv: (kv[0][1] or 0, kv[0][2], kv[0][0])):
        t = d['totals']; ratios = {}
        for k, v in d['hypotheticalInputCost'].items():
            c = float(k.replace('cachedAt', '')); ratios[k] = round(100 * v / (native['logical'] - native['cached'] + c * native['cached']), 1)
        rows.append({'arm': arm, 'activation': act, 'recovery': rec, 'segmentsCompleted': t['segments'], 'failures': len(d['failures']),
            'requestsPercentOfNative': round(100 * t['requests'] / native['requests'], 1), 'logicalInputPercent': round(100 * t['logical'] / native['logical'], 1),
            'uncachedTokens': t['logical'] - t['cached'], 'cachedSharePercent': round(100 * t['cached'] / t['logical'], 2), 'hypotheticalCostPercent': ratios,
            'largestRequestTokens': t['largestRequest'], 'dependencies': t['dependencies'], 'missed': t['missedDependencies'], 'missedPercent': round(100 * t['missedDependencies'] / max(1, t['dependencies']), 1),
            'recoveryRequests': t.get('recoveryRequests', 0), 'recoveryCalls': t.get('recoveryCalls', 0), 'unrecoverableSteps': t.get('unrecoverable', 0),
            'extraOutputTokensOverNative': t['output'] - native['output'], 'declinedByCost': t.get('declinedByCost', 0),
            'hypotheticalCostWithOutputAt4xPercent': {k: round(100 * (v + 4 * t['output']) / (native['logical'] - native['cached'] + float(k.replace('cachedAt', '')) * native['cached'] + 4 * native['output']), 1) for k, v in d['hypotheticalInputCost'].items()},
            'boundaries': t.get('boundaries', 0), 'compactions': t.get('compactions', 0), 'automaticRecoveries': t.get('recovered', 0), 'automaticRecoveryTokens': t.get('recoveredTokens', 0),
            'automaticRecoveriesUsedPercent': round(100 * t.get('recoveriesUsed', 0) / t['recoveriesJudged'], 1) if t.get('recoveriesJudged') else None,
            'checkpointTokens': t.get('checkpointTokens', 0), 'originalsPreservedInLog': [t['resultsPreserved'], t['results']], 'internalErrors': t.get('errors', 0),
            'finalRequestShareByKind': {k[6:]: v for k, v in t.items() if k.startswith('final_')}})
    paired = []
    for act in sorted({k[1] for k in R if k[1]}):
        for a, b in (('p-tiered', 'p-recency'), ('p-tiered', 'p-tiered-merged'), ('p-tiered', 'p-hot-only'), ('p-tiered-merged', 'p-hot-only'), ('p-archive-first', 'p-recency'), ('p-hot-only', 'p-recency'), ('tiered', 'tiered-merged'), ('tiered', 'hot-only'), ('hot-only', 'recency'), ('archive-first', 'recency'), ('tiered', 'recency'), ('tiered+BC', 'recency+BC'), ('recency+BC', 'recency'), ('compact+recall+BC', 'compact')):
            x = R.get((a, act, 'silent')); y = R.get((b, act, 'silent'))
            if not x or not y or len(x['perSegment']) != len(y['perSegment']): continue
            pairs = [(p['missedDependencies'], q['missedDependencies'], p['logical'], q['logical']) for p, q in zip(x['perSegment'], y['perSegment'])]
            paired.append({'activation': act, 'a': a, 'b': b, 'segmentsAMissesFewer': sum(p < q for p, q, _, _ in pairs), 'segmentsAMissesMore': sum(p > q for p, q, _, _ in pairs), 'segmentsEqual': sum(p == q for p, q, _, _ in pairs), 'missedA': sum(p[0] for p in pairs), 'missedB': sum(p[1] for p in pairs), 'logicalAOverB': round(sum(p[2] for p in pairs) / sum(p[3] for p in pairs), 3)})
    meta = {'segments': native['segments'], 'requests': native['requests'], 'nativeLogicalTokens': native['logical'], 'nativeLargestRequestTokens': native['largestRequest'], 'dependencySteps': native['dependencySteps'], 'dependencies': native['dependencies'], 'nativeMissed': native['missedDependencies'], 'tokenEstimate': 'serialized characters / 4', 'cacheRatios': 'HYPOTHETICAL; the real cached-input price of the Nova route is unknown'}
    json.dump({'schema': 'nexus.continuum-replay-summary/1', 'meta': meta, 'runs': rows, 'paired': paired}, open(out, 'w'), indent=1)
    print(json.dumps(meta))
    print('%-18s %6s %-6s %5s %7s %7s %6s | cost%% @0.02 0.1 0.25 0.5 | %6s %7s %6s %5s %7s %6s %5s' % ('arm', 'thr', 'mode', 'fail', 'req%', 'logic%', 'cach%', 'miss%', 'largest', 'recReq', 'bound', 'autoRec', 'used%', 'chkTk'))
    for r in rows:
        c = r['hypotheticalCostPercent']
        print('%-18s %6s %-6s %5d %7s %7s %6s | %6s %5s %5s %5s | %6s %7d %6d %5d %7d %6s %5d' % (r['arm'], r['activation'] or '-', r['recovery'], r['failures'], r['requestsPercentOfNative'], r['logicalInputPercent'], r['cachedSharePercent'], c['cachedAt0.02'], c['cachedAt0.1'], c['cachedAt0.25'], c['cachedAt0.5'], r['missedPercent'], r['largestRequestTokens'], r['recoveryRequests'], r['boundaries'] + r['compactions'], r['automaticRecoveries'], r['automaticRecoveriesUsedPercent'], r['checkpointTokens']))
    for p in paired: print(p)
    print('with output tokens priced at 4x uncached input (hypothetical), cost% @0.02 0.1 0.25 0.5:')
    for r in rows:
        if r['recovery'] == 'silent' and r['activation'] in (None, 50000): print('  %-18s %s  declinedByCost %d' % (r['arm'], list(r['hypotheticalCostWithOutputAt4xPercent'].values()), r['declinedByCost']))
    bad = [r for r in rows if r['originalsPreservedInLog'][0] != r['originalsPreservedInLog'][1] or r['internalErrors']]
    print('runs with lost originals or internal errors:', [(r['arm'], r['activation'], r['recovery'], r['originalsPreservedInLog'], r['internalErrors']) for r in bad] or 'none')

main(sys.argv[1], sys.argv[2])
