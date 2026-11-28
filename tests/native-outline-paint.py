#!/usr/bin/env python3
"""Check Outline pixels with acceleration on; pass --presented on Hyprland."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys

import cairo
import gi

gi.require_version('Gtk', '3.0')
gi.require_version('WebKit2', '4.1')
from gi.repository import GLib, Gtk, WebKit2

ui = Path(os.environ.get('FOLIO_TEST_UI', Path(__file__).resolve().parents[1] / 'ui'))
presented = '--presented' in sys.argv[1:]
html = '''<!doctype html><html data-theme="graphite"><head>
<link rel="stylesheet" href="styles.css">
<style>
body { display:flex; margin:0 }
#outline { width:243px; height:370px; display:flex; flex-direction:column }
#reader-scroll { width:380px; height:370px; overflow:auto }
#reader-scroll h2 { height:173px; margin:0 }
</style></head><body>
<aside id="outline"><span id="outline-count"></span><nav id="outline-items" class="sidebar-scroll"></nav></aside>
<main id="reader-scroll"></main><textarea id="document-source" hidden></textarea>
<script>
const $ = id => document.getElementById(id), current = {}, documentMode = 'edit';
</script><script src="preview.js"></script><script src="outline.js"></script><script>
outlineEntries = Array.from({length: 24}, (_, i) => {
  const element = document.createElement('h2'), button = document.createElement('button');
  element.textContent = button.textContent = 'Heading ' + i + ' with a long title to truncate';
  $('reader-scroll').append(element);
  button.className = 'outline-link';
  return { element, button, level: i === 0 ? 1 : i < 3 ? 2 : 3 };
});
buildOutlineTree();
</script></body></html>'''

window = Gtk.Window(title='Folio — native Outline paint test')
window.set_decorated(False)
window.set_default_size(700, 420)
view = WebKit2.WebView()
settings = view.get_settings()
features = WebKit2.Settings.get_all_features()
for identifier in ('AcceleratedCompositing', 'ThreadedScrolling'):
    feature = features.find(identifier)
    if not feature or not settings.get_feature_enabled(feature):
        raise SystemExit(f'{identifier} unavailable: run on an accelerated GTK display')
settings.set_allow_file_access_from_file_urls(True)
view.set_zoom_level(1.2)
window.add(view)
window.show_all()

steps = iter([(4, 5), (5, 4)] * 12)
status = 1
samples = 0


def fail(error):
    print('FAIL:', error)
    Gtk.main_quit()


def next_move():
    global status
    pair = next(steps, None)
    if pair is None:
        print(f'PASS: {samples} Outline swaps painted a complete highlight with no stale pixels (accelerated WebKitGTK)')
        status = 0
        Gtk.main_quit()
        return False
    target, previous = pair
    script = f'''(() => {{
      setActiveOutline({target}, {{ instant: true }});
      if (outlineActiveIndex !== {target}) throw new Error('Wrong active heading: ' + outlineActiveIndex);
      const coords = index => {{
        const {{left, right, top, height}} = outlineEntries[index].row.getBoundingClientRect();
        return [[left + 8, top + 5], [(left + right) / 2, top + 5], [right - 8, top + 5],
                [left + 8, top + height - 6], [(left + right) / 2, top + height - 6], [right - 8, top + height - 6]];
      }};
      const [x, y] = coords({target})[0];
      return JSON.stringify({{active: coords({target}), stale: coords({previous}), baseline: [x - 10, y]}});
    }})()'''
    view.evaluate_javascript(script, -1, None, None, None, coordinates_ready)
    return False


def coordinates_ready(webview, result):
    try:
        coordinates = json.loads(webview.evaluate_javascript_finish(result).to_string())
        GLib.timeout_add(40, snapshot, coordinates)
    except Exception as error:
        fail(error)


def snapshot(coordinates):
    if presented:
        try:
            active = json.loads(subprocess.check_output(['hyprctl', 'activewindow', '-j']))
            assert active.get('pid') == os.getpid(), 'the native test window is not focused'
            x, y = active['at']
            capture = subprocess.check_output(['grim', '-s', '1', '-g', f'{x},{y} 370x415', '-'])
            check_pixels(cairo.ImageSurface.create_from_png(io.BytesIO(capture)), coordinates)
        except Exception as error:
            fail(error)
    else:
        view.get_snapshot(WebKit2.SnapshotRegion.VISIBLE, WebKit2.SnapshotOptions.NONE,
                          None, pixels_ready, coordinates)
    return False


def pixels_ready(webview, result, coordinates):
    try:
        check_pixels(webview.get_snapshot_finish(result), coordinates)
    except Exception as error:
        fail(error)


def check_pixels(surface, coordinates):
    global samples
    surface.flush()
    data = surface.get_data()

    def pixel(point):
        x, y = (round(value * view.get_zoom_level()) for value in point)
        assert 0 <= x < surface.get_width() and 0 <= y < surface.get_height(), ('sample clipped', x, y)
        start = y * surface.get_stride() + x * 4
        return bytes(data[start:start + 3])

    baseline = pixel(coordinates['baseline'])
    active = [pixel(point) for point in coordinates['active']]
    stale = [pixel(point) for point in coordinates['stale']]
    assert active[0] != baseline and len(set(active)) == 1, ('split or missing highlight', samples, active, baseline)
    assert stale == [baseline] * len(stale), ('stale highlight', samples, stale, baseline)
    samples += 1
    GLib.idle_add(next_move)


def on_load(_, event):
    if event == WebKit2.LoadEvent.FINISHED:
        GLib.timeout_add(850 if presented else 250, next_move)


view.connect('load-changed', on_load)
view.load_html(html, (ui / 'index.html').as_uri())
GLib.timeout_add_seconds(20, lambda: fail('native Outline probe timed out'))
Gtk.main()
raise SystemExit(status)
