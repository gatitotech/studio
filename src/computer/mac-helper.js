'use strict';

ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');

ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
ObjC.bindFunction('CGRequestScreenCaptureAccess', ['bool', []]);
ObjC.bindFunction('CGEventKeyboardSetUnicodeString', ['void', ['void*', 'unsigned long', 'void*']]);
ObjC.bindFunction('CGEventPostToPid', ['void', ['int', 'void*']]);
ObjC.bindFunction('AXIsProcessTrustedWithOptions', ['bool', ['void*']]);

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
        const alpha = Number(ObjC.unwrap(info.objectForKey('kCGWindowAlpha')) ?? 1);
    if (alpha < 0.05) continue;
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

function findAppWindow(appName) {
  const query = String(appName || '').trim();
  if (!query) return null;
  const queryLower = query.toLowerCase();
  const running = findRunningApp(query);
  const targetPid = running ? running.pid : 0;

  const winList = ObjC.castRefToObject(
    $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements, 0),
  );
  const len = winList && !winList.isNil() ? Number(winList.count) : 0;
  let best = null;
  let bestScore = -1;

  for (let i = 0; i < len; i += 1) {
    const info = winList.objectAtIndex(i);
    const layer = Number(ObjC.unwrap(info.objectForKey('kCGWindowLayer')) || 0);
    if (layer !== 0) continue;
    const alpha = Number(ObjC.unwrap(info.objectForKey('kCGWindowAlpha')) ?? 1);
    if (alpha < 0.05) continue;
    const ownerPid = Number(ObjC.unwrap(info.objectForKey('kCGWindowOwnerPID')) || 0);
    const ownerName = String(ObjC.unwrap(info.objectForKey('kCGWindowOwnerName')) || '');
    const titleObj = info.objectForKey('kCGWindowName');
    const title = titleObj && !titleObj.isNil() ? String(ObjC.unwrap(titleObj) || '').trim() : '';
    const ownerLower = ownerName.toLowerCase();
    const titleLower = title.toLowerCase();

    const pidMatch = targetPid > 0 && ownerPid === targetPid;
    const nameMatch = ownerLower === queryLower || ownerLower.includes(queryLower) || (titleLower && titleLower.includes(queryLower));
    if (!pidMatch && !nameMatch) continue;

    const b = info.objectForKey('kCGWindowBounds');
    if (!b || b.isNil()) continue;
    const left = Math.round(Number(ObjC.unwrap(b.objectForKey('X')) || 0));
    const top = Math.round(Number(ObjC.unwrap(b.objectForKey('Y')) || 0));
    const width = Math.round(Number(ObjC.unwrap(b.objectForKey('Width')) || 0));
    const height = Math.round(Number(ObjC.unwrap(b.objectForKey('Height')) || 0));
    if (width < 40 || height < 40) continue;

    const windowId = Number(ObjC.unwrap(info.objectForKey('kCGWindowNumber')) || 0);
    if (!windowId) continue;
    const onScreen = Boolean(ObjC.unwrap(info.objectForKey('kCGWindowIsOnscreen')));
    const area = width * height;
    const score = (pidMatch ? 1_000_000_000 : 0) + (onScreen ? 100_000_000 : 0) + (title ? 10_000_000 : 0) + Math.min(9_999_999, area);
    if (score > bestScore) {
      bestScore = score;
      best = {
        app: running ? running.name : ownerName,
        pid: ownerPid,
        windowId,
        title,
        onScreen,
        bounds: { left, top, width, height },
      };
    }
  }
  return best;
}

