"""
Responsive image variants for apps/web/site (M8c, Lighthouse).

For every raster image in site/assets wider than the smallest variant, writes NAME.w<w>.webp for w in WIDTHS
(only widths below the original), records the widths in site/asset-map.js as window.__zeltoImageWidths, and gives
the static HTML pages srcset + loading="lazy" (the hero stays eager). zelto.js applies the same srcset after the
page runtime renders. Originals are kept unchanged. Idempotent: re-running regenerates the same files.

  python apps/web/scripts/image-variants.py
"""
import json
import os
import re

from PIL import Image

SITE = os.path.join(os.path.dirname(__file__), '..', 'site')
ASSETS = os.path.join(SITE, 'assets')
WIDTHS = [160, 480, 960]
QUALITY = 72
VARIANT = re.compile(r'\.w\d+\.webp$')
HERO = '/assets/zelto-hero.webp'  # has its own hand-made 640/960 set


def variants():
    widths = {}
    for f in sorted(os.listdir(ASSETS)):
        if not f.endswith(('.webp', '.png', '.jpg', '.jpeg')) or VARIANT.search(f):
            continue
        url = f'/assets/{f}'
        if url == HERO:
            continue
        path = os.path.join(ASSETS, f)
        with Image.open(path) as im:
            w, h = im.size
            ws = [x for x in WIDTHS if x < w]
            if not ws:
                continue
            base = os.path.splitext(f)[0]
            for x in ws:
                out = os.path.join(ASSETS, f'{base}.w{x}.webp')
                im.convert('RGBA' if im.mode in ('RGBA', 'LA', 'P') else 'RGB').resize(
                    (x, max(1, round(h * x / w))), Image.LANCZOS
                ).save(out, 'WEBP', quality=QUALITY, method=6)
            widths[url] = ws + [w]
    return widths


def srcset(url, ws):
    base = url.rsplit('.', 1)[0]
    return ', '.join([f'{base}.w{x}.webp {x}w' for x in ws[:-1]] + [f'{url} {ws[-1]}w'])


def patch_html(widths):
    img = re.compile(r'<img\b[^>]*>')
    for root, _, files in os.walk(SITE):
        for f in files:
            if not f.endswith('.html'):
                continue
            p = os.path.join(root, f)
            s = open(p, encoding='utf8').read()

            def fix(m):
                tag = m.group(0)
                src = re.search(r'\ssrc="([^"]+)"', tag)
                if not src or src.group(1) not in widths:
                    return tag
                url = src.group(1)
                tag = re.sub(r'\ssrcset="[^"]*"', '', tag)
                tag = tag.replace('<img', f'<img srcset="{srcset(url, widths[url])}"', 1)
                if ' sizes=' not in tag:
                    tag = tag.replace('<img', '<img sizes="100vw"', 1)
                if ' loading=' not in tag:
                    tag = tag.replace('<img', '<img loading="lazy"', 1)
                return tag

            out = img.sub(fix, s)
            if out != s:
                open(p, 'w', encoding='utf8', newline='\n').write(out)


def write_manifest(widths):
    p = os.path.join(SITE, 'asset-map.js')
    s = open(p, encoding='utf8').read()
    s = re.sub(r'\n?window\.__zeltoImageWidths=.*', '', s).rstrip('\n')
    s += '\nwindow.__zeltoImageWidths=' + json.dumps(widths, separators=(',', ':')) + ';\n'
    open(p, 'w', encoding='utf8', newline='\n').write(s)


if __name__ == '__main__':
    w = variants()
    patch_html(w)
    write_manifest(w)
    print(f'{len(w)} images with variants')
