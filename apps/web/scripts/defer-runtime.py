"""
Load the page runtime on the visitor's first interaction (M8c, Lighthouse).

The marketing pages are complete server-rendered HTML; the page runtime (React hydration + motion) only adds
interaction and effects, and costs about 3.5 s of main thread on a mid-range phone. This marks the runtime's entry
script and its module preloads inert in every page; zelto.js starts them on the first pointer, touch, key, wheel,
scroll or focus. Idempotent.

  python apps/web/scripts/defer-runtime.py
"""
import os
import re

SITE = os.path.join(os.path.dirname(__file__), '..', 'site')
ENTRY = re.compile(r'<script type="module" async="" data-framer-bundle="main"(?: fetchpriority="low")? src="([^"]+)"></script>')
PRELOAD = re.compile(r'<link rel="modulepreload"(?: fetchpriority="low")? href="([^"]+)">')

pages = 0
for root, _, files in os.walk(SITE):
    for f in files:
        if not f.endswith('.html'):
            continue
        p = os.path.join(root, f)
        s = open(p, encoding='utf8', newline='').read()
        out = ENTRY.sub(r'<script type="zelto/deferred-module" data-framer-bundle="main" src="\1"></script>', s)
        out = PRELOAD.sub(r'<link rel="zelto-modulepreload" href="\1">', out)
        if out != s:
            open(p, 'w', encoding='utf8', newline='').write(out)
            pages += 1
print(f'{pages} pages changed')