function invokeScreenshot(shot) {
  const info = getScreensInfo();
  let bounds = info.primaryBounds;
  let targetAppWindow = null;

  if (shot.app) {
    targetAppWindow = findAppWindow(shot.app);
    if (!targetAppWindow) {
      throw new Error(`No open window found for application: ${shot.app}`);
    }
    bounds = targetAppWindow.bounds;
  } else if (shot.crop) {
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
    let srcImage = null;
    if (targetAppWindow) {
      // CGWindowListCreateImage captures specific app windows even when covered by other windows
      // OR located on a different macOS Space / Fullscreen Space — without stealing focus!
      try {
        const cgImg = $.CGWindowListCreateImage(
          $.CGRectNull,
          $.kCGWindowListOptionIncludingWindow,
          targetAppWindow.windowId,
          $.kCGWindowImageBoundsIgnoreFraming,
        );
        if (cgImg && Number($.CGImageGetWidth(cgImg)) > 0 && Number($.CGImageGetHeight(cgImg)) > 0) {
          const rep = $.NSBitmapImageRep.alloc.initWithCGImage(cgImg);
          if (rep && !rep.isNil()) {
            srcImage = $.NSImage.alloc.initWithSize($.NSMakeSize(Number(rep.pixelsWide), Number(rep.pixelsHigh)));
            srcImage.addRepresentation(rep);
          }
        }
      } catch {
        srcImage = null;
      }
      if (!srcImage || srcImage.isNil()) {
        try {
          runShell('/usr/sbin/screencapture', [
            '-x',
            '-o',
            '-t', 'png',
            '-l', String(targetAppWindow.windowId),
            rawPath,
          ]);
          srcImage = $.NSImage.alloc.initWithContentsOfFile(rawPath);
        } catch (err) {
          if (!$.CGPreflightScreenCaptureAccess()) {
            throw new Error(
              'macOS Screen Recording permission is required. ' +
              'Open System Settings -> Privacy & Security -> Screen Recording and enable your terminal or Gatita Studio.',
            );
          }
          throw err;
        }
      }
    } else {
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
      srcImage = $.NSImage.alloc.initWithContentsOfFile(rawPath);
    }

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

    const displayCursor = (shot.virtualCursor && shot.virtualCursor.x != null && shot.virtualCursor.y != null)
      ? { x: Number(shot.virtualCursor.x), y: Number(shot.virtualCursor.y) }
      : cursorPos;

    if (showCursor && displayCursor.x >= bounds.left && displayCursor.x < bounds.left + bounds.width && displayCursor.y >= bounds.top && displayCursor.y < bounds.top + bounds.height) {
      const sx = ((displayCursor.x - bounds.left) / bounds.width) * targetW;
      const sy = ((displayCursor.y - bounds.top) / bounds.height) * targetH;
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
      ...(targetAppWindow ? {
        targetApp: {
          app: targetAppWindow.app,
          pid: targetAppWindow.pid,
          windowId: targetAppWindow.windowId,
          title: targetAppWindow.title,
          onScreen: targetAppWindow.onScreen,
        },
      } : {}),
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

function restoreCursor(saved) {
  if (!saved || saved.x == null || saved.y == null) return;
  try {
    $.CGWarpMouseCursorPosition($.CGPointMake(saved.x, saved.y));
    $.CGAssociateMouseAndMouseCursorPosition(true);
  } catch {
    // Ignore cursor restore errors.
  }
}

function withPreservedCursor(preserve, fn) {
  const saved = preserve ? getCursorPosition() : null;
  try {
    return fn();
  } finally {
    if (saved) {
      sleepMs(12);
      restoreCursor(saved);
    }
  }
}

function listApps() {
  const ws = $.NSWorkspace.sharedWorkspace;
  const apps = ws.runningApplications;
  const count = apps ? Number(apps.count) : 0;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const a = apps.objectAtIndex(i);
    if (Number(a.activationPolicy) !== 0) continue;
    const name = ObjC.unwrap(a.localizedName) || '';
    if (!name) continue;
    out.push({
      name,
      pid: Number(a.processIdentifier),
      active: Boolean(a.isActive),
    });
  }
  return out;
}

function findRunningApp(appName) {
  const query = String(appName || '').trim().toLowerCase();
  if (!query) return null;
  const ws = $.NSWorkspace.sharedWorkspace;
  const apps = ws.runningApplications;
  const count = apps ? Number(apps.count) : 0;
  let partial = null;
  for (let i = 0; i < count; i += 1) {
    const a = apps.objectAtIndex(i);
    if (Number(a.activationPolicy) !== 0) continue;
    const name = String(ObjC.unwrap(a.localizedName) || '');
    const lower = name.toLowerCase();
    if (lower === query) return { appObj: a, name, pid: Number(a.processIdentifier) };
    if (!partial && (lower.includes(query) || query.includes(lower))) {
      partial = { appObj: a, name, pid: Number(a.processIdentifier) };
    }
  }
  return partial;
}

function focusApp(appName, launch = false) {
  const target = String(appName || '').trim();
  if (!target) throw new Error('focus_app requires an app name.');
  let found = findRunningApp(target);
  if (!found && launch) {
    runShell('/usr/bin/open', ['-a', target]);
    sleepMs(450);
    found = findRunningApp(target);
  }
  if (!found) {
    if (!launch) {
      // Fallback: try opening by application name cleanly
      try {
        runShell('/usr/bin/open', ['-a', target]);
        sleepMs(350);
        found = findRunningApp(target);
      } catch {
        // Fall through to error below.
      }
    }
    if (!found) throw new Error(`Application not found: ${target}`);
  }
  found.appObj.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
  sleepMs(80);
  return { ok: true, app: found.name, pid: found.pid };
}

function openApp(appName, url) {
  const name = String(appName || '').trim();
  const targetUrl = String(url || '').trim();
  if (!name && !targetUrl) throw new Error('open_app requires app or url.');
  if (name && targetUrl) {
    runShell('/usr/bin/open', ['-a', name, targetUrl]);
  } else if (name) {
    runShell('/usr/bin/open', ['-a', name]);
  } else {
    runShell('/usr/bin/open', [targetUrl]);
  }
  sleepMs(350);
  const found = name ? findRunningApp(name) : null;
  return { ok: true, app: found ? found.name : (name || targetUrl), ...(found ? { pid: found.pid } : {}) };
}

function resolveBackgroundTarget(appName, background) {
  if (!background || !appName) return null;
  const win = findAppWindow(appName);
  if (win && win.pid > 0) return win;
  const app = findRunningApp(appName);
  if (app && app.pid > 0) return { app: app.name, pid: app.pid, windowId: 0, title: '' };
  throw new Error(`Background target application not found: ${appName}`);
}

function postCgEvent(ev, bgTarget = null) {
  if (bgTarget && bgTarget.pid > 0) {
    if (bgTarget.windowId > 0) {
      // kCGMouseEventWindowUnderMousePointer (91) & ...ThatCanHandleThisEvent (92)
      $.CGEventSetIntegerValueField(ev, 91, bgTarget.windowId);
      $.CGEventSetIntegerValueField(ev, 92, bgTarget.windowId);
    }
    $.CGEventPostToPid(bgTarget.pid, ev);
  } else {
    $.CGEventPost($.kCGHIDEventTap, ev);
  }
}

function checkPermissions() {
  const screenRecording = Boolean($.CGPreflightScreenCaptureAccess());
  const accessibility = Boolean($.AXIsProcessTrusted());
  return {
    ok: true,
    platform: 'darwin',
    ready: screenRecording && accessibility,
    permissions: {
      screenRecording,
      accessibility,
    },
  };
}

function requestPermissions(permission = 'all') {
  const target = String(permission || 'all').toLowerCase();
  if (target === 'screenrecording' || target === 'screen_recording' || target === 'all') {
    try {
      $.CGRequestScreenCaptureAccess();
    } catch {
      // Ignore prompt errors.
    }
    if (target !== 'all') {
      try {
        runShell('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']);
      } catch {
        // Ignore open errors.
      }
    }
  }
  if (target === 'accessibility' || target === 'all') {
    try {
      const opts = $.NSMutableDictionary.dictionary;
      opts.setObjectForKey($(true), $('AXTrustedCheckOptionPrompt'));
      $.AXIsProcessTrustedWithOptions(opts);
    } catch {
      // Ignore prompt errors.
    }
    if (target !== 'all') {
      try {
        runShell('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']);
      } catch {
        // Ignore open errors.
      }
    }
  }
  if (target === 'all') {
    const st = checkPermissions();
    const pane = !st.permissions.screenRecording
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
      : (!st.permissions.accessibility
        ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
        : '');
    if (pane) {
      try {
        runShell('/usr/bin/open', [pane]);
      } catch {
        // Ignore open errors.
      }
    }
  }
  return checkPermissions();
}

