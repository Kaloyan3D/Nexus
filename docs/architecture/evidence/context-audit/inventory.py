#!/usr/bin/env python3
"""Static inventory of the context subsystem: require graph, reachability from runtime entry points, exports without a runtime caller.
Run from the repository root:  python3 docs/architecture/evidence/context-audit/inventory.py
Static analysis only: a module name inside a string counts as a possible load, so reachability is an upper bound."""
import glob, os, re, json

def sloc(p):
    n, block = 0, False
    for l in open(p, errors='replace'):
        s = l.strip()
        if block:
            block = '*/' not in s; continue
        if not s or s.startswith('//'): continue
        if s.startswith('/*'):
            block = '*/' not in s; continue
        n += 1
    return n

def uncommented(text):
    text = re.sub(r'/\*.*?\*/', '', text, flags=re.S)
    return '\n'.join(l for l in text.split('\n') if not l.strip().startswith('//'))

modules = {os.path.basename(p): p for p in glob.glob('config/*.cjs') + glob.glob('config/nexus/**/*.cjs', recursive=True)}
context = sorted(n for n in modules if n.startswith('Context'))
NAME = re.compile(r"[A-Za-z0-9_-]+\.cjs")
hard = {}; soft = {}
for name, p in modules.items():
    t = uncommented(open(p, errors='replace').read())
    hard[name] = {os.path.basename(m) for m in re.findall(r"require\(\s*['\"]([^'\"]+\.cjs)['\"]", t)} & set(modules)
    soft[name] = (set(NAME.findall(t)) & set(modules)) - {name}

def closure(roots, edges):
    seen, todo = set(), [r for r in roots if r in modules]
    while todo:
        x = todo.pop()
        if x in seen: continue
        seen.add(x); todo += list(edges[x])
    return seen

# the plugin entry points the generated DSH composition mounts (scripts/Build-NexusHomePatch.cjs, config/home.cordis.patch.yml)
PLANES = {'aih-engineering': ['Engineering-Isolation.cjs', 'AihController.cjs'], 'aih-muse': ['Muse-Isolation.cjs', 'Muse-ReasoningSignals.cjs', 'AihController.cjs'],
          'aih-nova-worker': ['Nova-WorkerPlane.cjs'], 'host': ['controller.cjs', 'Routing-Integrity.cjs', 'OpenCode-SessionHeader.cjs']}
reach = {k: closure(v, hard) for k, v in PLANES.items()}
engineering = reach['aih-engineering'] | reach['aih-muse']
scripts = {}
for p in glob.glob('scripts/*') + glob.glob('ui/**/lib/*', recursive=True) + glob.glob('bin/*'):
    if not os.path.isfile(p): continue
    try: t = open(p, errors='replace').read()
    except OSError: continue
    for m in set(NAME.findall(t)) & set(context):
        scripts.setdefault(m, set()).add(p)

print('## modules, by how they can be loaded')
groups = {'require chain from an Engineering plane': [], 'named only in a string by a reachable module': [], 'only named by a script or UI file': [], 'no runtime path (tests only)': []}
loose = closure([r for v in (PLANES['aih-engineering'], PLANES['aih-muse']) for r in v], soft)
for m in context:
    if m in engineering: groups['require chain from an Engineering plane'].append(m)
    elif m in loose: groups['named only in a string by a reachable module'].append(m)
    elif m in scripts: groups['only named by a script or UI file'].append(m)
    else: groups['no runtime path (tests only)'].append(m)
for k, v in groups.items():
    print('%-48s %2d modules %6d code lines' % (k, len(v), sum(sloc(modules[m]) for m in v)))
    for m in v: print('    %-46s %5d %s' % (m, sloc(modules[m]), ', '.join(sorted(os.path.basename(s) for s in scripts.get(m, []))) if k.startswith('only') else ''))
print('## context modules reachable from the Nova worker plane:', sorted(set(context) & reach['aih-nova-worker']) or 'none')
print('## context modules reachable from the host Controller:', sorted(set(context) & reach['host']) or 'none')

print('## who requires each module (runtime sources only)')
for m in context:
    users = sorted(u for u in modules if m in hard[u])
    print('    %-46s <- %s' % (m, ', '.join(u[:-4] for u in users) or '-'))

print('## exports with no caller in any other runtime source (static, by name)')
runtime_text = {n: uncommented(open(p, errors='replace').read()) for n, p in modules.items()}
script_text = ''.join(open(p, errors='replace').read() for p in glob.glob('scripts/*') if os.path.isfile(p))
total = unused = 0; rows = []
for m in context:
    t = runtime_text[m]
    block = re.findall(r'module\.exports\s*=\s*(?:Object\.freeze\()?\{(.*?)\n\}', t, flags=re.S)
    if not block: continue
    names = [n for n in re.findall(r'(?:^|,|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?=,|:|\n|$)', block[-1])]
    names = list(dict.fromkeys(names))
    dead = [n for n in names if not any(re.search(r'[.{\s,]' + n + r'\b', runtime_text[o]) for o in modules if o != m and m in hard[o]) and n not in script_text]
    total += len(names); unused += len(dead); rows.append((m, len(names), len(dead)))
print('    %d of %d exported names have no runtime caller outside their own module' % (unused, total))
for m, n, d in sorted(rows, key=lambda r: -r[2])[:14]: print('    %-46s %3d of %3d' % (m, d, n))

print('## helper functions defined again in module after module (context modules)')
from collections import defaultdict
defs = defaultdict(list)
for m in context:
    for n in set(re.findall(r'^(?:async )?function ([A-Za-z0-9_]+)\s*\(', open(modules[m], errors='replace').read(), flags=re.M)):
        defs[n].append(m)
for n, ms in sorted(defs.items(), key=lambda kv: -len(kv[1]))[:12]:
    print('    %-34s defined in %2d modules' % (n, len(ms)))
dup = sum(len(ms) - 1 for ms in defs.values() if len(ms) > 1)
print('    function names defined in more than one module: %d (%d extra definitions)' % (sum(1 for ms in defs.values() if len(ms) > 1), dup))
