'use strict';

ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');

ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
ObjC.bindFunction('CGRequestScreenCaptureAccess', ['bool', []]);
ObjC.bindFunction('CGEventKeyboardSetUnicodeString', ['void', ['void*', 'unsigned long', 'void*']]);

function decodeBase64Json(b64) {
  const data = $.NSData.alloc.initWithBase64EncodedStringOptions(String(b64 || ''), 0);
  if (!data || data.isNil()) throw new Error('Invalid base64 payload.');
  const str = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
  if (!str || str.isNil()) throw new Error('Payload was not valid UTF-8.');
  return JSON.parse(ObjC.unwrap(str));
}

function getScreensInfo() {
  const screens = $.NSScreen.screens;
  const count = Number(screens.count);
  if (!count) {
    return {
      monitors: [{ index: 0, primary: true, left: 0, top: 0, width: 1440, height: 900, scale: 1 }],
      primaryBounds: { left: 0, top: 0, width: 1440, height: 900 },
      virtualBounds: { left: 0, top: 0, width: 1440, height: 900 },
    };
  }

  // NSScreen[0] is the primary menu-bar screen; Cocoa origin is bottom-left of NSScreen[0].
  const mainFrame = screens.objectAtIndex(0).frame;
  const mainHeight = Number(mainFrame.size.height);

  const monitors = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < count; i += 1) {
    const scr = screens.objectAtIndex(i);
    const f = scr.frame;
    const vf = scr.visibleFrame;
    const left = Math.round(Number(f.origin.x));
    const width = Math.round(Number(f.size.width));
    const height = Math.round(Number(f.size.height));
    // Convert Cocoa bottom-left Y to CoreGraphics top-left Y.
    const top = Math.round(mainHeight - (Number(f.origin.y) + Number(f.size.height)));
    const scale = Math.round((Number(scr.backingScaleFactor) || 1) * 100) / 100;

    monitors.push({
      index: i,
      primary: i === 0,
      left,
      top,
      width,
      height,
      workWidth: Math.round(Number(vf.size.width)),
      workHeight: Math.round(Number(vf.size.height)),
      scale,
    });

    minX = Math.min(minX, left);
    minY = Math.min(minY, top);
    maxX = Math.max(maxX, left + width);
    maxY = Math.max(maxY, top + height);
  }

  const p = monitors[0];
  return {
    monitors,
    primaryBounds: { left: p.left, top: p.top, width: p.width, height: p.height },
    virtualBounds: { left: minX, top: minY, width: maxX - minX, height: maxY - minY },
  };
}

function getCursorPosition() {
  const ev = $.CGEventCreate(null);
  const pt = $.CGEventGetLocation(ev);
  return { x: Math.round(Number(pt.x)), y: Math.round(Number(pt.y)) };
}

function getActiveWindowInfo() {
  try {
    const ws = $.NSWorkspace.sharedWorkspace;
    const app = ws.frontmostApplication;
    const appName = app && !app.isNil() ? ObjC.unwrap(app.localizedName) : '';
    const pid = app && !app.isNil() ? Number(app.processIdentifier) : 0;

    let title = '';
    if (pid > 0) {
      const winList = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0);
      const len = winList ? Number(winList.count) : 0;
      for (let i = 0; i < len; i += 1) {
        const info = winList.objectAtIndex(i);
        const ownerPid = Number(ObjC.unwrap(info.objectForKey('kCGWindowOwnerPID')) || 0);
        const layer = Number(ObjC.unwrap(info.objectForKey('kCGWindowLayer')) || 0);
        if (ownerPid === pid && layer === 0) {
          const nameObj = info.objectForKey('kCGWindowName');
          const winName = nameObj && !nameObj.isNil() ? String(ObjC.unwrap(nameObj) || '').trim() : '';
          if (winName) {
            title = winName;
            break;
          }
        }
      }
    }
    const combined = title && appName && title !== appName ? `${appName} — ${title}` : (title || appName || '');
    return { app: appName, title: combined };
  } catch (e) {
    return { app: '', title: '' };
  }
}

function ensureAccessibility() {
  if (!$.AXIsProcessTrusted()) {
    throw new Error(
      'macOS Accessibility permission is required for mouse and keyboard control. ' +
      'Open System Settings -> Privacy & Security -> Accessibility and allow your terminal or Gatita Studio.',
    );
  }
}