function moveMouse(x, y, bgTarget = null) {
  ensureAccessibility();
  const ev = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(x, y), $.kCGMouseButtonLeft);
  postCgEvent(ev, bgTarget);
}

function mouseButton(button, down, clickState = 1, x = null, y = null, bgTarget = null) {
  ensureAccessibility();
  const pos = (x != null && y != null) ? { x, y } : getCursorPosition();
  const ev = $.CGEventCreateMouseEvent(null, mouseEventType(button, down ? 'down' : 'up'), $.CGPointMake(pos.x, pos.y), cgButtonCode(button));
  $.CGEventSetIntegerValueField(ev, $.kCGMouseEventClickState, clickState);
  postCgEvent(ev, bgTarget);
}

function clickMouse(button, count, x = null, y = null, preserveCursor = false, bgTarget = null) {
  ensureAccessibility();
  const times = Math.max(1, Math.min(3, Math.trunc(Number(count) || 1)));
  return withPreservedCursor(preserveCursor && !bgTarget, () => {
    if (x != null && y != null) {
      moveMouse(x, y, bgTarget);
      sleepMs(35);
    }
    const pos = (x != null && y != null) ? { x, y } : getCursorPosition();
    for (let i = 1; i <= times; i += 1) {
      mouseButton(button, true, i, pos.x, pos.y, bgTarget);
      sleepMs(28);
      mouseButton(button, false, i, pos.x, pos.y, bgTarget);
      if (i < times) sleepMs(45);
    }
    return pos;
  });
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function dragMouse(fromX, fromY, toX, toY, durationMs, button = 'left', preserveCursor = false, bgTarget = null) {
  ensureAccessibility();
  return withPreservedCursor(preserveCursor && !bgTarget, () => {
    const downType = mouseEventType(button, 'down');
    const dragType = mouseEventType(button, 'drag');
    const upType = mouseEventType(button, 'up');
    const btnCode = cgButtonCode(button);

    moveMouse(fromX, fromY, bgTarget);
    sleepMs(40);
    const downEv = $.CGEventCreateMouseEvent(null, downType, $.CGPointMake(fromX, fromY), btnCode);
    postCgEvent(downEv, bgTarget);
    sleepMs(40);

    const dur = Math.max(80, Math.min(3000, Number(durationMs) || 320));
    const steps = Math.max(12, Math.min(72, Math.trunc(dur / 14)));
    const stepSleep = Math.max(5, Math.trunc(dur / steps));
    for (let i = 1; i <= steps; i += 1) {
      const k = easeInOutCubic(i / steps);
      const x = Math.round(fromX + (toX - fromX) * k);
      const y = Math.round(fromY + (toY - fromY) * k);
      const dragEv = $.CGEventCreateMouseEvent(null, dragType, $.CGPointMake(x, y), btnCode);
      postCgEvent(dragEv, bgTarget);
      sleepMs(stepSleep);
    }
    sleepMs(40);
    const upEv = $.CGEventCreateMouseEvent(null, upType, $.CGPointMake(toX, toY), btnCode);
    postCgEvent(upEv, bgTarget);
  });
}

function runGesture(points, durationMs, button = 'left', holdButton = true, preserveCursor = false, bgTarget = null) {
  ensureAccessibility();
  const list = Array.isArray(points) ? points : [];
  if (list.length < 2) throw new Error('gesture requires at least 2 points.');
  return withPreservedCursor(preserveCursor && !bgTarget, () => {
    const btnCode = cgButtonCode(button);
    const downType = mouseEventType(button, 'down');
    const moveType = holdButton ? mouseEventType(button, 'drag') : $.kCGEventMouseMoved;
    const upType = mouseEventType(button, 'up');

    const start = list[0];
    moveMouse(start.x, start.y, bgTarget);
    sleepMs(35);
    if (holdButton) {
      const downEv = $.CGEventCreateMouseEvent(null, downType, $.CGPointMake(start.x, start.y), btnCode);
      postCgEvent(downEv, bgTarget);
      sleepMs(35);
    }

    const segLengths = [];
    let totalLen = 0;
    for (let i = 1; i < list.length; i += 1) {
      const d = Math.hypot(list[i].x - list[i - 1].x, list[i].y - list[i - 1].y);
      segLengths.push(Math.max(1, d));
      totalLen += Math.max(1, d);
    }

    const dur = Math.max(80, Math.min(4000, Number(durationMs) || 420));
    const totalSamples = Math.max(list.length, Math.min(90, Math.trunc(dur / 12)));
    const stepSleep = Math.max(5, Math.trunc(dur / totalSamples));

    for (let s = 1; s <= totalSamples; s += 1) {
      const progress = easeInOutCubic(s / totalSamples) * totalLen;
      let accum = 0;
      let segIdx = segLengths.length - 1;
      for (let j = 0; j < segLengths.length; j += 1) {
        if (accum + segLengths[j] >= progress) {
          segIdx = j;
          break;
        }
        accum += segLengths[j];
      }
      const localT = Math.min(1, Math.max(0, (progress - accum) / segLengths[segIdx]));
      const p0 = list[segIdx];
      const p1 = list[segIdx + 1];
      const x = Math.round(p0.x + (p1.x - p0.x) * localT);
      const y = Math.round(p0.y + (p1.y - p0.y) * localT);
      const ev = $.CGEventCreateMouseEvent(null, moveType, $.CGPointMake(x, y), btnCode);
      postCgEvent(ev, bgTarget);
      sleepMs(stepSleep);
    }

    const end = list[list.length - 1];
    if (holdButton) {
      sleepMs(30);
      const upEv = $.CGEventCreateMouseEvent(null, upType, $.CGPointMake(end.x, end.y), btnCode);
      postCgEvent(upEv, bgTarget);
    }
  });
}

function scrollWheel(clicks, horizontal, x = null, y = null, preserveCursor = false, bgTarget = null) {
  ensureAccessibility();
  const c = Math.trunc(Number(clicks) || 0);
  if (!c) return;
  withPreservedCursor(preserveCursor && !bgTarget, () => {
    if (x != null && y != null) {
      moveMouse(x, y, bgTarget);
      sleepMs(30);
    }
    let ev;
    if (horizontal) {
      ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, 0);
      $.CGEventSetIntegerValueField(ev, $.kCGScrollWheelEventDeltaAxis2, c);
    } else {
      ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, c);
    }
    postCgEvent(ev, bgTarget);
  });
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

