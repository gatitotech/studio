#!/usr/bin/env python3
"""Native Linux computer-use helper for Gatita Studio (X11 + Wayland)."""

import base64
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import time
import zlib

try:
    from PIL import Image, ImageDraw, ImageFont
    HAS_PIL = True
except Exception:
    HAS_PIL = False

# Minimal 5x7 bitmap font for zero-dependency pure-Python PNG overlay rendering.
FONT_5X7 = {
    '0': [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
    '1': [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
    '2': [0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F],
    '3': [0x0E, 0x11, 0x01, 0x06, 0x01, 0x11, 0x0E],
    '4': [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
    '5': [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
    '6': [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
    '7': [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
    '8': [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
    '9': [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
    'A': [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
    'B': [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
    'C': [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
    'D': [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
    'E': [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
    'F': [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
    'G': [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
    'H': [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
    'I': [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
    'J': [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
    'K': [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
    'L': [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
    'M': [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
    'N': [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
    'O': [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
    'P': [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
    'Q': [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
    'R': [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
    'S': [0x0E, 0x11, 0x10, 0x0E, 0x01, 0x11, 0x0E],
    'T': [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    'U': [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
    'V': [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
    'W': [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
    'X': [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
    'Y': [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
    'Z': [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
}


def col_label(index):
    n = int(index)
    out = ''
    while n >= 0:
        out = chr(65 + (n % 26)) + out
        n = (n // 26) - 1
    return out


def session_type():
    if os.environ.get('WAYLAND_DISPLAY') or os.environ.get('XDG_SESSION_TYPE', '').lower() == 'wayland':
        return 'wayland'
    return 'x11'


def run_cmd(cmd, timeout=10):
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
    return proc.returncode, proc.stdout, proc.stderr


def check_cmd(cmd, timeout=10):
    rc, out, err = run_cmd(cmd, timeout=timeout)
    if rc != 0:
        msg = (err or out or '').strip()
        raise RuntimeError(msg or f"{cmd[0]} failed with exit status {rc}")
    return out


def query_monitors():
    sess = session_type()
    monitors = []

    if sess == 'wayland':
        if shutil.which('hyprctl'):
            rc, out, _ = run_cmd(['hyprctl', 'monitors', '-j'])
            if rc == 0:
                try:
                    data = json.loads(out)
                    for i, m in enumerate(data):
                        monitors.append({
                            'index': i,
                            'primary': i == 0 or bool(m.get('focused')),
                            'left': int(m.get('x', 0)),
                            'top': int(m.get('y', 0)),
                            'width': int(m.get('width', 1920)),
                            'height': int(m.get('height', 1080)),
                            'scale': float(m.get('scale', 1.0) or 1.0),
                        })
                except Exception:
                    monitors = []
        if not monitors and shutil.which('swaymsg'):
            rc, out, _ = run_cmd(['swaymsg', '-t', 'get_outputs'])
            if rc == 0:
                try:
                    data = json.loads(out)
                    for i, m in enumerate([x for x in data if x.get('active')]):
                        rect = m.get('rect') or {}
                        monitors.append({
                            'index': i,
                            'primary': i == 0 or bool(m.get('focused')),
                            'left': int(rect.get('x', 0)),
                            'top': int(rect.get('y', 0)),
                            'width': int(rect.get('width', 1920)),
                            'height': int(rect.get('height', 1080)),
                            'scale': float(m.get('scale', 1.0) or 1.0),
                        })
                except Exception:
                    monitors = []
        if not monitors and shutil.which('wlr-randr'):
            rc, out, _ = run_cmd(['wlr-randr'])
            if rc == 0:
                blocks = re.split(r'\n(?=\S)', out.strip())
                for b in blocks:
                    if 'Enabled: no' in b:
                        continue
                    mode_m = re.search(r'(\d+)x(\d+)\s+px,\s+[\d.]+\s+Hz\s+\(current\)', b)
                    pos_m = re.search(r'Position:\s*(-?\d+),(-?\d+)', b)
                    scale_m = re.search(r'Scale:\s*([\d.]+)', b)
                    if mode_m:
                        monitors.append({
                            'index': len(monitors),
                            'primary': len(monitors) == 0,
                            'left': int(pos_m.group(1)) if pos_m else 0,
                            'top': int(pos_m.group(2)) if pos_m else 0,
                            'width': int(mode_m.group(1)),
                            'height': int(mode_m.group(2)),
                            'scale': float(scale_m.group(1)) if scale_m else 1.0,
                        })

    if not monitors and shutil.which('xrandr'):
        rc, out, _ = run_cmd(['xrandr', '--query'])
        if rc == 0:
            for line in out.splitlines():
                m = re.search(r'\bconnected\b(?:\s+(primary))?\s+(\d+)x(\d+)\+(-?\d+)\+(-?\d+)', line)
                if m:
                    monitors.append({
                        'index': len(monitors),
                        'primary': bool(m.group(1)) or len(monitors) == 0,
                        'left': int(m.group(4)),
                        'top': int(m.group(5)),
                        'width': int(m.group(2)),
                        'height': int(m.group(3)),
                        'scale': 1.0,
                    })

    if not monitors:
        monitors = [{'index': 0, 'primary': True, 'left': 0, 'top': 0, 'width': 1920, 'height': 1080, 'scale': 1.0}]

    primary = next((m for m in monitors if m.get('primary')), monitors[0])
    min_x = min(m['left'] for m in monitors)
    min_y = min(m['top'] for m in monitors)
    max_x = max(m['left'] + m['width'] for m in monitors)
    max_y = max(m['top'] + m['height'] for m in monitors)

    return {
        'monitors': monitors,
        'primaryBounds': {
            'left': primary['left'],
            'top': primary['top'],
            'width': primary['width'],
            'height': primary['height'],
        },
        'virtualBounds': {
            'left': min_x,
            'top': min_y,
            'width': max_x - min_x,
            'height': max_y - min_y,
        },
    }


def query_cursor():
    if session_type() == 'wayland' and shutil.which('hyprctl'):
        rc, out, _ = run_cmd(['hyprctl', 'cursorpos', '-j'])
        if rc == 0:
            try:
                pos = json.loads(out)
                return int(pos.get('x', 0)), int(pos.get('y', 0))
            except Exception:
                pass
    if shutil.which('xdotool'):
        rc, out, _ = run_cmd(['xdotool', 'getmouselocation', '--shell'])
        if rc == 0:
            xm = re.search(r'X=(-?\d+)', out)
            ym = re.search(r'Y=(-?\d+)', out)
            if xm and ym:
                return int(xm.group(1)), int(ym.group(1))
    return 0, 0


def query_active_window():
    if session_type() == 'wayland' and shutil.which('hyprctl'):
        rc, out, _ = run_cmd(['hyprctl', 'activewindow', '-j'])
        if rc == 0:
            try:
                win = json.loads(out)
                title = str(win.get('title') or win.get('class') or '').strip()
                if title:
                    return {'title': title}
            except Exception:
                pass
    if shutil.which('xdotool'):
        rc, win_id, _ = run_cmd(['xdotool', 'getactivewindow'])
        if rc == 0 and win_id.strip():
            rc2, name, _ = run_cmd(['xdotool', 'getwindowname', win_id.strip()])
            if rc2 == 0:
                return {'title': name.strip()}
    return {'title': ''}


# ---------------- Pure-Python PNG Fallback ----------------

def _paeth(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def decode_png_rgba(path):
    with open(path, 'rb') as f:
        data = f.read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('Not a PNG file.')
    pos = 8
    width = height = bit_depth = color_type = 0
    idat = bytearray()
    while pos < len(data):
        length = struct.unpack('>I', data[pos:pos + 4])[0]
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b'IHDR':
            width, height, bit_depth, color_type, _, _, interlace = struct.unpack('>IIBBBBB', chunk)
            if bit_depth != 8 or interlace != 0 or color_type not in (2, 6):
                raise ValueError(f'Unsupported PNG format (depth={bit_depth}, type={color_type}, interlace={interlace}).')
        elif ctype == b'IDAT':
            idat.extend(chunk)
        elif ctype == b'IEND':
            break

    bpp = 4 if color_type == 6 else 3
    raw = zlib.decompress(bytes(idat))
    stride = width * bpp
    rgba = bytearray(width * height * 4)
    prev = bytearray(stride)
    idx = 0
    for y in range(height):
        ftype = raw[idx]
        idx += 1
        row = bytearray(raw[idx:idx + stride])
        idx += stride
        if ftype == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + _paeth(a, b, c)) & 0xFF
        prev = row
        out_off = y * width * 4
        if bpp == 4:
            rgba[out_off:out_off + width * 4] = row
        else:
            for x in range(width):
                s = x * 3
                d = out_off + x * 4
                rgba[d] = row[s]
                rgba[d + 1] = row[s + 1]
                rgba[d + 2] = row[s + 2]
                rgba[d + 3] = 255
    return width, height, rgba


def encode_png_rgba(path, width, height, rgba):
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        off = y * stride
        raw.extend(rgba[off:off + stride])
    compressed = zlib.compress(bytes(raw), level=6)

    def chunk(ctype, body):
        crc = zlib.crc32(ctype + body) & 0xFFFFFFFF
        return struct.pack('>I', len(body)) + ctype + body + struct.pack('>I', crc)

    ihdr = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n')
        f.write(chunk(b'IHDR', ihdr))
        f.write(chunk(b'IDAT', compressed))
        f.write(chunk(b'IEND', b''))


def crop_and_resize_rgba(src_w, src_h, src_rgba, crop_rect, target_w, target_h):
    cx, cy, cw, ch = crop_rect
    dst = bytearray(target_w * target_h * 4)
    for y in range(target_h):
        sy = min(src_h - 1, max(0, cy + int((y + 0.5) * ch / target_h)))
        src_row = sy * src_w * 4
        dst_row = y * target_w * 4
        for x in range(target_w):
            sx = min(src_w - 1, max(0, cx + int((x + 0.5) * cw / target_w)))
            si = src_row + sx * 4
            di = dst_row + x * 4
            dst[di:di + 4] = src_rgba[si:si + 4]
    return dst


def blend_px(rgba, w, h, x, y, r, g, b, a):
    if x < 0 or y < 0 or x >= w or y >= h:
        return
    i = (y * w + x) * 4
    inv = 255 - a
    rgba[i] = (rgba[i] * inv + r * a) // 255
    rgba[i + 1] = (rgba[i + 1] * inv + g * a) // 255
    rgba[i + 2] = (rgba[i + 2] * inv + b * a) // 255
    rgba[i + 3] = 255


def fill_rect_rgba(rgba, w, h, x0, y0, rw, rh, col):
    r, g, b, a = col
    for y in range(max(0, y0), min(h, y0 + rh)):
        for x in range(max(0, x0), min(w, x0 + rw)):
            blend_px(rgba, w, h, x, y, r, g, b, a)


def draw_text_rgba(rgba, w, h, text, x0, y0, col):
    r, g, b, a = col
    cx = x0
    for ch in str(text).upper():
        glyph = FONT_5X7.get(ch)
        if glyph:
            for row_i, bits in enumerate(glyph):
                for col_i in range(5):
                    if bits & (1 << (4 - col_i)):
                        blend_px(rgba, w, h, cx + col_i, y0 + row_i, r, g, b, a)
        cx += 6


def draw_pill_rgba(rgba, w, h, text, x0, y0, fg, bg):
    tw = max(5, len(str(text)) * 6 - 1) + 4
    th = 11
    x0 = max(1, min(w - tw - 1, int(x0)))
    y0 = max(1, min(h - th - 1, int(y0)))
    fill_rect_rgba(rgba, w, h, x0, y0, tw, th, bg)
    draw_text_rgba(rgba, w, h, text, x0 + 2, y0 + 2, fg)
    return tw, th


def draw_circle_rgba(rgba, w, h, cx, cy, rad, col):
    r, g, b, a = col
    for deg in range(0, 360, 3):
        import math
        radian = math.radians(deg)
        for dr in (-1, 0, 1):
            px = int(round(cx + (rad + dr) * math.cos(radian)))
            py = int(round(cy + (rad + dr) * math.sin(radian)))
            blend_px(rgba, w, h, px, py, r, g, b, a)


def render_overlay_pure_python(raw_path, out_path, virtual_bounds, bounds, max_width, cols, rows, draw_grid, show_cursor, cursor_pos, last_click, is_crop):
    src_w, src_h, src_rgba = decode_png_rgba(raw_path)
    crop_x = max(0, bounds['left'] - virtual_bounds['left'])
    crop_y = max(0, bounds['top'] - virtual_bounds['top'])
    crop_w = min(src_w - crop_x, bounds['width'])
    crop_h = min(src_h - crop_y, bounds['height'])
    if crop_w < 16 or crop_h < 16:
        crop_x, crop_y, crop_w, crop_h = 0, 0, src_w, src_h

    target_w, target_h = crop_w, crop_h
    if target_w > max_width:
        target_h = max(32, int(round(target_h * (max_width / target_w))))
        target_w = max_width
    elif is_crop and target_w < 960:
        up = min(2.5, 1280.0 / target_w)
        if up > 1.05:
            target_w = int(round(target_w * up))
            target_h = int(round(target_h * up))

    rgba = crop_and_resize_rgba(src_w, src_h, src_rgba, (crop_x, crop_y, crop_w, crop_h), target_w, target_h)

    if draw_grid:
        for t in range(50, 1000, 50):
            px = int(round((t / 1000.0) * (target_w - 1)))
            py = int(round((t / 1000.0) * (target_h - 1)))
            col = (255, 115, 20, 62) if (t % 100 == 0) else (255, 130, 30, 26)
            fill_rect_rgba(rgba, target_w, target_h, px, 0, 1, target_h, col)
            fill_rect_rgba(rgba, target_w, target_h, 0, py, target_w, 1, col)

        for tx in range(100, 1000, 100):
            for ty in range(100, 1000, 100):
                cx = int(round((tx / 1000.0) * target_w))
                cy = int(round((ty / 1000.0) * target_h))
                fill_rect_rgba(rgba, target_w, target_h, cx - 4, cy, 9, 1, (255, 165, 90, 130))
                fill_rect_rgba(rgba, target_w, target_h, cx, cy - 4, 1, 9, (255, 165, 90, 130))

        bg = (12, 14, 18, 175)
        fg = (245, 245, 245, 240)
        efg = (255, 165, 90, 230)
        for t in range(100, 1000, 100):
            lbl = str(t)
            tx = int(round((t / 1000.0) * target_w))
            ty = int(round((t / 1000.0) * target_h))
            draw_pill_rgba(rgba, target_w, target_h, lbl, tx - 11, 2, fg, bg)
            draw_pill_rgba(rgba, target_w, target_h, lbl, tx - 11, target_h - 13, fg, bg)
            draw_pill_rgba(rgba, target_w, target_h, lbl, 2, ty - 5, fg, bg)
            draw_pill_rgba(rgba, target_w, target_h, lbl, target_w - 24, ty - 5, fg, bg)

        cell_w = target_w / float(cols)
        cell_h = target_h / float(rows)
        for c in range(cols):
            draw_pill_rgba(rgba, target_w, target_h, col_label(c), (c + 0.5) * cell_w - 5, 16, efg, bg)
        for r in range(rows):
            draw_pill_rgba(rgba, target_w, target_h, str(r + 1), 28, (r + 0.5) * cell_h - 5, efg, bg)

    if last_click and last_click.get('x') is not None and last_click.get('y') is not None:
        lx = int(last_click['x'])
        ly = int(last_click['y'])
        if bounds['left'] <= lx < bounds['left'] + bounds['width'] and bounds['top'] <= ly < bounds['top'] + bounds['height']:
            cx = int(round(((lx - bounds['left']) / float(bounds['width'])) * target_w))
            cy = int(round(((ly - bounds['top']) / float(bounds['height'])) * target_h))
            draw_circle_rgba(rgba, target_w, target_h, cx, cy, 12, (0, 229, 255, 245))
            fill_rect_rgba(rgba, target_w, target_h, cx - 16, cy, 33, 2, (0, 229, 255, 245))
            fill_rect_rgba(rgba, target_w, target_h, cx, cy - 16, 2, 33, (0, 229, 255, 245))

    if show_cursor:
        cx_px, cy_px = cursor_pos
        if bounds['left'] <= cx_px < bounds['left'] + bounds['width'] and bounds['top'] <= cy_px < bounds['top'] + bounds['height']:
            sx = int(round(((cx_px - bounds['left']) / float(bounds['width'])) * target_w))
            sy = int(round(((cy_px - bounds['top']) / float(bounds['height'])) * target_h))
            draw_circle_rgba(rgba, target_w, target_h, sx, sy, 9, (255, 102, 0, 245))

    encode_png_rgba(out_path, target_w, target_h, rgba)
    return out_path, 'image/png', target_w, target_h


def render_overlay_pil(raw_path, out_path, virtual_bounds, bounds, max_width, cols, rows, draw_grid, show_cursor, cursor_pos, last_click, is_crop):
    img = Image.open(raw_path).convert('RGBA')
    src_w, src_h = img.size
    crop_x = max(0, bounds['left'] - virtual_bounds['left'])
    crop_y = max(0, bounds['top'] - virtual_bounds['top'])
    crop_w = min(src_w - crop_x, bounds['width'])
    crop_h = min(src_h - crop_y, bounds['height'])
    if crop_w >= 16 and crop_h >= 16 and (crop_x != 0 or crop_y != 0 or crop_w != src_w or crop_h != src_h):
        img = img.crop((crop_x, crop_y, crop_x + crop_w, crop_y + crop_h))

    target_w, target_h = img.size
    if target_w > max_width:
        target_h = max(32, int(round(target_h * (max_width / target_w))))
        target_w = max_width
    elif is_crop and target_w < 960:
        up = min(2.5, 1280.0 / target_w)
        if up > 1.05:
            target_w = int(round(target_w * up))
            target_h = int(round(target_h * up))

    if (target_w, target_h) != img.size:
        img = img.resize((target_w, target_h), Image.Resampling.BICUBIC)

    overlay = Image.new('RGBA', img.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    font = ImageFont.load_default()

    if draw_grid:
        for t in range(50, 1000, 50):
            px = (t / 1000.0) * target_w
            py = (t / 1000.0) * target_h
            col = (255, 115, 20, 62) if (t % 100 == 0) else (255, 130, 30, 26)
            draw.line([(px, 0), (px, target_h)], fill=col, width=1)
            draw.line([(0, py), (target_w, py)], fill=col, width=1)

        for tx in range(100, 1000, 100):
            for ty in range(100, 1000, 100):
                cx = (tx / 1000.0) * target_w
                cy = (ty / 1000.0) * target_h
                draw.line([(cx - 4, cy), (cx + 4, cy)], fill=(255, 165, 90, 128), width=1)
                draw.line([(cx, cy - 4), (cx, cy + 4)], fill=(255, 165, 90, 128), width=1)

        def pill(txt, x, y, fg):
            bbox = draw.textbbox((0, 0), txt, font=font)
            tw = (bbox[2] - bbox[0]) + 6
            th = (bbox[3] - bbox[1]) + 4
            px = max(2, min(target_w - tw - 2, x))
            py = max(2, min(target_h - th - 2, y))
            draw.rounded_rectangle([px, py, px + tw, py + th], radius=3, fill=(12, 14, 18, 175))
            draw.text((px + 3, py + 1), txt, fill=fg, font=font)
            return tw, th

        for t in range(100, 1000, 100):
            s = str(t)
            tx = (t / 1000.0) * target_w
            ty = (t / 1000.0) * target_h
            pill(s, tx - 12, 2, (245, 245, 245, 240))
            pill(s, tx - 12, target_h - 18, (245, 245, 245, 240))
            pill(s, 2, ty - 7, (245, 245, 245, 240))
            pill(s, target_w - 28, ty - 7, (245, 245, 245, 240))

        cell_w = target_w / float(cols)
        cell_h = target_h / float(rows)
        for c in range(cols):
            pill(col_label(c), (c + 0.5) * cell_w - 6, 20, (255, 165, 90, 230))
        for r in range(rows):
            pill(str(r + 1), 32, (r + 0.5) * cell_h - 7, (255, 165, 90, 230))

    if last_click and last_click.get('x') is not None and last_click.get('y') is not None:
        lx = int(last_click['x'])
        ly = int(last_click['y'])
        if bounds['left'] <= lx < bounds['left'] + bounds['width'] and bounds['top'] <= ly < bounds['top'] + bounds['height']:
            cx = ((lx - bounds['left']) / float(bounds['width'])) * target_w
            cy = ((ly - bounds['top']) / float(bounds['height'])) * target_h
            draw.ellipse([cx - 12, cy - 12, cx + 12, cy + 12], outline=(0, 0, 0, 220), width=4)
            draw.ellipse([cx - 12, cy - 12, cx + 12, cy + 12], outline=(0, 229, 255, 245), width=2)
            draw.line([(cx - 16, cy), (cx + 16, cy)], fill=(0, 229, 255, 245), width=2)
            draw.line([(cx, cy - 16), (cx, cy + 16)], fill=(0, 229, 255, 245), width=2)

    if show_cursor:
        cx_px, cy_px = cursor_pos
        if bounds['left'] <= cx_px < bounds['left'] + bounds['width'] and bounds['top'] <= cy_px < bounds['top'] + bounds['height']:
            sx = ((cx_px - bounds['left']) / float(bounds['width'])) * target_w
            sy = ((cy_px - bounds['top']) / float(bounds['height'])) * target_h
            draw.ellipse([sx - 9, sy - 9, sx + 9, sy + 9], outline=(0, 0, 0, 220), width=4)
            draw.ellipse([sx - 9, sy - 9, sx + 9, sy + 9], outline=(255, 102, 0, 245), width=2)

    combined = Image.alpha_composite(img, overlay)
    combined.save(out_path, format='PNG')
    if os.path.getsize(out_path) > 1572864:
        jpg_path = re.sub(r'\.png$', '.jpg', out_path, flags=re.IGNORECASE)
        combined.convert('RGB').save(jpg_path, format='JPEG', quality=90)
        os.remove(out_path)
        return jpg_path, 'image/jpeg', target_w, target_h
    return out_path, 'image/png', target_w, target_h


def capture_raw(raw_path, bounds, virtual_bounds, is_exact_region):
    sess = session_type()
    if sess == 'wayland':
        if shutil.which('grim'):
            if is_exact_region:
                geom = f"{bounds['left']},{bounds['top']} {bounds['width']}x{bounds['height']}"
                rc, _, err = run_cmd(['grim', '-g', geom, raw_path])
            else:
                rc, _, err = run_cmd(['grim', raw_path])
            if rc == 0 and os.path.exists(raw_path):
                return is_exact_region
            raise RuntimeError(err.strip() or 'grim failed to capture Wayland screenshot.')
        if shutil.which('gnome-screenshot'):
            rc, _, err = run_cmd(['gnome-screenshot', '-f', raw_path])
            if rc == 0 and os.path.exists(raw_path):
                return False
            raise RuntimeError(err.strip() or 'gnome-screenshot failed.')
        raise RuntimeError('No Wayland screenshot tool found. Install grim (wlroots) or gnome-screenshot.')

    if shutil.which('maim'):
        if is_exact_region:
            geom = f"{bounds['width']}x{bounds['height']}+{bounds['left']}+{bounds['top']}"
            rc, _, err = run_cmd(['maim', '-g', geom, raw_path])
        else:
            rc, _, err = run_cmd(['maim', raw_path])
        if rc == 0 and os.path.exists(raw_path):
            return is_exact_region
    if shutil.which('scrot'):
        rc, _, err = run_cmd(['scrot', '-z', raw_path])
        if rc == 0 and os.path.exists(raw_path):
            return False
    if shutil.which('import'):
        rc, _, err = run_cmd(['import', '-window', 'root', raw_path])
        if rc == 0 and os.path.exists(raw_path):
            return False
    raise RuntimeError('No Linux screenshot tool found. On X11 install scrot or maim; on Wayland install grim.')


def find_app_window(app_name):
    query = str(app_name or '').strip()
    if not query:
        return None
    q_low = query.lower()
    if session_type() == 'wayland' and shutil.which('hyprctl'):
        rc, out, _ = run_cmd(['hyprctl', 'clients', '-j'])
        if rc == 0:
            try:
                clients = json.loads(out)
                for c in clients:
                    cls = str(c.get('class') or '')
                    title = str(c.get('title') or '')
                    if q_low in cls.lower() or q_low in title.lower():
                        at = c.get('at') or [0, 0]
                        sz = c.get('size') or [0, 0]
                        if int(sz[0]) >= 40 and int(sz[1]) >= 40:
                            return {
                                'app': cls or title,
                                'pid': int(c.get('pid') or 0),
                                'windowId': str(c.get('address') or ''),
                                'title': title,
                                'bounds': {'left': int(at[0]), 'top': int(at[1]), 'width': int(sz[0]), 'height': int(sz[1])},
                            }
            except Exception:
                pass
    if shutil.which('xdotool'):
        rc, out, _ = run_cmd(['xdotool', 'search', '--onlyvisible', '--name', query])
        wids = [w.strip() for w in out.splitlines() if w.strip()] if rc == 0 else []
        if not wids:
            rc, out, _ = run_cmd(['xdotool', 'search', '--onlyvisible', '--class', query])
            wids = [w.strip() for w in out.splitlines() if w.strip()] if rc == 0 else []
        for wid in wids:
            rcg, g_out, _ = run_cmd(['xdotool', 'getwindowgeometry', '--shell', wid])
            if rcg != 0:
                continue
            xm = re.search(r'X=(-?\d+)', g_out)
            ym = re.search(r'Y=(-?\d+)', g_out)
            wm = re.search(r'WIDTH=(\d+)', g_out)
            hm = re.search(r'HEIGHT=(\d+)', g_out)
            if xm and ym and wm and hm and int(wm.group(1)) >= 40 and int(hm.group(1)) >= 40:
                _, wname, _ = run_cmd(['xdotool', 'getwindowname', wid])
                return {
                    'app': query,
                    'pid': 0,
                    'windowId': wid,
                    'title': wname.strip(),
                    'bounds': {
                        'left': int(xm.group(1)),
                        'top': int(ym.group(1)),
                        'width': int(wm.group(1)),
                        'height': int(hm.group(1)),
                    },
                }
    return None


def capture_window_raw(raw_path, wid):
    if shutil.which('maim'):
        rc, _, err = run_cmd(['maim', '-i', str(wid), raw_path])
        if rc == 0 and os.path.exists(raw_path):
            return True
    if shutil.which('import'):
        rc, _, err = run_cmd(['import', '-window', str(wid), raw_path])
        if rc == 0 and os.path.exists(raw_path):
            return True
    return False


def check_permissions():
    sess = session_type()
    if sess == 'wayland':
        shot_tool = next((t for t in ('grim', 'gnome-screenshot') if shutil.which(t)), '')
        inp_tool = next((t for t in ('ydotool', 'wtype', 'dotool', 'xdotool') if shutil.which(t)), '')
        hint = 'Install grim and ydotool (or wtype) for Wayland computer control.'
    else:
        shot_tool = next((t for t in ('maim', 'scrot', 'import') if shutil.which(t)), '')
        inp_tool = 'xdotool' if shutil.which('xdotool') else ''
        hint = 'Install xdotool and maim (or scrot): sudo apt install xdotool maim'
    return {
        'ok': True,
        'platform': 'linux',
        'sessionType': sess,
        'ready': bool(shot_tool and inp_tool),
        'permissions': {
            'screenRecording': bool(shot_tool),
            'accessibility': bool(inp_tool),
        },
        'tools': {
            'screenshot': shot_tool or None,
            'input': inp_tool or None,
        },
        'hint': hint,
    }


def invoke_screenshot(shot):
    info = query_monitors()
    bounds = dict(info['primaryBounds'])
    is_crop = bool(shot.get('crop'))
    target_app = None

    if shot.get('app'):
        target_app = find_app_window(shot['app'])
        if not target_app:
            raise RuntimeError(f"No open window found for application: {shot['app']}")
        bounds = dict(target_app['bounds'])
    elif is_crop:
        c = shot['crop']
        bounds = {'left': int(c['left']), 'top': int(c['top']), 'width': int(c['width']), 'height': int(c['height'])}
    elif shot.get('monitor') is not None:
        idx = int(shot['monitor'])
        if 0 <= idx < len(info['monitors']):
            m = info['monitors'][idx]
            bounds = {'left': m['left'], 'top': m['top'], 'width': m['width'], 'height': m['height']}
    elif shot.get('fullScreen'):
        bounds = dict(info['virtualBounds'])

    if bounds['width'] < 16 or bounds['height'] < 16:
        raise RuntimeError(f"Invalid screenshot bounds: {bounds['width']}x{bounds['height']}")

    out_path = str(shot['outputPath'])
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    raw_path = f'{out_path}.raw.png'
    try:
        if target_app and session_type() == 'x11' and target_app.get('windowId') and capture_window_raw(raw_path, target_app['windowId']):
            already_cropped = True
        else:
            already_cropped = capture_raw(raw_path, bounds, info['virtualBounds'], is_crop or bool(target_app) or shot.get('monitor') is not None)
        vb = bounds if already_cropped else info['virtualBounds']
        max_w = int(shot.get('maxWidth') or 1920)
        max_w = max(640, min(2560, max_w))
        cols = int(shot.get('cols') or 16)
        rows = int(shot.get('rows') or 10)
        draw_grid = shot.get('grid', True) is not False
        show_cursor = shot.get('showCursor', True) is not False
        real_cursor = query_cursor()
        vc = shot.get('virtualCursor')
        if isinstance(vc, dict) and vc.get('x') is not None and vc.get('y') is not None:
            cursor_pos = (int(vc['x']), int(vc['y']))
        else:
            cursor_pos = real_cursor
        last_click = shot.get('lastClick')

        if HAS_PIL:
            final_path, media_type, w, h = render_overlay_pil(
                raw_path, out_path, vb, bounds, max_w, cols, rows, draw_grid, show_cursor, cursor_pos, last_click, is_crop,
            )
        else:
            final_path, media_type, w, h = render_overlay_pure_python(
                raw_path, out_path, vb, bounds, max_w, cols, rows, draw_grid, show_cursor, cursor_pos, last_click, is_crop,
            )

        out_obj = {
            'ok': True,
            'platform': 'linux',
            'sessionType': session_type(),
            'primaryModifier': 'CTRL',
            'path': final_path,
            'mediaType': media_type,
            'width': w,
            'height': h,
            'boundsLeft': bounds['left'],
            'boundsTop': bounds['top'],
            'screenWidth': bounds['width'],
            'screenHeight': bounds['height'],
            'scale': info['monitors'][0].get('scale', 1.0),
            'cols': cols,
            'rows': rows,
            'cursorX': cursor_pos[0],
            'cursorY': cursor_pos[1],
            'activeWindow': query_active_window(),
            'monitors': info['monitors'],
        }
        if target_app:
            out_obj['targetApp'] = {
                'app': target_app['app'],
                'pid': target_app['pid'],
                'windowId': target_app['windowId'],
                'title': target_app['title'],
            }
        return out_obj
    finally:
        if os.path.exists(raw_path):
            try:
                os.remove(raw_path)
            except OSError:
                pass


X11_KEY_MAP = {
    'CTRL': 'ctrl', 'CONTROL': 'ctrl', 'LCTRL': 'Control_L', 'RCTRL': 'Control_R',
    'SHIFT': 'shift', 'LSHIFT': 'Shift_L', 'RSHIFT': 'Shift_R',
    'ALT': 'alt', 'LALT': 'Alt_L', 'RALT': 'Alt_R', 'OPTION': 'Alt_L',
    'WIN': 'Super_L', 'SUPER': 'Super_L', 'CMD': 'Super_L', 'META': 'Super_L', 'LWIN': 'Super_L', 'RWIN': 'Super_R',
    'ENTER': 'Return', 'RETURN': 'Return',
    'ESC': 'Escape', 'ESCAPE': 'Escape',
    'SPACE': 'space', 'SPACEBAR': 'space',
    'TAB': 'Tab', 'BACKSPACE': 'BackSpace', 'BS': 'BackSpace', 'BACK': 'BackSpace',
    'DEL': 'Delete', 'DELETE': 'Delete', 'INS': 'Insert', 'INSERT': 'Insert',
    'HOME': 'Home', 'END': 'End', 'PGUP': 'Prior', 'PAGEUP': 'Prior', 'PGDN': 'Next', 'PAGEDOWN': 'Next',
    'UP': 'Up', 'DOWN': 'Down', 'LEFT': 'Left', 'RIGHT': 'Right',
    'PRINTSCREEN': 'Print', 'PRTSC': 'Print', 'SNAPSHOT': 'Print',
    'CAPSLOCK': 'Caps_Lock', 'CAPS': 'Caps_Lock',
    '-': 'minus', 'MINUS': 'minus', '=': 'equal', 'EQUALS': 'equal', 'PLUS': 'plus',
    '[': 'bracketleft', 'LBRACKET': 'bracketleft', ']': 'bracketright', 'RBRACKET': 'bracketright',
    '\\': 'backslash', 'BACKSLASH': 'backslash', ';': 'semicolon', 'SEMICOLON': 'semicolon',
    "'": 'apostrophe', 'QUOTE': 'apostrophe', ',': 'comma', 'COMMA': 'comma',
    '.': 'period', 'PERIOD': 'period', '/': 'slash', 'SLASH': 'slash',
    '`': 'grave', 'GRAVE': 'grave', 'BACKTICK': 'grave', 'TILDE': 'asciitilde',
}


def map_x11_key(tok):
    u = tok.strip().upper()
    if u in X11_KEY_MAP:
        return X11_KEY_MAP[u]
    if re.match(r'^F([1-9]|1[0-9]|20)$', u):
        return u
    if len(tok.strip()) == 1:
        return tok.strip().lower()
    return tok.strip()


def require_input_backend():
    if session_type() == 'wayland':
        if shutil.which('ydotool'):
            return 'ydotool'
        if shutil.which('dotool'):
            return 'dotool'
        if shutil.which('xdotool') and os.environ.get('DISPLAY'):
            return 'xdotool'
        raise RuntimeError('No Wayland input tool found. Install ydotool (or run under X11 with xdotool).')
    if shutil.which('xdotool'):
        return 'xdotool'
    raise RuntimeError('xdotool is required for Linux desktop control. Install it with your package manager (e.g. sudo apt install xdotool scrot).')


def btn_num(button):
    b = str(button or 'left').lower()
    if b == 'right':
        return '3'
    if b == 'middle':
        return '2'
    return '1'


def do_move(x, y):
    backend = require_input_backend()
    if backend == 'ydotool':
        check_cmd(['ydotool', 'mousemove', '--absolute', '-x', str(x), '-y', str(y)])
    else:
        check_cmd(['xdotool', 'mousemove', '--sync', str(x), str(y)])


def restore_cursor(saved):
    if not saved:
        return
    try:
        sx, sy = int(saved[0]), int(saved[1])
        time.sleep(0.012)
        do_move(sx, sy)
    except Exception:
        pass


def can_query_cursor():
    return bool((session_type() == 'wayland' and shutil.which('hyprctl')) or shutil.which('xdotool'))


def resolve_bg_window(app_name, background):
    if not background or not app_name:
        return None
    if session_type() == 'wayland':
        raise RuntimeError('Wayland isolates background windows; use focus_app (or run under X11) to interact with this app.')
    win = find_app_window(app_name)
    if not win or not win.get('windowId'):
        raise RuntimeError(f'Background target application not found: {app_name}')
    return win


def do_click(button, count, x=None, y=None, preserve_cursor=False, bg_win=None):
    backend = require_input_backend()
    if bg_win and backend == 'xdotool':
        times = max(1, min(3, int(count or 1)))
        if x is not None and y is not None:
            rx = max(0, int(x) - bg_win['bounds']['left'])
            ry = max(0, int(y) - bg_win['bounds']['top'])
            check_cmd(['xdotool', 'mousemove', '--window', str(bg_win['windowId']), str(rx), str(ry)])
        check_cmd(['xdotool', 'click', '--window', str(bg_win['windowId']), '--repeat', str(times), '--delay', '55', btn_num(button)])
        return
    saved = query_cursor() if (preserve_cursor and can_query_cursor()) else None
    try:
        if x is not None and y is not None:
            do_move(x, y)
            time.sleep(0.045)
        times = max(1, min(3, int(count or 1)))
        if backend == 'ydotool':
            code = '0xC0' if button == 'left' else ('0xC1' if button == 'right' else '0xC2')
            check_cmd(['ydotool', 'click', '--repeat', str(times), code])
        else:
            check_cmd(['xdotool', 'click', '--repeat', str(times), '--delay', '55', btn_num(button)])
    finally:
        if saved is not None:
            restore_cursor(saved)


def do_mouse_button(button, down, x=None, y=None):
    backend = require_input_backend()
    if x is not None and y is not None:
        do_move(x, y)
        time.sleep(0.04)
    if backend == 'ydotool':
        code = '0x40' if (button == 'left' and down) else ('0x80' if button == 'left' else ('0x41' if down else '0x81'))
        check_cmd(['ydotool', 'click', code])
    else:
        check_cmd(['xdotool', 'mousedown' if down else 'mouseup', btn_num(button)])


def _ease_in_out_cubic(t):
    return 4 * t * t * t if t < 0.5 else 1 - ((-2 * t + 2) ** 3) / 2.0


def do_drag(from_x, from_y, to_x, to_y, duration_ms, button='left', preserve_cursor=False):
    require_input_backend()
    saved = query_cursor() if (preserve_cursor and can_query_cursor()) else None
    try:
        do_move(from_x, from_y)
        time.sleep(0.045)
        do_mouse_button(button, True)
        time.sleep(0.045)
        dur = max(80, min(3000, int(duration_ms or 320)))
        steps = max(12, min(72, dur // 14))
        step_sleep = max(0.005, (dur / steps) / 1000.0)
        for i in range(1, steps + 1):
            k = _ease_in_out_cubic(i / float(steps))
            nx = int(round(from_x + (to_x - from_x) * k))
            ny = int(round(from_y + (to_y - from_y) * k))
            do_move(nx, ny)
            time.sleep(step_sleep)
        time.sleep(0.04)
        do_mouse_button(button, False)
    finally:
        if saved is not None:
            restore_cursor(saved)


def do_gesture(points, duration_ms, button='left', hold_button=True, preserve_cursor=False):
    import math
    if not isinstance(points, list) or len(points) < 2:
        raise ValueError('gesture requires at least 2 points.')
    require_input_backend()
    saved = query_cursor() if (preserve_cursor and can_query_cursor()) else None
    try:
        pts = [(int(p['x']), int(p['y'])) for p in points]
        do_move(pts[0][0], pts[0][1])
        time.sleep(0.035)
        if hold_button:
            do_mouse_button(button, True)
            time.sleep(0.035)
        seg_lens = []
        total_len = 0.0
        for i in range(1, len(pts)):
            d = max(1.0, math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
            seg_lens.append(d)
            total_len += d
        dur = max(80, min(4000, int(duration_ms or 420)))
        samples = max(len(pts), min(90, dur // 12))
        step_sleep = max(0.005, (dur / samples) / 1000.0)
        for s in range(1, samples + 1):
            target_dist = _ease_in_out_cubic(s / float(samples)) * total_len
            accum = 0.0
            seg_idx = len(seg_lens) - 1
            for j, seg_len in enumerate(seg_lens):
                if accum + seg_len >= target_dist:
                    seg_idx = j
                    break
                accum += seg_len
            local_t = min(1.0, max(0.0, (target_dist - accum) / seg_lens[seg_idx]))
            p0, p1 = pts[seg_idx], pts[seg_idx + 1]
            nx = int(round(p0[0] + (p1[0] - p0[0]) * local_t))
            ny = int(round(p0[1] + (p1[1] - p0[1]) * local_t))
            do_move(nx, ny)
            time.sleep(step_sleep)
        if hold_button:
            time.sleep(0.03)
            do_mouse_button(button, False)
    finally:
        if saved is not None:
            restore_cursor(saved)


def do_scroll(clicks, horizontal, x=None, y=None, preserve_cursor=False, bg_win=None):
    backend = require_input_backend()
    c = int(clicks or 0)
    if c == 0:
        return
    if bg_win and backend == 'xdotool':
        btn = ('7' if c > 0 else '6') if horizontal else ('4' if c > 0 else '5')
        check_cmd(['xdotool', 'click', '--window', str(bg_win['windowId']), '--repeat', str(abs(c)), btn])
        return
    saved = query_cursor() if (preserve_cursor and can_query_cursor()) else None
    try:
        if x is not None and y is not None:
            do_move(int(x), int(y))
            time.sleep(0.03)
        if backend == 'ydotool':
            if horizontal:
                check_cmd(['ydotool', 'mousemove', '--wheel', '-x', str(c), '-y', '0'])
            else:
                check_cmd(['ydotool', 'mousemove', '--wheel', '-x', '0', '-y', str(c)])
        else:
            btn = ('7' if c > 0 else '6') if horizontal else ('4' if c > 0 else '5')
            check_cmd(['xdotool', 'click', '--repeat', str(abs(c)), btn])
    finally:
        if saved is not None:
            restore_cursor(saved)


def do_type(text, char_delay_ms, bg_win=None):
    s = str(text or '')
    if not s:
        return
    if bg_win and shutil.which('xdotool'):
        delay = max(0, min(50, int(char_delay_ms if char_delay_ms is not None else 6)))
        check_cmd(['xdotool', 'type', '--window', str(bg_win['windowId']), '--clearmodifiers', '--delay', str(delay), '--', s])
        return
    if session_type() == 'wayland' and shutil.which('wtype'):
        check_cmd(['wtype', s])
        return
    backend = require_input_backend()
    delay = max(0, min(50, int(char_delay_ms if char_delay_ms is not None else 6)))
    if backend == 'ydotool':
        check_cmd(['ydotool', 'type', '--key-delay', str(delay), '--', s])
    else:
        check_cmd(['xdotool', 'type', '--clearmodifiers', '--delay', str(delay), '--', s])


def do_key(keys, hold_ms, bg_win=None):
    parts = [p.strip() for p in str(keys or '').split('+') if p.strip()]
    if not parts:
        raise ValueError('Empty key combo.')
    backend = require_input_backend()
    if backend == 'ydotool':
        raise RuntimeError('Key combos on Wayland require xdotool (XWayland) or wtype.')
    mapped = '+'.join(map_x11_key(p) for p in parts)
    cmd = ['xdotool', 'key']
    if bg_win:
        cmd.extend(['--window', str(bg_win['windowId'])])
    cmd.extend(['--clearmodifiers', '--delay', str(max(20, min(3000, int(hold_ms or 35)))), mapped])
    check_cmd(cmd)


def list_apps():
    apps = []
    if session_type() == 'wayland' and shutil.which('hyprctl'):
        rc, out, _ = run_cmd(['hyprctl', 'clients', '-j'])
        if rc == 0:
            try:
                clients = json.loads(out)
                seen = set()
                for c in clients:
                    cls = str(c.get('class') or c.get('title') or '').strip()
                    pid = int(c.get('pid') or 0)
                    if not cls or (cls, pid) in seen:
                        continue
                    seen.add((cls, pid))
                    apps.append({'name': cls, 'pid': pid, 'title': str(c.get('title') or cls), 'active': False})
                return apps
            except Exception:
                pass
    if shutil.which('wmctrl'):
        rc, out, _ = run_cmd(['wmctrl', '-lp'])
        if rc == 0:
            for line in out.splitlines():
                parts = line.split(None, 4)
                if len(parts) >= 5:
                    apps.append({'name': parts[4], 'pid': int(parts[2]) if parts[2].isdigit() else 0, 'title': parts[4], 'active': False})
            return apps
    if shutil.which('xdotool'):
        rc, out, _ = run_cmd(['xdotool', 'search', '--onlyvisible', '--name', '.*'])
        if rc == 0:
            for wid in out.splitlines()[:30]:
                wid = wid.strip()
                if not wid:
                    continue
                rc2, name, _ = run_cmd(['xdotool', 'getwindowname', wid])
                if rc2 == 0 and name.strip():
                    apps.append({'name': name.strip(), 'title': name.strip(), 'active': False})
    return apps


def focus_app(app_name, launch=False):
    query = str(app_name or '').strip()
    if not query:
        raise ValueError('focus_app requires an app name.')
    if session_type() == 'wayland' and shutil.which('hyprctl'):
        rc, _, _ = run_cmd(['hyprctl', 'dispatch', 'focuswindow', f'class:{query}'])
        if rc == 0:
            return {'ok': True, 'app': query}
    if shutil.which('wmctrl'):
        rc, _, _ = run_cmd(['wmctrl', '-a', query])
        if rc == 0:
            time.sleep(0.08)
            return {'ok': True, 'app': query}
    if shutil.which('xdotool'):
        rc, out, _ = run_cmd(['xdotool', 'search', '--onlyvisible', '--name', query])
        wids = [w.strip() for w in out.splitlines() if w.strip()] if rc == 0 else []
        if wids:
            check_cmd(['xdotool', 'windowactivate', '--sync', wids[0]])
            return {'ok': True, 'app': query}
    if launch:
        return open_app(query, '')
    raise RuntimeError(f'Application not found: {query}')


def open_app(app_name, url=''):
    name = str(app_name or '').strip()
    target_url = str(url or '').strip()
    if not name and not target_url:
        raise ValueError('open_app requires app or url.')
    if name and shutil.which(name):
        args = [name] + ([target_url] if target_url else [])
        subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    elif target_url and shutil.which('xdg-open'):
        subprocess.Popen(['xdg-open', target_url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    elif name and shutil.which('gtk-launch'):
        subprocess.Popen(['gtk-launch', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    elif shutil.which('xdg-open'):
        subprocess.Popen(['xdg-open', name or target_url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    else:
        raise RuntimeError(f'Unable to launch application: {name or target_url}')
    time.sleep(0.45)
    return {'ok': True, 'app': name or target_url}


def run_step(step):
    delay_ms = int(step.get('delayMs') or 0)
    if delay_ms > 0:
        time.sleep(min(15000, delay_ms) / 1000.0)
    act = str(step.get('action') or '')
    if act == 'move':
        do_move(int(step['x']), int(step['y']))
    elif act == 'click':
        cnt = int(step['count']) if step.get('count') is not None else (2 if step.get('doubleClick') else 1)
        do_click(step.get('button', 'left'), cnt, step.get('x'), step.get('y'), bool(step.get('preserveCursor')))
    elif act == 'mouse_down':
        do_mouse_button(step.get('button', 'left'), True, step.get('x'), step.get('y'))
    elif act == 'mouse_up':
        do_mouse_button(step.get('button', 'left'), False, step.get('x'), step.get('y'))
    elif act == 'drag':
        do_drag(
            int(step['fromX']), int(step['fromY']), int(step['toX']), int(step['toY']),
            step.get('durationMs'), step.get('button', 'left'), bool(step.get('preserveCursor')),
        )
    elif act == 'gesture':
        do_gesture(
            step.get('points'), step.get('durationMs'),
            step.get('button', 'left'), step.get('holdButton', True) is not False, bool(step.get('preserveCursor')),
        )
    elif act == 'scroll':
        do_scroll(step.get('clicks'), bool(step.get('horizontal')), step.get('x'), step.get('y'), bool(step.get('preserveCursor')))
    elif act == 'type':
        do_type(step.get('text'), step.get('charDelayMs'))
    elif act == 'key':
        do_key(step.get('keys'), step.get('holdMs'))
    elif act == 'wait':
        ms = max(10, min(15000, int(step['ms'])))
        time.sleep(ms / 1000.0)
    else:
        raise ValueError(f'Unknown sequence step action: {act}')
    after_ms = int(step.get('afterMs') or 0)
    if after_ms > 0:
        time.sleep(min(15000, after_ms) / 1000.0)


def main():
    try:
        if len(sys.argv) < 2:
            raise ValueError('Missing payload.')
        payload = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
        action = str(payload.get('action') or '')

        if action == 'info':
            info = query_monitors()
            cx, cy = query_cursor()
            print(json.dumps({
                'ok': True,
                'platform': 'linux',
                'sessionType': session_type(),
                'primaryModifier': 'CTRL',
                'primaryBounds': info['primaryBounds'],
                'virtualBounds': info['virtualBounds'],
                'monitors': info['monitors'],
                'cursorX': cx,
                'cursorY': cy,
                'scale': info['monitors'][0].get('scale', 1.0),
                'activeWindow': query_active_window(),
            }))
        elif action in ('check_permissions', 'request_permissions'):
            print(json.dumps(check_permissions()))
        elif action == 'screenshot':
            print(json.dumps(invoke_screenshot(payload)))
        elif action == 'list_apps':
            print(json.dumps({'ok': True, 'apps': list_apps()}))
        elif action == 'focus_app':
            print(json.dumps(focus_app(payload.get('app'), bool(payload.get('launch')))))
        elif action == 'open_app':
            print(json.dumps(open_app(payload.get('app'), payload.get('url'))))
        elif action == 'move':
            x, y = int(payload['x']), int(payload['y'])
            do_move(x, y)
            print(json.dumps({'ok': True, 'x': x, 'y': y}))
        elif action == 'click':
            bg_win = resolve_bg_window(payload.get('app'), bool(payload.get('background')))
            btn = str(payload.get('button') or 'left')
            cnt = int(payload['count']) if payload.get('count') is not None else (2 if payload.get('doubleClick') else 1)
            do_click(btn, cnt, payload.get('x'), payload.get('y'), bool(payload.get('preserveCursor')), bg_win)
            if payload.get('x') is not None and payload.get('y') is not None:
                cx, cy = int(payload['x']), int(payload['y'])
            else:
                cx, cy = query_cursor()
            res_obj = {'ok': True, 'button': btn, 'count': cnt, 'x': cx, 'y': cy}
            if bg_win:
                res_obj.update({'background': True, 'app': bg_win['app']})
            print(json.dumps(res_obj))
        elif action == 'scroll':
            bg_win = resolve_bg_window(payload.get('app'), bool(payload.get('background')))
            do_scroll(payload.get('clicks'), bool(payload.get('horizontal')), payload.get('x'), payload.get('y'), bool(payload.get('preserveCursor')), bg_win)
            res_obj = {'ok': True, 'clicks': int(payload.get('clicks') or 0), 'horizontal': bool(payload.get('horizontal'))}
            if bg_win:
                res_obj.update({'background': True, 'app': bg_win['app']})
            print(json.dumps(res_obj))
        elif action == 'type':
            bg_win = resolve_bg_window(payload.get('app'), bool(payload.get('background')))
            do_type(payload.get('text'), payload.get('charDelayMs'), bg_win)
            res_obj = {'ok': True, 'characters': len(str(payload.get('text') or ''))}
            if bg_win:
                res_obj.update({'background': True, 'app': bg_win['app']})
            print(json.dumps(res_obj))
        elif action == 'key':
            bg_win = resolve_bg_window(payload.get('app'), bool(payload.get('background')))
            do_key(payload.get('keys'), payload.get('holdMs'), bg_win)
            res_obj = {'ok': True, 'keys': str(payload.get('keys') or '')}
            if bg_win:
                res_obj.update({'background': True, 'app': bg_win['app']})
            print(json.dumps(res_obj))
        elif action == 'drag':
            do_drag(
                int(payload['fromX']), int(payload['fromY']), int(payload['toX']), int(payload['toY']),
                payload.get('durationMs'), payload.get('button', 'left'), bool(payload.get('preserveCursor')),
            )
            print(json.dumps({
                'ok': True,
                'fromX': int(payload['fromX']), 'fromY': int(payload['fromY']),
                'toX': int(payload['toX']), 'toY': int(payload['toY']),
            }))
        elif action == 'gesture':
            pts = payload.get('points') or []
            do_gesture(
                pts, payload.get('durationMs'), payload.get('button', 'left'),
                payload.get('holdButton', True) is not False, bool(payload.get('preserveCursor')),
            )
            print(json.dumps({'ok': True, 'points': len(pts)}))
        elif action == 'wait':
            ms = max(10, min(15000, int(payload.get('ms') or 0)))
            time.sleep(ms / 1000.0)
            print(json.dumps({'ok': True, 'waitedMs': ms}))
        elif action == 'sequence':
            steps = payload.get('steps') or []
            completed = 0
            for s in steps:
                run_step(s)
                completed += 1
            shot_out = None
            if payload.get('screenshotAfter'):
                delay_after = max(0, min(5000, int(payload.get('screenshotDelayMs') if payload.get('screenshotDelayMs') is not None else 250)))
                if delay_after > 0:
                    time.sleep(delay_after / 1000.0)
                shot_out = invoke_screenshot(payload['screenshotAfter'])
            print(json.dumps({'ok': True, 'completedSteps': completed, 'screenshot': shot_out}))
        elif action == 'cursor':
            cx, cy = query_cursor()
            info = query_monitors()
            print(json.dumps({
                'ok': True,
                'x': cx, 'y': cy,
                'screenWidth': info['primaryBounds']['width'],
                'screenHeight': info['primaryBounds']['height'],
            }))
        else:
            raise ValueError(f'Unknown action: {action}')
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}))
        sys.exit(1)


if __name__ == '__main__':
    main()
