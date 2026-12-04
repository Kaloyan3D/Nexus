#!/usr/bin/env python3
"""List every Mach-O file (thin or universal) under a directory, one path per line. Symlinks are skipped; Java class files are not mistaken for universal binaries."""
import os, struct, sys
THIN = {b'\xfe\xed\xfa\xce', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xcf\xfa\xed\xfe'}
def macho(p):
    try:
        with open(p, 'rb') as f: h = f.read(8)
    except OSError: return False
    if len(h) < 8: return False
    if h[:4] in THIN: return True
    if h[:4] in (b'\xca\xfe\xba\xbe', b'\xca\xfe\xba\xbf'): return 0 < struct.unpack('>I', h[4:8])[0] < 20
    return False
for d, dirs, files in os.walk(sys.argv[1]):
    for n in files:
        p = os.path.join(d, n)
        if not os.path.islink(p) and macho(p): print(p)