function runShell(bin, args) {
  const task = $.NSTask.alloc.init;
  task.launchPath = bin;
  task.arguments = args;
  const errPipe = $.NSPipe.pipe;
  task.standardError = errPipe;
  task.launch;
  task.waitUntilExit;
  const status = Number(task.terminationStatus);
  if (status !== 0) {
    const errData = errPipe.fileHandleForReading.readDataToEndOfFile;
    const errStr = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(errData, $.NSUTF8StringEncoding)) || '';
    throw new Error(errStr.trim() || `${bin} exited with status ${status}`);
  }
}

function colLabel(index) {
  let n = index;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

function makeColor(r, g, b, a = 1.0) {
  return $.NSColor.colorWithSRGBRedGreenBlueAlpha(r / 255, g / 255, b / 255, a);
}

function drawLine(x1, y1, x2, y2, width, color, totalH) {
  color.setStroke;
  const path = $.NSBezierPath.bezierPath;
  path.lineWidth = width;
  path.moveToPoint($.NSMakePoint(x1, totalH - y1));
  path.lineToPoint($.NSMakePoint(x2, totalH - y2));
  path.stroke;
}

function strokeCircle(cx, cy, radius, width, color, totalH) {
  color.setStroke;
  const rect = $.NSMakeRect(cx - radius, totalH - cy - radius, radius * 2, radius * 2);
  const path = $.NSBezierPath.bezierPathWithOvalInRect(rect);
  path.lineWidth = width;
  path.stroke;
}

function makeTextAttrs(fontSize, color) {
  const font = $.NSFont.monospacedSystemFontOfSizeWeight(fontSize, $.NSFontWeightBold);
  const dict = $.NSMutableDictionary.dictionary;
  dict.setObjectForKey(font, $.NSFontAttributeName);
  dict.setObjectForKey(color, $.NSForegroundColorAttributeName);
  return dict;
}

function drawPillLabel(text, topLeftX, topLeftY, attrs, bgColor, totalH) {
  const nsStr = $(String(text));
  const sz = nsStr.sizeWithAttributes(attrs);
  const padX = 3;
  const padY = 1;
  const w = Number(sz.width) + padX * 2;
  const h = Number(sz.height) + padY * 2;
  const rect = $.NSMakeRect(topLeftX, totalH - topLeftY - h, w, h);
  bgColor.setFill;
  $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius(rect, 3, 3).fill;
  nsStr.drawAtPointWithAttributes($.NSMakePoint(topLeftX + padX, totalH - topLeftY - h + padY), attrs);
  return { w, h };
}

function measurePillSize(text, attrs) {
  const sz = $(String(text)).sizeWithAttributes(attrs);
  return { w: Number(sz.width) + 6, h: Number(sz.height) + 2 };
}

function invokeScreenshot(shot) {
  const info = getScreensInfo();
  let bounds = info.primaryBounds;

  if (shot.crop) {
    bounds = {
      left: Math.round(Number(shot.crop.left)),
      top: Math.round(Number(shot.crop.top)),
      width: Math.round(Number(shot.crop.width)),
      height: Math.round(Number(shot.crop.height)),
    };
  } else if (shot.monitor != null && Number.isInteger(Number(shot.monitor))) {
    const idx = Number(shot.monitor);
    if (idx >= 0 && idx < info.monitors.length) {
      bounds = info.monitors[idx];
    }
  } else if (shot.fullScreen) {
    bounds = info.virtualBounds;
  }

  if (bounds.width < 16 || bounds.height < 16) {
    throw new Error(`Invalid screenshot bounds: ${bounds.width}x${bounds.height}`);
  }

  const outputPath = String(shot.outputPath);
  const dir = outputPath.replace(/\/[^/]+$/, '');
  $.NSFileManager.defaultManager.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(dir, true, $(), $());

  const rawPath = `${outputPath}.raw.png`;
  try {
    try {
      runShell('/usr/sbin/screencapture', [
        '-x',
        '-t', 'png',
        '-R', `${bounds.left},${bounds.top},${bounds.width},${bounds.height}`,
        rawPath,
      ]);
    } catch (err) {
      if (!$.CGPreflightScreenCaptureAccess()) {
        throw new Error(
          'macOS Screen Recording permission is required. ' +
          'Open System Settings -> Privacy & Security -> Screen Recording and enable your terminal or Gatita Studio.',
        );
      }
      throw err;
    }

    const srcImage = $.NSImage.alloc.initWithContentsOfFile(rawPath);
    if (!srcImage || srcImage.isNil()) {
      if (!$.CGPreflightScreenCaptureAccess()) {
        throw new Error(
          'macOS Screen Recording permission is required. ' +
          'Open System Settings -> Privacy & Security -> Screen Recording and enable your terminal or Gatita Studio.',
        );
      }
      throw new Error('Failed to load captured macOS screenshot.');
    }

    const reps = srcImage.representations;
    const firstRep = reps && Number(reps.count) > 0 ? reps.objectAtIndex(0) : null;
    const rawW = firstRep ? Number(firstRep.pixelsWide) : Math.round(Number(srcImage.size.width));
    const rawH = firstRep ? Number(firstRep.pixelsHigh) : Math.round(Number(srcImage.size.height));
    const maxWidth = (shot.maxWidth != null && Number(shot.maxWidth) >= 640 && Number(shot.maxWidth) <= 2560)
      ? Math.round(Number(shot.maxWidth))
      : 1920;

    let targetW = rawW;
    let targetH = rawH;
    if (targetW > maxWidth) {
      const ratio = maxWidth / targetW;
      targetW = maxWidth;
      targetH = Math.max(32, Math.round(targetH * ratio));
    } else if (shot.crop && targetW < 960) {
      const upScale = Math.min(2.5, 1280 / targetW);
      if (upScale > 1.05) {
        targetW = Math.round(targetW * upScale);
        targetH = Math.round(targetH * upScale);
      }
    }

    const destRep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null,
      targetW,
      targetH,
      8,
      4,
      true,
      false,
      $.NSCalibratedRGBColorSpace,
      0,
      32,
    );
    destRep.size = $.NSMakeSize(targetW, targetH);

    const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(destRep);
    $.NSGraphicsContext.saveGraphicsState;
    $.NSGraphicsContext.setCurrentContext(ctx);
    ctx.imageInterpolation = $.NSImageInterpolationHigh;

    srcImage.drawInRectFromRectOperationFraction(
      $.NSMakeRect(0, 0, targetW, targetH),
      $.NSZeroRect,
      $.NSCompositingOperationCopy,
      1.0,
    );

    const cols = (shot.cols != null && Number(shot.cols) >= 4 && Number(shot.cols) <= 26) ? Math.round(Number(shot.cols)) : 16;
    const rows = (shot.rows != null && Number(shot.rows) >= 4 && Number(shot.rows) <= 20) ? Math.round(Number(shot.rows)) : 10;
    const drawGrid = shot.grid !== false;
    const showCursor = shot.showCursor !== false;
    const cursorPos = getCursorPosition();

    if (drawGrid) {
      const minorColor = makeColor(255, 130, 30, 0.10);
      const majorColor = makeColor(255, 115, 20, 0.24);
      const crossColor = makeColor(255, 165, 90, 0.48);
      const pillBg = makeColor(12, 14, 18, 0.68);
      const rulerAttrs = makeTextAttrs(10, makeColor(245, 245, 245, 0.94));
      const edgeAttrs = makeTextAttrs(9, makeColor(255, 165, 90, 0.88));

      for (let t = 50; t < 1000; t += 50) {
        const px = (t / 1000) * targetW;
        const py = (t / 1000) * targetH;
        const col = t % 100 === 0 ? majorColor : minorColor;
        drawLine(px, 0, px, targetH, 1, col, targetH);
        drawLine(0, py, targetW, py, 1, col, targetH);
      }

      for (let tx = 100; tx <= 900; tx += 100) {
        for (let ty = 100; ty <= 900; ty += 100) {
          const cx = (tx / 1000) * targetW;
          const cy = (ty / 1000) * targetH;
          drawLine(cx - 4, cy, cx + 4, cy, 1, crossColor, targetH);
          drawLine(cx, cy - 4, cx, cy + 4, 1, crossColor, targetH);
        }
      }

      for (let t = 100; t <= 900; t += 100) {
        const label = String(t);
        const sz = measurePillSize(label, rulerAttrs);
        const tx = (t / 1000) * targetW;
        const ty = (t / 1000) * targetH;
        const rx = Math.max(2, Math.min(targetW - sz.w - 2, tx - sz.w / 2));
        const ry = Math.max(2, Math.min(targetH - sz.h - 2, ty - sz.h / 2));
        drawPillLabel(label, rx, 2, rulerAttrs, pillBg, targetH);
        drawPillLabel(label, rx, targetH - sz.h - 2, rulerAttrs, pillBg, targetH);
        drawPillLabel(label, 2, ry, rulerAttrs, pillBg, targetH);
        drawPillLabel(label, targetW - sz.w - 2, ry, rulerAttrs, pillBg, targetH);
      }

      const cellW = targetW / cols;
      const cellH = targetH / rows;
      for (let c = 0; c < cols; c += 1) {
        const lbl = colLabel(c);
        const sz = measurePillSize(lbl, edgeAttrs);
        if (cellW >= sz.w + 4) {
          drawPillLabel(lbl, (c + 0.5) * cellW - sz.w / 2, 20, edgeAttrs, pillBg, targetH);
        }
      }
      for (let r = 0; r < rows; r += 1) {
        const lbl = String(r + 1);
        const sz = measurePillSize(lbl, edgeAttrs);
        if (cellH >= sz.h + 4) {
          drawPillLabel(lbl, 34, (r + 0.5) * cellH - sz.h / 2, edgeAttrs, pillBg, targetH);
        }
      }
    }

    if (shot.lastClick && shot.lastClick.x != null && shot.lastClick.y != null) {
      const lcx = Number(shot.lastClick.x);
      const lcy = Number(shot.lastClick.y);
      if (lcx >= bounds.left && lcx < bounds.left + bounds.width && lcy >= bounds.top && lcy < bounds.top + bounds.height) {
        const cx = ((lcx - bounds.left) / bounds.width) * targetW;
        const cy = ((lcy - bounds.top) / bounds.height) * targetH;
        const black = makeColor(0, 0, 0, 0.85);
        const cyan = makeColor(0, 229, 255, 0.96);
        strokeCircle(cx, cy, 12, 4, black, targetH);
        strokeCircle(cx, cy, 12, 2, cyan, targetH);
        drawLine(cx - 16, cy, cx + 16, cy, 2, cyan, targetH);
        drawLine(cx, cy - 16, cx, cy + 16, 2, cyan, targetH);
      }
    }

    if (showCursor && cursorPos.x >= bounds.left && cursorPos.x < bounds.left + bounds.width && cursorPos.y >= bounds.top && cursorPos.y < bounds.top + bounds.height) {
      const sx = ((cursorPos.x - bounds.left) / bounds.width) * targetW;
      const sy = ((cursorPos.y - bounds.top) / bounds.height) * targetH;
      strokeCircle(sx, sy, 9, 4, makeColor(0, 0, 0, 0.85), targetH);
      strokeCircle(sx, sy, 9, 2, makeColor(255, 102, 0, 0.96), targetH);
    }

    ctx.flushGraphics;
    $.NSGraphicsContext.restoreGraphicsState;

    const pngData = destRep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary);
    let finalPath = outputPath;
    let mediaType = 'image/png';
    if (Number(pngData.length) <= 1572864) {
      pngData.writeToFileAtomically(finalPath, true);
    } else {
      const jpgProps = $.NSMutableDictionary.dictionary;
      jpgProps.setObjectForKey($(0.9), $.NSImageCompressionFactor);
      const jpgData = destRep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, jpgProps);
      if (jpgData && !jpgData.isNil()) {
        finalPath = outputPath.replace(/\.png$/i, '.jpg');
        mediaType = 'image/jpeg';
        jpgData.writeToFileAtomically(finalPath, true);
      } else {
        pngData.writeToFileAtomically(finalPath, true);
      }
    }

    const centerX = bounds.left + bounds.width / 2;
    const centerY = bounds.top + bounds.height / 2;
    const matchedMon = info.monitors.find((m) => centerX >= m.left && centerX < m.left + m.width && centerY >= m.top && centerY < m.top + m.height)
      || info.monitors[0];

    return {
      ok: true,
      platform: 'darwin',
      primaryModifier: 'CMD',
      path: finalPath,
      mediaType,
      width: targetW,
      height: targetH,
      boundsLeft: bounds.left,
      boundsTop: bounds.top,
      screenWidth: bounds.width,
      screenHeight: bounds.height,
      scale: matchedMon ? matchedMon.scale : 1,
      cols,
      rows,
      cursorX: cursorPos.x,
      cursorY: cursorPos.y,
      activeWindow: getActiveWindowInfo(),
      monitors: info.monitors,
    };
  } finally {
    $.NSFileManager.defaultManager.removeItemAtPathError(rawPath, $());
  }
}

