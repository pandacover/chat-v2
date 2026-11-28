# python site/capture/crop.py <shots outDir> site/static/shots: crops the captures (shots.mjs) and saves
# them as WebP for the site. Needs Pillow.
import os, sys
from PIL import Image
src, dst = sys.argv[1], sys.argv[2]
os.makedirs(dst, exist_ok=True)
k = 1.44  # boxes are in 2000x1250 preview coordinates of the 2880x1800 captures
jobs = {
  'home': ('home', None, 2400),
  'chat': ('tomo-chat', None, 2400),
  'browser': ('job-thread', None, 2400),
  'artifact': ('job-artifact', None, 2400),
  'approval': ('approval-thread', (668, 336, 1670, 796), 1500),
  'teach': ('teach-thread', (672, 300, 1668, 640), 1500),
  'voice': ('voice', (628, 1062, 1712, 1228), 1600),
  'bots': ('settings-bots', (389, 222, 1611, 1056), 1800),
  'sidebar': ('teach-thread', (0, 0, 352, 575), 700),
}
for theme in ('light', 'dark'):
  for name, (srcname, box, width) in jobs.items():
    im = Image.open(os.path.join(src, f'{srcname}-{theme}.png')).convert('RGB')
    if box: im = im.crop(tuple(round(v * k) for v in box))
    if im.width > width: im = im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)
    im.save(os.path.join(dst, f'{name}-{theme}.webp'), 'WEBP', quality=84, method=6)
    # Half size too, for phones and 1x screens (Shot.svelte's srcset).
    sm = im.resize((im.width // 2, round(im.height / 2)), Image.LANCZOS)
    sm.save(os.path.join(dst, f'{name}-{theme}-sm.webp'), 'WEBP', quality=84, method=6)
    print(name, theme, im.size, sm.size)