function keyCombo(combo, holdMs, bgTarget = null) {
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
    postCgEvent(ev, bgTarget);
    sleepMs(15);
  }

  const main = codes[codes.length - 1];
  const downEv = $.CGEventCreateKeyboardEvent(null, main.code, true);
  $.CGEventSetFlags(downEv, flags);
  postCgEvent(downEv, bgTarget);
  sleepMs(hold);

  const upEv = $.CGEventCreateKeyboardEvent(null, main.code, false);
  $.CGEventSetFlags(upEv, flags);
  postCgEvent(upEv, bgTarget);

  for (let i = codes.length - 2; i >= 0; i -= 1) {
    flags &= ~codes[i].mask;
    sleepMs(15);
    const modUp = $.CGEventCreateKeyboardEvent(null, codes[i].code, false);
    $.CGEventSetFlags(modUp, flags);
    postCgEvent(modUp, bgTarget);
  }
}

function typeText(text, charDelayMs, bgTarget = null) {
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
      postCgEvent(d, bgTarget);
      sleepMs(8);
      postCgEvent(u, bgTarget);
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
      postCgEvent(downEv, bgTarget);
      sleepMs(4);
      postCgEvent(upEv, bgTarget);
    }
    if (delay > 0) sleepMs(delay);
  }
}