function sleepMs(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  if (s > 0) $.NSThread.sleepForTimeInterval(s);
}

function mouseEventType(button, phase) {
  const b = String(button || 'left').toLowerCase();
  if (b === 'right') {
    if (phase === 'down') return $.kCGEventRightMouseDown;
    if (phase === 'up') return $.kCGEventRightMouseUp;
    return $.kCGEventRightMouseDragged;
  }
  if (b === 'middle') {
    if (phase === 'down') return $.kCGEventOtherMouseDown;
    if (phase === 'up') return $.kCGEventOtherMouseUp;
    return $.kCGEventOtherMouseDragged;
  }
  if (phase === 'down') return $.kCGEventLeftMouseDown;
  if (phase === 'up') return $.kCGEventLeftMouseUp;
  return $.kCGEventLeftMouseDragged;
}

function cgButtonCode(button) {
  const b = String(button || 'left').toLowerCase();
  if (b === 'right') return $.kCGMouseButtonRight;
  if (b === 'middle') return $.kCGMouseButtonCenter;
  return $.kCGMouseButtonLeft;
}

function moveMouse(x, y) {
  ensureAccessibility();
  const ev = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(x, y), $.kCGMouseButtonLeft);
  $.CGEventPost($.kCGHIDEventTap, ev);
}

