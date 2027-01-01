# Cuts the free fonts down to the letters the pages use. Needs fonttools and brotli.
#   python tools/fonts.py <folder with pre.ttf, prejp.ttf, sc.ttf>
# pre.ttf: PretendardVariable, prejp.ttf: PretendardJPVariable, sc.ttf: NotoSansSC[wght]. Run again after changing words.
import glob, os, sys
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
src, web = sys.argv[1], os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'web')
read = lambda *files: {ord(c) for f in files for c in open(f, encoding='utf8').read()}
code = read(*glob.glob(web + '/*.html'), *glob.glob(web + '/*.js'))
words = lambda l: code | read(f'{web}/words/{l}.js')
hangul = lambda c: 0x1100 <= c < 0x1200 or 0x3130 <= c < 0x3190 or 0xac00 <= c < 0xd7b0
east = lambda c: 0x2e80 <= c < 0xa000 or 0xff00 <= c < 0xfff0
common = {ord(bytes([a, b]).decode('euc-kr')) for a in range(0xb0, 0xc9) for b in range(0xa1, 0xff)}
latin = set(range(0x20, 0x7f)) | set(range(0xa0, 0x180)) | {c for l in ('ko', 'en', 'ja', 'zh', 'ru') for c in words(l) if 0x2000 <= c < 0x2e80}
ko = {c for c in words('ko') if hangul(c)}
sets = [('latin', 'pre', 'Knock Sans', latin), ('cyrillic', 'pre', 'Knock Sans', set(range(0x400, 0x460))), ('ko', 'pre', 'Knock Sans', ko), ('ko-more', 'pre', 'Knock Sans', common - ko),
        ('ja', 'prejp', 'Knock Sans JP', {c for c in words('ja') if east(c)} | set(range(0x3040, 0x3100))), ('zh', 'sc', 'Knock Sans SC', {c for c in words('zh') if east(c)})]
css = []
for name, file, family, want in sets:
    font = TTFont(f'{src}/{file}.ttf')
    want = want & set(font.getBestCmap())
    o = Options(); o.flavor = 'woff2'; o.hinting = False; o.layout_features = ['kern', 'mark', 'mkmk', 'ccmp', 'locl', 'tnum', 'calt']; o.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    s = Subsetter(o); s.populate(unicodes=want); s.subset(font)
    font = instantiateVariableFont(font, {'wght': (400, 700)})
    for r in font['name'].names: # a cut-down copy may not carry the reserved name
        if r.nameID in (1, 3, 4, 6, 16, 25): r.string = family.replace(' ', '') if r.nameID == 6 else family
    font.flavor = 'woff2'; out = f'{web}/font/{name}.woff2'; font.save(out)
    runs = []
    for c in sorted(want):
        if runs and c == runs[-1][1] + 1: runs[-1][1] = c
        else: runs.append([c, c])
    span = ','.join(f'U+{a:X}' if a == b else f'U+{a:X}-{b:X}' for a, b in runs)
    css.append(f'@font-face {{ font-family: "{family}"; src: url(/font/{name}) format("woff2"); font-weight: 400 700; font-display: swap; unicode-range: {span}; }}')
    print(name, len(want), 'letters', os.path.getsize(out), 'bytes')
style = [l for l in open(web + '/style.css', encoding='utf8').read().split('\n') if not l.startswith('@font-face')]
open(web + '/style.css', 'w', encoding='utf8', newline='\n').write('\n'.join(style[:1] + css + style[1:]))