function runSingleStep(step, defaultBgTarget = null) {
  if (step.delayMs != null && Number(step.delayMs) > 0) {
    sleepMs(Math.min(15000, Number(step.delayMs)));
  }
  const bgTarget = (step.app && step.background)
    ? resolveBackgroundTarget(step.app, true)
    : defaultBgTarget;
  const act = String(step.action || '');
  switch (act) {
    case 'move':
      moveMouse(Number(step.x), Number(step.y), bgTarget);
      break;
    case 'click': {
      const btn = step.button ? String(step.button) : 'left';
      const cnt = step.count != null ? Number(step.count) : (step.doubleClick ? 2 : 1);
      clickMouse(
        btn,
        cnt,
        step.x != null ? Number(step.x) : null,
        step.y != null ? Number(step.y) : null,
        Boolean(step.preserveCursor),
        bgTarget,
      );
      break;
    }
    case 'mouse_down':
      if (step.x != null && step.y != null) {
        moveMouse(Number(step.x), Number(step.y), bgTarget);
        sleepMs(40);
      }
      mouseButton(step.button || 'left', true, 1, null, null, bgTarget);
      break;
    case 'mouse_up':
      if (step.x != null && step.y != null) {
        moveMouse(Number(step.x), Number(step.y), bgTarget);
        sleepMs(40);
      }
      mouseButton(step.button || 'left', false, 1, null, null, bgTarget);
      break;
    case 'drag':
      dragMouse(
        Number(step.fromX),
        Number(step.fromY),
        Number(step.toX),
        Number(step.toY),
        step.durationMs,
        step.button || 'left',
        Boolean(step.preserveCursor),
        bgTarget,
      );
      break;
    case 'gesture':
      runGesture(
        step.points,
        step.durationMs,
        step.button || 'left',
        step.holdButton !== false,
        Boolean(step.preserveCursor),
        bgTarget,
      );
      break;
    case 'scroll':
      scrollWheel(
        step.clicks,
        Boolean(step.horizontal),
        step.x != null ? Number(step.x) : null,
        step.y != null ? Number(step.y) : null,
        Boolean(step.preserveCursor),
        bgTarget,
      );
      break;
    case 'type':
      typeText(step.text, step.charDelayMs, bgTarget);
      break;
    case 'key':
      keyCombo(step.keys, step.holdMs, bgTarget);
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
      case 'check_permissions':
        return JSON.stringify(checkPermissions());
      case 'request_permissions':
        return JSON.stringify(requestPermissions(json.permission));
      case 'screenshot':
        return JSON.stringify(invokeScreenshot(json));
      case 'list_apps':
        return JSON.stringify({ ok: true, apps: listApps() });
      case 'focus_app':
        return JSON.stringify(focusApp(json.app, Boolean(json.launch)));
      case 'open_app':
        return JSON.stringify(openApp(json.app, json.url));
      case 'move': {
        const bgTarget = resolveBackgroundTarget(json.app, Boolean(json.background));
        moveMouse(Math.round(Number(json.x)), Math.round(Number(json.y)), bgTarget);
        return JSON.stringify({ ok: true, x: Math.round(Number(json.x)), y: Math.round(Number(json.y)), ...(bgTarget ? { background: true, app: bgTarget.app } : {}) });
      }
      case 'click': {
        const bgTarget = resolveBackgroundTarget(json.app, Boolean(json.background));
        const button = json.button ? String(json.button) : 'left';
        const count = json.count != null ? Math.trunc(Number(json.count)) : (json.doubleClick ? 2 : 1);
        const hasXY = json.x != null && json.y != null;
        const clickedPos = clickMouse(
          button,
          count,
          hasXY ? Math.round(Number(json.x)) : null,
          hasXY ? Math.round(Number(json.y)) : null,
          Boolean(json.preserveCursor),
          bgTarget,
        );
        return JSON.stringify({ ok: true, button, count, x: clickedPos.x, y: clickedPos.y, ...(bgTarget ? { background: true, app: bgTarget.app } : {}) });
      }
      case 'scroll': {
        const bgTarget = resolveBackgroundTarget(json.app, Boolean(json.background));
        scrollWheel(
          json.clicks,
          Boolean(json.horizontal),
          json.x != null ? Math.round(Number(json.x)) : null,
          json.y != null ? Math.round(Number(json.y)) : null,
          Boolean(json.preserveCursor),
          bgTarget,
        );
        return JSON.stringify({ ok: true, clicks: Math.trunc(Number(json.clicks)), horizontal: Boolean(json.horizontal), ...(bgTarget ? { background: true, app: bgTarget.app } : {}) });
      }
      case 'type': {
        const bgTarget = resolveBackgroundTarget(json.app, Boolean(json.background));
        typeText(json.text, json.charDelayMs, bgTarget);
        return JSON.stringify({ ok: true, characters: String(json.text || '').length, ...(bgTarget ? { background: true, app: bgTarget.app } : {}) });
      }
      case 'key': {
        const bgTarget = resolveBackgroundTarget(json.app, Boolean(json.background));
        keyCombo(json.keys, json.holdMs, bgTarget);
        return JSON.stringify({ ok: true, keys: String(json.keys || ''), ...(bgTarget ? { background: true, app: bgTarget.app } : {}) });
      }
      case 'drag': {
        const bgTarget = resolveBackgroundTarget(json.app, Boolean(json.background));
        dragMouse(
          Math.round(Number(json.fromX)),
          Math.round(Number(json.fromY)),
          Math.round(Number(json.toX)),
          Math.round(Number(json.toY)),
          json.durationMs,
          json.button ? String(json.button) : 'left',
          Boolean(json.preserveCursor),
          bgTarget,
        );
        return JSON.stringify({
          ok: true,
          fromX: Math.round(Number(json.fromX)),
          fromY: Math.round(Number(json.fromY)),
          toX: Math.round(Number(json.toX)),
          toY: Math.round(Number(json.toY)),
          ...(bgTarget ? { background: true, app: bgTarget.app } : {}),
        });
      }
      case 'gesture': {
        const bgTarget = resolveBackgroundTarget(json.app, Boolean(json.background));
        const pts = (Array.isArray(json.points) ? json.points : []).map((p) => ({
          x: Math.round(Number(p.x)),
          y: Math.round(Number(p.y)),
        }));
        runGesture(
          pts,
          json.durationMs,
          json.button ? String(json.button) : 'left',
          json.holdButton !== false,
          Boolean(json.preserveCursor),
          bgTarget,
        );
        return JSON.stringify({ ok: true, points: pts.length, ...(bgTarget ? { background: true, app: bgTarget.app } : {}) });
      }
      case 'wait': {
        const ms = Math.max(10, Math.min(15000, Math.round(Number(json.ms) || 0)));
        sleepMs(ms);
        return JSON.stringify({ ok: true, waitedMs: ms });
      }
      case 'sequence': {
        const defaultBg = resolveBackgroundTarget(json.app, Boolean(json.background));
        const steps = Array.isArray(json.steps) ? json.steps : [];
        let completed = 0;
        for (const s of steps) {
          runSingleStep(s, defaultBg);
          completed += 1;
        }
        let shotOut = null;
        if (json.screenshotAfter) {
          const delayAfter = json.screenshotDelayMs != null ? Math.max(0, Math.min(5000, Math.round(Number(json.screenshotDelayMs)))) : 250;
          if (delayAfter > 0) sleepMs(delayAfter);
          shotOut = invokeScreenshot(json.screenshotAfter);
        }
        return JSON.stringify({ ok: true, completedSteps: completed, screenshot: shotOut, ...(defaultBg ? { background: true, app: defaultBg.app } : {}) });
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