function mouseButton(button, down, clickState = 1, x = null, y = null) {
  ensureAccessibility();
  const pos = (x != null && y != null) ? { x, y } : getCursorPosition();
  const ev = $.CGEventCreateMouseEvent(null, mouseEventType(button, down ? 'down' : 'up'), $.CGPointMake(pos.x, pos.y), cgButtonCode(button));
  $.CGEventSetIntegerValueField(ev, $.kCGMouseEventClickState, clickState);
  $.CGEventPost($.kCGHIDEventTap, ev);
}

function clickMouse(button, count, x = null, y = null) {
  ensureAccessibility();
  const times = Math.max(1, Math.min(3, Math.trunc(Number(count) || 1)));
  if (x != null && y != null) {
    moveMouse(x, y);
    sleepMs(45);
  }
  const pos = (x != null && y != null) ? { x, y } : getCursorPosition();
  for (let i = 1; i <= times; i += 1) {
    mouseButton(button, true, i, pos.x, pos.y);
    sleepMs(28);
    mouseButton(button, false, i, pos.x, pos.y);
    if (i < times) sleepMs(45);
  }
}

function dragMouse(fromX, fromY, toX, toY, durationMs) {
  ensureAccessibility();
  moveMouse(fromX, fromY);
  sleepMs(50);
  const downEv = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, $.CGPointMake(fromX, fromY), $.kCGMouseButtonLeft);
  $.CGEventPost($.kCGHIDEventTap, downEv);
  sleepMs(50);

  const dur = Math.max(80, Math.min(3000, Number(durationMs) || 320));
  const steps = Math.max(10, Math.min(60, Math.trunc(dur / 15)));
  const stepSleep = Math.max(5, Math.trunc(dur / steps));
  for (let i = 1; i <= steps; i += 1) {
    const x = Math.round(fromX + ((toX - fromX) * i) / steps);
    const y = Math.round(fromY + ((toY - fromY) * i) / steps);
    const dragEv = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, $.CGPointMake(x, y), $.kCGMouseButtonLeft);
    $.CGEventPost($.kCGHIDEventTap, dragEv);
    sleepMs(stepSleep);
  }
  sleepMs(50);
  const upEv = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, $.CGPointMake(toX, toY), $.kCGMouseButtonLeft);
  $.CGEventPost($.kCGHIDEventTap, upEv);
}

