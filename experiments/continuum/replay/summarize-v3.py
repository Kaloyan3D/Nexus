#!/usr/bin/env python3
"""Aggregate the V3 qualification runs into evidence/continuum-v3 and print the tables. Numbers only. usage: summarize-v3.py <runs dir> <out json>"""
import glob, json, os, sys

RESTATE_LIMIT = 16000   # continuum-records.cjs LIMITS.instructionChars

def pct(a, b): return round(100 * a / b, 1) if b else None

def main(runs, out):
    R = {}
    for f in glob.glob(os.path.join(runs, 'r-*.json')):
        d = json.load(open(f)); R[(d['arm'], d['threshold'], d['recovery'])] = d
    A = R[('A', None, 'silent')]; a = A['totals']
    rows = []
    for (arm, thr, rec), d in sorted(R.items(), key=lambda kv: (kv[0][1] or 0, kv[0][2], kv[0][0])):
        t = d['totals']; seg = d['perSegment']
        within = [s for s in seg if s['briefChars'] <= RESTATE_LIMIT]; over = [s for s in seg if s['briefChars'] > RESTATE_LIMIT]
        share = lambda group, key: pct(sum(s[key] for s in group), sum(s['requestsAfterCompaction'] for s in group))
        cost = {k: pct(v, a['logical'] - a['cached'] + float(k[8:]) * a['cached']) for k, v in d['hypotheticalInputCost'].items()}
        rows.append({'arm': arm, 'threshold': thr, 'recovery': rec, 'segments': t['segments'], 'failures': len(d['failures']),
            'requests': t['requests'], 'requestsPercentOfA': pct(t['requests'], a['requests']), 'logicalInputTokens': t['logical'], 'logicalInputPercentOfA': pct(t['logical'], a['logical']),
            'uncachedTokensEstimate': t['logical'] - t['cached'], 'cachedSharePercent': pct(t['cached'], t['logical']), 'outputTokens': t['output'], 'hypotheticalCostPercentOfA': cost,
            'largestRequestTokens': t['largestRequest'], 'compactions': t['compactions'], 'dependencies': t['dependencies'], 'missed': t['missed'], 'missedPercent': pct(t['missed'], t['dependencies']),
            'missedReproducibleByReading': t['missedReproducible'], 'missedNotReproducible': t['missedNotReproducible'],
            'recoveryRequests': t['recoveryRequests'], 'recoveryInputTokens': t['recoveryInputTokens'], 'searches': t['searches'], 'searchHitPercent': pct(t['searchHits'], t['searches']),
            'missingThenRecoveredExactly': t['recoveredExact'], 'missingNotRecovered': t['notRecovered'], 'exactRecoveryPercent': pct(t['recoveredExact'], t['recoveredExact'] + t['notRecovered']) if rec == 'oracle' else None,
            'requestsAfterCompaction': t['requestsAfterCompaction'], 'firstInstructionVerbatimPercent': pct(t['briefRetained'], t['requestsAfterCompaction']),
            'firstInstructionVerbatimPercent_withinRestateLimit': share(within, 'briefRetained'), 'firstInstructionVerbatimPercent_overRestateLimit': share(over, 'briefRetained'),
            'currentInstructionVerbatimPercent': pct(t['currentGuidanceRetained'], t['requestsAfterCompaction']), 'sessionsWithinRestateLimit': len(within), 'sessionsOverRestateLimit': len(over),
            'automaticRecoveries': t.get('continuum_recovered', 0), 'automaticRecoveryTokens': t.get('continuum_recoveredTokens', 0), 'automaticRecoveryUsedWithin20Percent': pct(t['recoveriesUsed'], t['recoveriesJudged']), 'automaticRecoveryWithheld': t.get('continuum_recoveryWithheld', 0),
            'controllerRecords': t.get('continuum_records', 0), 'controllerRecordTokens': t.get('continuum_recordTokens', 0), 'editGuardWouldDeny': t.get('continuum_editsWouldDeny', 0), 'editsAndWrites': t['edits'],
            'originalsPreserved': [t['resultsPreserved'], t['results']], 'recallSampleExact': [t['recallSampledExact'], t['recallSampled']], 'integrityFailures': t.get('continuum_integrityFailures', 0), 'internalErrors': t.get('continuum_errors', 0),
            'wallSeconds': d['seconds'], 'millisecondsPerRequest': round(sum(s['milliseconds'] for s in seg) / max(1, t['requests']), 2)})
    paired = []
    for thr in (30000, 50000, 100000):
        for x, y, rec, key in (('D', 'B', 'silent', 'missed'), ('D', 'D-records', 'silent', 'missed'), ('D', 'B', 'oracle', 'notRecovered'), ('C', 'E', 'oracle', 'notRecovered'), ('D', 'E', 'oracle', 'notRecovered'), ('D', 'B', 'silent', 'logical'), ('D', 'E', 'oracle', 'logical')):
            p = R.get((x, thr, rec)); q = R.get((y, thr, rec))
            if not p or not q or len(p['perSegment']) != len(q['perSegment']): continue
            pairs = [(i[key], j[key]) for i, j in zip(p['perSegment'], q['perSegment'])]
            paired.append({'threshold': thr, 'recovery': rec, 'measure': key, 'x': x, 'y': y, 'sessionsXLower': sum(i < j for i, j in pairs), 'sessionsXHigher': sum(i > j for i, j in pairs), 'equal': sum(i == j for i, j in pairs), 'totalX': sum(i for i, _ in pairs), 'totalY': sum(j for _, j in pairs)})
    meta = {'sessions': a['segments'], 'requestsRecorded': a['requests'], 'armALogicalTokens': a['logical'], 'armALargestRequest': a['largestRequest'], 'armACompactions': a['compactions'], 'armAMissed': a['missed'], 'dependencies': a['dependencies'], 'tokenEstimate': 'serialized characters / 4', 'cacheRatios': 'HYPOTHETICAL', 'restateLimitChars': RESTATE_LIMIT, 'runs': len(rows)}
    json.dump({'schema': 'nexus.continuum-v3-summary/1', 'meta': meta, 'runs': rows, 'paired': paired}, open(out, 'w'), indent=1)
    print(json.dumps(meta))
    print('%-10s %6s %-6s %4s %6s %6s | cost%% @.02 .1 | %5s %7s | %5s %6s %5s | %5s %5s %5s | %5s %5s %4s %6s' % ('arm', 'thr', 'mode', 'fail', 'req%', 'logic%', 'cmpct', 'largest', 'miss%', 'exact%', 'srch%', 'brief', 'in', 'over', 'used%', 'wdeny', 'err', 'ms/rq'))
    for r in rows:
        c = r['hypotheticalCostPercentOfA']
        print('%-10s %6s %-6s %4d %6s %6s | %6s %5s | %5s %7s | %5s %6s %5s | %5s %5s %5s | %5s %5s %4d %6s' % (r['arm'], r['threshold'] or '-', r['recovery'], r['failures'], r['requestsPercentOfA'], r['logicalInputPercentOfA'], c['cachedAt0.02'], c['cachedAt0.1'], r['compactions'], r['largestRequestTokens'], r['missedPercent'], r['exactRecoveryPercent'], r['searchHitPercent'], r['firstInstructionVerbatimPercent'], r['firstInstructionVerbatimPercent_withinRestateLimit'], r['firstInstructionVerbatimPercent_overRestateLimit'], r['automaticRecoveryUsedWithin20Percent'], r['editGuardWouldDeny'], r['internalErrors'], r['millisecondsPerRequest']))
    for p in paired: print(p)
    bad = [(r['arm'], r['threshold'], r['recovery']) for r in rows if r['originalsPreserved'][0] != r['originalsPreserved'][1] or r['recallSampleExact'][0] != r['recallSampleExact'][1] or r['integrityFailures'] or r['internalErrors'] or r['failures']]
    print('runs with a failure, lost original, inexact recall, integrity failure or internal error:', bad or 'none')
    for r in rows:
        if r['threshold'] == 50000 or r['arm'] == 'A': print('detail', r['arm'], r['recovery'], 'missed reproducible/not', r['missedReproducibleByReading'], r['missedNotReproducible'], 'recovery req', r['recoveryRequests'], 'recov input M', round(r['recoveryInputTokens']/1e6,1), 'records', r['controllerRecords'], r['controllerRecordTokens'], 'auto', r['automaticRecoveries'], r['automaticRecoveryTokens'], 'withheld', r['automaticRecoveryWithheld'], 'current', r['currentInstructionVerbatimPercent'], 'recallSample', r['recallSampleExact'], 'edits', r['editsAndWrites'], 'sessions<=limit', r['sessionsWithinRestateLimit'])

main(sys.argv[1], sys.argv[2])