function scrollWheel(clicks, horizontal) {
  ensureAccessibility();
  const c = Math.trunc(Number(clicks) || 0);
  if (!c) return;
  let ev;
  if (horizontal) {
    ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, 0);
    $.CGEventSetIntegerValueField(ev, $.kCGScrollWheelEventDeltaAxis2, c);
  } else {
    ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, c);
  }
  $.CGEventPost($.kCGHIDEventTap, ev);
}

const MAC_KEYCODES = {
  A: 0, S: 1, D: 2, F: 3, H: 4, G: 5, Z: 6, X: 7, C: 8, V: 9,
  B: 11, Q: 12, W: 13, E: 14, R: 15, Y: 16, T: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23,
  '=': 24, EQUALS: 24, PLUS: 24,
  '9': 25, '7': 26, '-': 27, MINUS: 27, SUBTRACT: 27,
  '8': 28, '0': 29,
  ']': 30, RBRACKET: 30, O: 31, U: 32, '[': 33, LBRACKET: 33,
  I: 34, P: 35, ENTER: 36, RETURN: 36,
  L: 37, J: 38, "'": 39, QUOTE: 39, APOSTROPHE: 39,
  K: 40, ';': 41, SEMICOLON: 41, '\\': 42, BACKSLASH: 42,
  ',': 43, COMMA: 43, '/': 44, SLASH: 44,
  N: 45, M: 46, '.': 47, PERIOD: 47,
  TAB: 48, SPACE: 49, SPACEBAR: 49,
  '`': 50, GRAVE: 50, BACKTICK: 50, TILDE: 50,
  BACKSPACE: 51, BS: 51, BACK: 51,
  ESC: 53, ESCAPE: 53,
  CMD: 55, COMMAND: 55, SUPER: 55, WIN: 55, LWIN: 55, META: 55,
  SHIFT: 56, LSHIFT: 56, CAPSLOCK: 57, CAPS: 57,
  ALT: 58, LALT: 58, OPTION: 58,
  CTRL: 59, CONTROL: 59, LCTRL: 59,
  RSHIFT: 60, RALT: 61, RCTRL: 62,
  F17: 64, F18: 79, F19: 80, F20: 90,
  F5: 96, F6: 97, F7: 98, F3: 99, F8: 100, F9: 101, F11: 103,
  F13: 105, F16: 106, F14: 107, F10: 109, F12: 111, F15: 113,
  INS: 114, INSERT: 114, HOME: 115, PGUP: 116, PAGEUP: 116,
  DEL: 117, DELETE: 117, F4: 118, END: 119, F2: 120,
  PGDN: 121, PAGEDOWN: 121, F1: 122,
  LEFT: 123, RIGHT: 124, DOWN: 125, UP: 126,
};

function modifierMaskFor(token) {
  const k = token.toUpperCase();
  if (k === 'CMD' || k === 'COMMAND' || k === 'SUPER' || k === 'WIN' || k === 'LWIN' || k === 'META') {
    return $.kCGEventFlagMaskCommand;
  }
  if (k === 'CTRL' || k === 'CONTROL' || k === 'LCTRL' || k === 'RCTRL') {
    return $.kCGEventFlagMaskControl;
  }
  if (k === 'SHIFT' || k === 'LSHIFT' || k === 'RSHIFT') {
    return $.kCGEventFlagMaskShift;
  }
  if (k === 'ALT' || k === 'LALT' || k === 'RALT' || k === 'OPTION') {
    return $.kCGEventFlagMaskAlternate;
  }
  return 0;
}

function keyCombo(combo, holdMs) {
  ensureAccessibility();
  const parts = String(combo || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Empty key combo.');

  const codes = parts.map((p) => {
    const code = MAC_KEYCODES[p.toUpperCase()];
    if (code === undefined) throw new Error(`Unknown key: ${p}`);
    return { token: p.toUpperCase(), code, mask: modifierMaskFor(p) };
  });

  const hold = Math.max(20, Math.min(3000, Number(holdMs) || 35));
  let flags = 0;

  for (let i = 0; i < codes.length - 1; i += 1) {
    flags |= codes[i].mask;
    const ev = $.CGEventCreateKeyboardEvent(null, codes[i].code, true);
    $.CGEventSetFlags(ev, flags);
    $.CGEventPost($.kCGHIDEventTap, ev);
    sleepMs(15);
  }

  const main = codes[codes.length - 1];
  const downEv = $.CGEventCreateKeyboardEvent(null, main.code, true);
  $.CGEventSetFlags(downEv, flags);
  $.CGEventPost($.kCGHIDEventTap, downEv);
  sleepMs(hold);

  const upEv = $.CGEventCreateKeyboardEvent(null, main.code, false);
  $.CGEventSetFlags(upEv, flags);
  $.CGEventPost($.kCGHIDEventTap, upEv);

  for (let i = codes.length - 2; i >= 0; i -= 1) {
    flags &= ~codes[i].mask;
    sleepMs(15);
    const modUp = $.CGEventCreateKeyboardEvent(null, codes[i].code, false);
    $.CGEventSetFlags(modUp, flags);
    $.CGEventPost($.kCGHIDEventTap, modUp);
  }
}

function typeText(text, charDelayMs) {
  ensureAccessibility();
  const s = String(text || '');
  const delay = Math.max(0, Math.min(50, Number(charDelayMs ?? 6)));
  for (const ch of s) {
    if (ch === '\r') continue;
    if (ch === '\n' || ch === '\t') {
      const code = ch === '\n' ? 36 : 48;
      const d = $.CGEventCreateKeyboardEvent(null, code, true);
      const u = $.CGEventCreateKeyboardEvent(null, code, false);
      $.CGEventSetFlags(d, 0);
      $.CGEventSetFlags(u, 0);
      $.CGEventPost($.kCGHIDEventTap, d);
      sleepMs(8);
      $.CGEventPost($.kCGHIDEventTap, u);
    } else {
      const data = $(ch).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding);
      if (!data || data.isNil()) continue;
      const u16Len = Math.floor(Number(data.length) / 2);
      if (u16Len <= 0) continue;
      const downEv = $.CGEventCreateKeyboardEvent(null, 0, true);
      const upEv = $.CGEventCreateKeyboardEvent(null, 0, false);
      $.CGEventSetFlags(downEv, 0);
      $.CGEventSetFlags(upEv, 0);
      $.CGEventKeyboardSetUnicodeString(downEv, u16Len, data.bytes);
      $.CGEventKeyboardSetUnicodeString(upEv, u16Len, data.bytes);
      $.CGEventPost($.kCGHIDEventTap, downEv);
      sleepMs(4);
      $.CGEventPost($.kCGHIDEventTap, upEv);
    }
    if (delay > 0) sleepMs(delay);
  }
}

function runSingleStep(step) {
  if (step.delayMs != null && Number(step.delayMs) > 0) {
    sleepMs(Math.min(15000, Number(step.delayMs)));
  }
  const act = String(step.action || '');
  switch (act) {
    case 'move':
      moveMouse(Number(step.x), Number(step.y));
      break;
    case 'click': {
      const btn = step.button ? String(step.button) : 'left';
      const cnt = step.count != null ? Number(step.count) : (step.doubleClick ? 2 : 1);
      clickMouse(btn, cnt, step.x != null ? Number(step.x) : null, step.y != null ? Number(step.y) : null);
      break;
    }
    case 'mouse_down':
      if (step.x != null && step.y != null) {
        moveMouse(Number(step.x), Number(step.y));
        sleepMs(40);
      }
      mouseButton(step.button || 'left', true);
      break;
    case 'mouse_up':
      if (step.x != null && step.y != null) {
        moveMouse(Number(step.x), Number(step.y));
        sleepMs(40);
      }
      mouseButton(step.button || 'left', false);
      break;
    case 'drag':
      dragMouse(Number(step.fromX), Number(step.fromY), Number(step.toX), Number(step.toY), step.durationMs);
      break;
    case 'scroll':
      if (step.x != null && step.y != null) {
        moveMouse(Number(step.x), Number(step.y));
        sleepMs(40);
      }
      scrollWheel(step.clicks, Boolean(step.horizontal));
      break;
    case 'type':
      typeText(step.text, step.charDelayMs);
      break;
    case 'key':
      keyCombo(step.keys, step.holdMs);
      break;
    case 'wait':
      sleepMs(Math.max(10, Math.min(15000, Number(step.ms))));
      break;
    default:
      throw new Error(`Unknown sequence step action: ${act}`);
  }
  if (step.afterMs != null && Number(step.afterMs) > 0) {
    sleepMs(Math.min(15000, Number(step.afterMs)));
  }
}

function run(argv) {
  try {
    if (!argv || !argv.length) throw new Error('Missing payload.');
    const json = decodeBase64Json(argv[0]);
    const action = String(json.action || '');

    switch (action) {
      case 'info': {
        const screens = getScreensInfo();
        const cursor = getCursorPosition();
        return JSON.stringify({
          ok: true,
          platform: 'darwin',
          primaryModifier: 'CMD',
          primaryBounds: screens.primaryBounds,
          virtualBounds: screens.virtualBounds,
          monitors: screens.monitors,
          cursorX: cursor.x,
          cursorY: cursor.y,
          scale: screens.monitors[0] ? screens.monitors[0].scale : 1,
          activeWindow: getActiveWindowInfo(),
          permissions: {
            screenRecording: Boolean($.CGPreflightScreenCaptureAccess()),
            accessibility: Boolean($.AXIsProcessTrusted()),
          },
        });
      }
      case 'screenshot':
        return JSON.stringify(invokeScreenshot(json));
      case 'move':
        moveMouse(Math.round(Number(json.x)), Math.round(Number(json.y)));
        return JSON.stringify({ ok: true, x: Math.round(Number(json.x)), y: Math.round(Number(json.y)) });
      case 'click': {
        const button = json.button ? String(json.button) : 'left';
        const count = json.count != null ? Math.trunc(Number(json.count)) : (json.doubleClick ? 2 : 1);
        const hasXY = json.x != null && json.y != null;
        clickMouse(button, count, hasXY ? Math.round(Number(json.x)) : null, hasXY ? Math.round(Number(json.y)) : null);
        const pos = getCursorPosition();
        return JSON.stringify({ ok: true, button, count, x: pos.x, y: pos.y });
      }
      case 'scroll': {
        if (json.x != null && json.y != null) {
          moveMouse(Math.round(Number(json.x)), Math.round(Number(json.y)));
          sleepMs(40);
        }
        scrollWheel(json.clicks, Boolean(json.horizontal));
        return JSON.stringify({ ok: true, clicks: Math.trunc(Number(json.clicks)), horizontal: Boolean(json.horizontal) });
      }
      case 'type':
        typeText(json.text, json.charDelayMs);
        return JSON.stringify({ ok: true, characters: String(json.text || '').length });
      case 'key':
        keyCombo(json.keys, json.holdMs);
        return JSON.stringify({ ok: true, keys: String(json.keys || '') });
      case 'drag':
        dragMouse(
          Math.round(Number(json.fromX)),
          Math.round(Number(json.fromY)),
          Math.round(Number(json.toX)),
          Math.round(Number(json.toY)),
          json.durationMs,
        );
        return JSON.stringify({
          ok: true,
          fromX: Math.round(Number(json.fromX)),
          fromY: Math.round(Number(json.fromY)),
          toX: Math.round(Number(json.toX)),
          toY: Math.round(Number(json.toY)),
        });
      case 'wait': {
        const ms = Math.max(10, Math.min(15000, Math.round(Number(json.ms) || 0)));
        sleepMs(ms);
        return JSON.stringify({ ok: true, waitedMs: ms });
      }
      case 'sequence': {
        const steps = Array.isArray(json.steps) ? json.steps : [];
        let completed = 0;
        for (const s of steps) {
          runSingleStep(s);
          completed += 1;
        }
        let shotOut = null;
        if (json.screenshotAfter) {
          const delayAfter = json.screenshotDelayMs != null ? Math.max(0, Math.min(5000, Math.round(Number(json.screenshotDelayMs)))) : 250;
          if (delayAfter > 0) sleepMs(delayAfter);
          shotOut = invokeScreenshot(json.screenshotAfter);
        }
        return JSON.stringify({ ok: true, completedSteps: completed, screenshot: shotOut });
      }
      case 'cursor': {
        const pos = getCursorPosition();
        const screens = getScreensInfo();
        return JSON.stringify({
          ok: true,
          x: pos.x,
          y: pos.y,
          screenWidth: screens.primaryBounds.width,
          screenHeight: screens.primaryBounds.height,
        });
      }
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  } catch (err) {
    return JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}
