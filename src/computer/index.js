import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../tools/errors.js';
import {
  DEFAULT_GRID_COLS,
  DEFAULT_GRID_ROWS,
  MAX_SEQUENCE_STEPS,
  MAX_WAIT_MS,
  MAX_SEQUENCE_WAIT_MS,
  isFiniteCoord,
  parseRegionRef,
  resolvePoint,
  resolveCropPixels,
  pointToNormalized,
  formatStepSummary,
  formatSequenceSummary,
} from './grid.js';

export const COMPUTER_HELPER_PATHS = Object.freeze({
  win32: fileURLToPath(new URL('./win-helper.ps1', import.meta.url)),
  darwin: fileURLToPath(new URL('./mac-helper.js', import.meta.url)),
  linux: fileURLToPath(new URL('./linux-helper.py', import.meta.url)),
});

export const COMPUTER_HELPER_PATH = COMPUTER_HELPER_PATHS[process.platform] || COMPUTER_HELPER_PATHS.win32;

export * from './grid.js';
export {
  createComputerAgentManager,
  createComputerOrchestratorTool,
  pruneScreenshotHistory,
} from './agent.js';

function helperInvocation(platform, helperPath, encoded) {
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-Payload', encoded],
      options: { windowsHide: true },
    };
  }
  if (platform === 'darwin') {
    return {
      command: '/usr/bin/osascript',
      args: ['-l', 'JavaScript', helperPath, encoded],
      options: {},
    };
  }
  if (platform === 'linux') {
    return {
      command: 'python3',
      args: [helperPath, encoded],
      options: {},
    };
  }
  throw new ToolError('computer_unsupported', `Computer use is not supported on ${platform}.`);
}

function runPlatformHelper(payload, { timeoutMs = 30_000, platform = process.platform } = {}) {
  const helperPath = COMPUTER_HELPER_PATHS[platform];
  if (!helperPath) {
    return Promise.reject(new ToolError('computer_unsupported', `Computer use is not supported on ${platform}.`));
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const inv = helperInvocation(platform, helperPath, encoded);

  return new Promise((resolve, reject) => {
    execFile(
      inv.command,
      inv.args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', ...inv.options },
      (error, stdout, stderr) => {
        const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
        let parsed = null;
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          try {
            parsed = JSON.parse(lines[index]);
            break;
          } catch {
            // Keep looking for the JSON line.
          }
        }
        if (!parsed) {
          const message = String(stderr || error?.message || 'The computer helper returned no result.').trim();
          reject(new ToolError('computer_failed', message.slice(0, 500)));
          return;
        }
        if (!parsed.ok) {
          reject(new ToolError('computer_failed', String(parsed.error || 'That computer action failed.')));
          return;
        }
        resolve(parsed);
      },
    );
  });
}

function shotDirectory() {
  return path.join(os.tmpdir(), 'gatita-studio', 'shots');
}

function cleanOldShots() {
  const dir = shotDirectory();
  try {
    const files = fs.readdirSync(dir)
      .filter((name) => /\.(png|jpe?g)$/i.test(name))
      .map((name) => ({ name, time: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((left, right) => right.time - left.time);
    for (const file of files.slice(20)) {
      fs.rmSync(path.join(dir, file.name), { force: true });
    }
  } catch {
    // Nothing to clean.
  }
}

function encodeImageDataUrl(outputPath, mediaTypeHint = '') {
  if (!outputPath) return { dataUrl: '', mediaType: 'image/png' };
  const ext = path.extname(String(outputPath)).toLowerCase();
  const mediaType = mediaTypeHint || (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
  try {
    const buffer = fs.readFileSync(outputPath);
    if (buffer.length <= 8 * 1024 * 1024) {
      return { dataUrl: `data:${mediaType};base64,${buffer.toString('base64')}`, mediaType };
    }
  } catch {
    // Path still returned even if encoding failed.
  }
  return { dataUrl: '', mediaType };
}

function hasAnyTarget(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.cell != null && String(obj.cell).trim() !== '') return true;
  if (isFiniteCoord(obj.nx) && isFiniteCoord(obj.ny)) return true;
  if (isFiniteCoord(obj.x) && isFiniteCoord(obj.y)) return true;
  return false;
}

function clampNorm(value) {
  return Math.min(1000, Math.max(0, Number(value) || 0));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createComputerController({ config, onActivity = null }) {
  let lastFrame = null;
  let primaryBounds = null;
  let lastClick = null;
  let virtualCursor = null;
  let activeCount = 0;
  let activeApp = '';

  const currentPlatformSupported = Boolean(COMPUTER_HELPER_PATHS[process.platform]);

  const emitActivity = (event) => {
    if (typeof onActivity !== 'function' || !event || typeof event !== 'object') return;
    try {
      onActivity(event);
    } catch {
      // UI activity listeners must not break computer execution.
    }
  };

  const referenceBounds = () => primaryBounds || lastFrame || { left: 0, top: 0, width: 1920, height: 1080 };

  const toScreenNorm = (x, y) => {
    const b = referenceBounds();
    const w = Math.max(1, Number(b.width) || 1920);
    const h = Math.max(1, Number(b.height) || 1080);
    const left = Number(b.left) || 0;
    const top = Number(b.top) || 0;
    return {
      nx: Math.round(clampNorm(((Number(x) - left) / w) * 1000)),
      ny: Math.round(clampNorm(((Number(y) - top) / h) * 1000)),
    };
  };

  const glideCursor = async (pt, durationMs = 180) => {
    if (!pt || !Number.isFinite(Number(pt.x)) || !Number.isFinite(Number(pt.y))) return;
    const x = Math.round(Number(pt.x));
    const y = Math.round(Number(pt.y));
    const prev = virtualCursor;
    virtualCursor = { x, y };
    const norm = toScreenNorm(x, y);
    const dist = prev ? Math.hypot(x - prev.x, y - prev.y) : 120;
    const dur = Math.max(60, Math.min(320, Math.round(Number(durationMs) || Math.min(260, Math.max(90, dist * 0.25)))));
    emitActivity({ type: 'move', x, y, nx: norm.nx, ny: norm.ny, durationMs: dur });
    if (typeof onActivity === 'function' && (!prev || dist > 8)) {
      await sleep(Math.min(220, Math.max(60, dur)));
    }
  };

  const suppressEscIfNeeded = async (keys) => {
    if (/\b(ESC|ESCAPE)\b/i.test(String(keys || ''))) {
      emitActivity({ type: 'suppress_esc', durationMs: 500 });
      if (typeof onActivity === 'function') await sleep(25);
    }
  };

  const enabled = () => {
    const helperPath = COMPUTER_HELPER_PATHS[process.platform];
    if (!helperPath) {
      throw new ToolError('computer_unsupported', `Computer use is not supported on ${process.platform}.`);
    }
    if (!config.computerUse) {
      throw new ToolError('computer_disabled', 'Computer use is off. Run /computer on to enable it.');
    }
    if (!fs.existsSync(helperPath)) {
      throw new ToolError('computer_missing', `The computer helper script is missing (${path.basename(helperPath)}).`);
    }
  };

  async function fetchInfo() {
    enabled();
    const info = await runPlatformHelper({ action: 'info' });
    if (info?.primaryBounds?.width > 0 && info?.primaryBounds?.height > 0) {
      primaryBounds = { ...info.primaryBounds };
    }
    return info;
  }

  async function ensureFrame() {
    if (lastFrame && lastFrame.width > 0 && lastFrame.height > 0) return lastFrame;
    const info = await fetchInfo();
    const bounds = info.primaryBounds || { left: 0, top: 0, width: 1920, height: 1080 };
    lastFrame = {
      left: Number(bounds.left) || 0,
      top: Number(bounds.top) || 0,
      width: Number(bounds.width) || 1920,
      height: Number(bounds.height) || 1080,
      cols: DEFAULT_GRID_COLS,
      rows: DEFAULT_GRID_ROWS,
      isRegion: false,
    };
    return lastFrame;
  }

  function updateFrameFromShot(shot, isRegion = false) {
    lastFrame = {
      left: Number(shot.boundsLeft) || 0,
      top: Number(shot.boundsTop) || 0,
      width: Number(shot.screenWidth) || 1920,
      height: Number(shot.screenHeight) || 1080,
      cols: Number(shot.cols) || DEFAULT_GRID_COLS,
      rows: Number(shot.rows) || DEFAULT_GRID_ROWS,
      isRegion,
    };
    if (!isRegion && !shot.fullScreen && lastFrame.width > 0 && lastFrame.height > 0) {
      primaryBounds = {
        left: lastFrame.left,
        top: lastFrame.top,
        width: lastFrame.width,
        height: lastFrame.height,
      };
    }
  }

  function activeLastClickPayload() {
    if (!lastClick) return null;
    if (Date.now() - lastClick.at > 60_000) return null;
    return { x: lastClick.x, y: lastClick.y };
  }

  function recordClick(x, y) {
    const cx = Math.round(Number(x));
    const cy = Math.round(Number(y));
    if (Number.isFinite(cx) && Number.isFinite(cy)) {
      lastClick = { x: cx, y: cy, at: Date.now() };
    }
  }

  async function resolveStepTarget(target) {
    // Raw screen pixel coordinates do not need an info round trip if no frame is cached yet
    if (
      target.cell == null
      && (!isFiniteCoord(target.nx) || !isFiniteCoord(target.ny))
      && isFiniteCoord(target.x) && isFiniteCoord(target.y)
      && !lastFrame
    ) {
      return { x: Math.round(Number(target.x)), y: Math.round(Number(target.y)), via: 'pixel' };
    }
    const frame = await ensureFrame();
    return resolvePoint(target, frame);
  }

  function clampGridSize(value, min, max, fallback) {
    const n = Math.trunc(Number(value));
    if (!Number.isFinite(n) || n < min || n > max) return fallback;
    return n;
  }

  function clampMaxWidth(value) {
    const n = Math.trunc(Number(value));
    if (!Number.isFinite(n) || n < 640 || n > 2560) return 1920;
    return n;
  }

  async function takeScreenshot({
    app,
    fullScreen = false,
    monitor,
    region,
    grid = true,
    cols = DEFAULT_GRID_COLS,
    rows = DEFAULT_GRID_ROWS,
    showCursor = true,
    maxWidth = 1920,
  } = {}) {
    enabled();
    const useCols = clampGridSize(cols, 4, 26, DEFAULT_GRID_COLS);
    const useRows = clampGridSize(rows, 4, 20, DEFAULT_GRID_ROWS);
    const targetApp = String(app || '').trim();

    let crop = null;
    if (region && !targetApp) {
      const base = await ensureFrame();
      const regionBox = parseRegionRef(region, { cols: base.cols, rows: base.rows });
      crop = resolveCropPixels(regionBox, base);
    }

    const dir = shotDirectory();
    fs.mkdirSync(dir, { recursive: true });
    const outputPath = path.join(dir, `shot-${Date.now()}.png`);
    if (targetApp) {
      emitActivity({ type: 'app', app: targetApp, action: 'capture' });
    } else {
      emitActivity({ type: 'status', label: region ? 'Zooming region' : 'Viewing screen' });
    }
    const payload = {
      action: 'screenshot',
      outputPath,
      fullScreen: Boolean(fullScreen),
      grid: grid !== false,
      cols: useCols,
      rows: useRows,
      showCursor: showCursor !== false,
      maxWidth: clampMaxWidth(maxWidth),
    };
    const lc = activeLastClickPayload();
    if (lc) payload.lastClick = lc;
    if (virtualCursor) payload.virtualCursor = { ...virtualCursor };
    if (targetApp) payload.app = targetApp;
    if (Number.isInteger(monitor)) payload.monitor = monitor;
    if (crop) payload.crop = crop;

    const result = await runPlatformHelper(payload);
    cleanOldShots();
    const isWindowCapture = Boolean(targetApp || result.targetApp);
    if (result.targetApp?.app) activeApp = result.targetApp.app;
    else if (targetApp) activeApp = targetApp;
    updateFrameFromShot({ ...result, fullScreen: Boolean(fullScreen) }, Boolean(crop || isWindowCapture));
    const encoded = encodeImageDataUrl(result.path || outputPath, result.mediaType);
    return {
      ...result,
      dataUrl: encoded.dataUrl,
      mediaType: encoded.mediaType,
      isRegion: Boolean(crop),
      lastClick: lc,
    };
  }

  async function maybeFollowupScreenshot(options) {
    if (!options?.screenshotAfter) return null;
    const delayMs = Math.max(0, Math.min(5000, Math.round(Number(options.screenshotDelayMs ?? 250))));
    if (delayMs > 0) await sleep(delayMs);
    return takeScreenshot({
      app: options.background ? (options.app || activeApp) : options.screenshotApp,
      grid: options.grid,
      cols: options.cols,
      rows: options.rows,
      fullScreen: options.fullScreen,
      monitor: options.monitor,
      maxWidth: options.maxWidth,
    });
  }

  async function listApps() {
    enabled();
    return runPlatformHelper({ action: 'list_apps' });
  }

  async function focusApp(app, { launch = false } = {}) {
    enabled();
    const targetApp = String(app || '').trim();
    if (!targetApp) throw new ToolError('bad_arguments', 'focus_app requires an app name.');
    emitActivity({ type: 'app', app: targetApp, action: 'focus' });
    const res = await runPlatformHelper({ action: 'focus_app', app: targetApp, launch: Boolean(launch) });
    activeApp = res.app || targetApp;
    return res;
  }

  async function openApp({ app, url, args } = {}) {
    enabled();
    const targetApp = String(app || '').trim();
    const targetUrl = String(url || '').trim();
    if (!targetApp && !targetUrl) throw new ToolError('bad_arguments', 'open_app requires app or url.');
    emitActivity({ type: 'app', app: targetApp || targetUrl, action: 'open' });
    const res = await runPlatformHelper({
      action: 'open_app',
      ...(targetApp ? { app: targetApp } : {}),
      ...(targetUrl ? { url: targetUrl } : {}),
      ...(Array.isArray(args) ? { args: args.map((a) => String(a)) } : {}),
    });
    if (targetApp) activeApp = res.app || targetApp;
    return res;
  }

  async function maybeFocusTargetApp(app, background = false) {
    const name = String(app || (background ? activeApp : '') || '').trim();
    if (!name) return null;
    if (background) {
      activeApp = name;
      emitActivity({ type: 'app', app: name, action: 'background' });
      return { app: name, background: true };
    }
    await focusApp(name, { launch: false });
    await sleep(120);
    return null;
  }

  async function dragInternal(options = {}) {
    enabled();
    const bg = await maybeFocusTargetApp(options.app, Boolean(options.background));
    const fromPt = await resolveStepTarget({
      cell: options.fromCell,
      nx: options.fromNx,
      ny: options.fromNy,
      x: options.fromX,
      y: options.fromY,
    });
    const toPt = await resolveStepTarget({
      cell: options.toCell,
      nx: options.toNx,
      ny: options.toNy,
      x: options.toX,
      y: options.toY,
    });
    const button = options.button || 'left';
    const durationMs = Number.isFinite(Number(options.durationMs)) ? Math.round(Number(options.durationMs)) : 320;
    await glideCursor(fromPt, 150);
    const fromNorm = toScreenNorm(fromPt.x, fromPt.y);
    const toNorm = toScreenNorm(toPt.x, toPt.y);
    emitActivity({
      type: 'drag',
      fromX: fromPt.x,
      fromY: fromPt.y,
      toX: toPt.x,
      toY: toPt.y,
      fromNx: fromNorm.nx,
      fromNy: fromNorm.ny,
      toNx: toNorm.nx,
      toNy: toNorm.ny,
      durationMs,
      button,
    });
    const res = await runPlatformHelper({
      action: 'drag',
      fromX: fromPt.x,
      fromY: fromPt.y,
      toX: toPt.x,
      toY: toPt.y,
      button,
      durationMs,
      preserveCursor: true,
      ...(bg ? { app: bg.app, background: true } : {}),
    });
    virtualCursor = { x: toPt.x, y: toPt.y };
    recordClick(toPt.x, toPt.y);
    const screenshot = await maybeFollowupScreenshot(options);
    return screenshot ? { ...res, screenshot } : res;
  }

  async function checkPermissions() {
    if (!currentPlatformSupported || !fs.existsSync(COMPUTER_HELPER_PATH)) {
      return {
        ok: true,
        platform: process.platform,
        ready: false,
        available: false,
        permissions: { screenRecording: false, accessibility: false },
      };
    }
    try {
      const res = await runPlatformHelper({ action: 'check_permissions' }, { timeoutMs: 8000 });
      return { ...res, available: true };
    } catch (err) {
      return {
        ok: false,
        platform: process.platform,
        ready: false,
        available: true,
        error: err?.message || 'Permission check failed.',
        permissions: { screenRecording: false, accessibility: false },
      };
    }
  }

  async function requestPermissions(permission = 'all') {
    if (!currentPlatformSupported || !fs.existsSync(COMPUTER_HELPER_PATH)) {
      throw new ToolError('computer_unsupported', `Computer use is not supported on ${process.platform}.`);
    }
    return runPlatformHelper({ action: 'request_permissions', permission }, { timeoutMs: 12000 });
  }

  return {
    available: currentPlatformSupported && fs.existsSync(COMPUTER_HELPER_PATH),
    enabled: Boolean(config.computerUse),
    checkPermissions,
    requestPermissions,

    setActive(active, meta = {}) {
      const next = Boolean(active);
      if (next) {
        activeCount += 1;
        if (activeCount === 1) {
          emitActivity({ type: 'active', active: true, ...meta });
        }
      } else {
        activeCount = Math.max(0, activeCount - 1);
        if (activeCount === 0) {
          emitActivity({ type: 'active', active: false, ...meta });
        }
      }
    },

    getVirtualCursor() {
      return virtualCursor ? { ...virtualCursor } : null;
    },

    getFrame() {
      return lastFrame;
    },

    getLastClick() {
      return activeLastClickPayload();
    },

    info() {
      return fetchInfo();
    },

    screenshot: takeScreenshot,
    listApps,
    focusApp,
    openApp,

    async move(xOrTarget, maybeY) {
      enabled();
      const target = (typeof xOrTarget === 'object' && xOrTarget !== null)
        ? xOrTarget
        : { x: xOrTarget, y: maybeY };
      const pt = await resolveStepTarget(target);
      await glideCursor(pt, 160);
      return runPlatformHelper({ action: 'move', x: pt.x, y: pt.y });
    },

    async click(options = {}) {
      enabled();
      const bg = await maybeFocusTargetApp(options.app, Boolean(options.background));
      const button = options.button || 'left';
      const count = Math.max(1, Math.min(3, Math.trunc(Number(options.count) || (options.doubleClick ? 2 : 1))));
      const payload = {
        action: 'click',
        button,
        count,
        preserveCursor: true,
        ...(bg ? { app: bg.app, background: true } : {}),
      };
      let pt = null;
      if (hasAnyTarget(options)) {
        pt = await resolveStepTarget(options);
        await glideCursor(pt, 180);
        payload.x = pt.x;
        payload.y = pt.y;
      }
      const clickPos = pt || virtualCursor;
      if (clickPos) {
        const norm = toScreenNorm(clickPos.x, clickPos.y);
        emitActivity({ type: 'click', x: clickPos.x, y: clickPos.y, nx: norm.nx, ny: norm.ny, button, count });
      }
      const res = await runPlatformHelper(payload);
      const finalX = pt ? pt.x : (res.x ?? virtualCursor?.x);
      const finalY = pt ? pt.y : (res.y ?? virtualCursor?.y);
      if (finalX != null && finalY != null) {
        virtualCursor = { x: Math.round(Number(finalX)), y: Math.round(Number(finalY)) };
        recordClick(finalX, finalY);
      }
      const screenshot = await maybeFollowupScreenshot(options);
      return screenshot ? { ...res, x: finalX ?? res.x, y: finalY ?? res.y, screenshot } : { ...res, x: finalX ?? res.x, y: finalY ?? res.y };
    },

    async scroll(options = {}) {
      enabled();
      const bg = await maybeFocusTargetApp(options.app, Boolean(options.background));
      const payload = {
        action: 'scroll',
        clicks: options.clicks,
        horizontal: Boolean(options.horizontal),
        preserveCursor: true,
        ...(bg ? { app: bg.app, background: true } : {}),
      };
      let pt = null;
      if (hasAnyTarget(options)) {
        pt = await resolveStepTarget(options);
        await glideCursor(pt, 140);
        payload.x = pt.x;
        payload.y = pt.y;
      }
      const norm = pt ? toScreenNorm(pt.x, pt.y) : null;
      emitActivity({
        type: 'scroll',
        clicks: options.clicks,
        horizontal: Boolean(options.horizontal),
        ...(norm ? { nx: norm.nx, ny: norm.ny, x: pt.x, y: pt.y } : {}),
      });
      const res = await runPlatformHelper(payload);
      const screenshot = await maybeFollowupScreenshot(options);
      return screenshot ? { ...res, screenshot } : res;
    },

    async type(text, options = {}) {
      enabled();
      const bg = await maybeFocusTargetApp(options.app, Boolean(options.background));
      const charDelayMs = options.charDelayMs ?? 6;
      const str = String(text ?? '');
      emitActivity({ type: 'type', characters: str.length, preview: str.slice(0, 24) });
      const res = await runPlatformHelper({
        action: 'type',
        text: str,
        charDelayMs,
        ...(bg ? { app: bg.app, background: true } : {}),
      });
      const screenshot = await maybeFollowupScreenshot(options);
      return screenshot ? { ...res, screenshot } : res;
    },

    async key(keys, options = {}) {
      enabled();
      const bg = await maybeFocusTargetApp(options.app, Boolean(options.background));
      const holdMs = options.holdMs ?? 35;
      await suppressEscIfNeeded(keys);
      emitActivity({ type: 'key', keys: String(keys || '') });
      const res = await runPlatformHelper({
        action: 'key',
        keys,
        holdMs,
        ...(bg ? { app: bg.app, background: true } : {}),
      });
      const screenshot = await maybeFollowupScreenshot(options);
      return screenshot ? { ...res, screenshot } : res;
    },

    drag: dragInternal,

    async gesture(options = {}) {
      enabled();
      const bg = await maybeFocusTargetApp(options.app, Boolean(options.background));
      const rawPoints = Array.isArray(options.points) ? options.points : [];
      if (rawPoints.length < 2) {
        throw new ToolError('bad_arguments', 'gesture requires at least 2 points.');
      }
      if (rawPoints.length > 60) {
        throw new ToolError('bad_arguments', 'gesture supports at most 60 waypoints.');
      }
      const pts = [];
      for (const wp of rawPoints) {
        if (!wp || typeof wp !== 'object') {
          throw new ToolError('bad_arguments', 'Each gesture waypoint must be a coordinate object.');
        }
        const resolved = await resolveStepTarget(wp);
        pts.push({ x: resolved.x, y: resolved.y });
      }
      const button = options.button || 'left';
      const holdButton = options.holdButton !== false;
      const durationMs = Number.isFinite(Number(options.durationMs)) ? Math.max(80, Math.min(4000, Math.round(Number(options.durationMs)))) : 420;
      await glideCursor(pts[0], 150);
      const normPts = pts.map((p) => ({ x: p.x, y: p.y, ...toScreenNorm(p.x, p.y) }));
      emitActivity({ type: 'gesture', points: normPts, durationMs, button, holdButton });
      const res = await runPlatformHelper({
        action: 'gesture',
        points: pts,
        button,
        holdButton,
        durationMs,
        preserveCursor: true,
        ...(bg ? { app: bg.app, background: true } : {}),
      });
      const lastPt = pts[pts.length - 1];
      virtualCursor = { x: lastPt.x, y: lastPt.y };
      recordClick(lastPt.x, lastPt.y);
      const screenshot = await maybeFollowupScreenshot(options);
      return screenshot ? { ...res, screenshot } : res;
    },

    async swipe(options = {}) {
      enabled();
      const bg = await maybeFocusTargetApp(options.app, Boolean(options.background));
      const dir = String(options.direction || 'up').trim().toLowerCase();
      if (!['up', 'down', 'left', 'right'].includes(dir)) {
        throw new ToolError('bad_arguments', 'swipe direction must be up, down, left, or right.');
      }
      const dist = Math.max(40, Math.min(900, Math.round(Number(options.distance) || 250)));
      const durationMs = Number.isFinite(Number(options.durationMs)) ? Math.max(80, Math.min(3000, Math.round(Number(options.durationMs)))) : 280;
      let startNorm;
      if (hasAnyTarget(options)) {
        const startPt = await resolveStepTarget(options);
        const frame = referenceBounds();
        startNorm = pointToNormalized(startPt.x, startPt.y, frame) || { nx: 500, ny: 500 };
      } else {
        startNorm = { nx: 500, ny: 500 };
      }
      let endNx = startNorm.nx;
      let endNy = startNorm.ny;
      if (dir === 'up') endNy = clampNorm(startNorm.ny - dist);
      else if (dir === 'down') endNy = clampNorm(startNorm.ny + dist);
      else if (dir === 'left') endNx = clampNorm(startNorm.nx - dist);
      else if (dir === 'right') endNx = clampNorm(startNorm.nx + dist);

      return dragInternal({
        ...(bg ? { app: bg.app, background: true } : {}),
        fromNx: startNorm.nx,
        fromNy: startNorm.ny,
        toNx: endNx,
        toNy: endNy,
        durationMs,
        button: options.button || 'left',
        screenshotAfter: options.screenshotAfter,
        screenshotDelayMs: options.screenshotDelayMs,
        grid: options.grid,
        cols: options.cols,
        rows: options.rows,
        fullScreen: options.fullScreen,
        monitor: options.monitor,
        maxWidth: options.maxWidth,
      });
    },

    wait(ms) {
      enabled();
      const clamped = Math.max(10, Math.min(MAX_WAIT_MS, Math.round(Number(ms) || 0)));
      return runPlatformHelper({ action: 'wait', ms: clamped }, { timeoutMs: Math.max(25_000, clamped + 10_000) });
    },

    async sequence({
      steps = [],
      screenshotAfter = true,
      screenshotDelayMs = 250,
      grid = true,
      cols = DEFAULT_GRID_COLS,
      rows = DEFAULT_GRID_ROWS,
      fullScreen = false,
      monitor,
      maxWidth = 1920,
    } = {}) {
      enabled();
      if (!Array.isArray(steps) || !steps.length) {
        throw new ToolError('bad_arguments', 'sequence requires at least one step.');
      }
      if (steps.length > MAX_SEQUENCE_STEPS) {
        throw new ToolError('bad_arguments', `sequence supports at most ${MAX_SEQUENCE_STEPS} steps.`);
      }

      let totalWaitMs = 0;
      const addWait = (ms) => {
        const n = Math.max(0, Math.round(Number(ms) || 0));
        if (n > MAX_WAIT_MS) {
          throw new ToolError('bad_arguments', `Each wait/delay in a sequence must be <= ${MAX_WAIT_MS}ms.`);
        }
        totalWaitMs += n;
        if (totalWaitMs > MAX_SEQUENCE_WAIT_MS) {
          throw new ToolError('bad_arguments', `Total sequence wait time exceeds ${MAX_SEQUENCE_WAIT_MS}ms.`);
        }
        return n;
      };

      let hasEsc = false;
      const resolvedSteps = [];
      let pendingClickCoord = null;
      for (const raw of steps) {
        if (!raw || typeof raw !== 'object') throw new ToolError('bad_arguments', 'Each sequence step must be an object.');
        const act = String(raw.action || '').trim();
        const delayMs = raw.delayMs != null ? addWait(raw.delayMs) : 0;
        const afterMs = raw.afterMs != null ? addWait(raw.afterMs) : 0;

        const out = { action: act };
        if (delayMs > 0) out.delayMs = delayMs;
        if (afterMs > 0) out.afterMs = afterMs;

        switch (act) {
          case 'move': {
            const pt = await resolveStepTarget(raw);
            out.x = pt.x;
            out.y = pt.y;
            pendingClickCoord = { x: pt.x, y: pt.y };
            break;
          }
          case 'click': {
            out.button = raw.button || 'left';
            out.count = Math.max(1, Math.min(3, Math.trunc(Number(raw.count) || (raw.doubleClick ? 2 : 1))));
            out.preserveCursor = true;
            if (hasAnyTarget(raw)) {
              const pt = await resolveStepTarget(raw);
              out.x = pt.x;
              out.y = pt.y;
              pendingClickCoord = { x: pt.x, y: pt.y };
            }
            break;
          }
          case 'mouse_down':
          case 'mouse_up': {
            out.button = raw.button || 'left';
            if (hasAnyTarget(raw)) {
              const pt = await resolveStepTarget(raw);
              out.x = pt.x;
              out.y = pt.y;
            }
            break;
          }
          case 'drag': {
            const fromPt = await resolveStepTarget({
              cell: raw.fromCell,
              nx: raw.fromNx,
              ny: raw.fromNy,
              x: raw.fromX,
              y: raw.fromY,
            });
            const toPt = await resolveStepTarget({
              cell: raw.toCell,
              nx: raw.toNx,
              ny: raw.toNy,
              x: raw.toX,
              y: raw.toY,
            });
            out.fromX = fromPt.x;
            out.fromY = fromPt.y;
            out.toX = toPt.x;
            out.toY = toPt.y;
            out.button = raw.button || 'left';
            out.preserveCursor = true;
            pendingClickCoord = { x: toPt.x, y: toPt.y };
            if (raw.durationMs != null) out.durationMs = Math.max(80, Math.min(3000, Math.round(Number(raw.durationMs))));
            break;
          }
          case 'gesture': {
            const rawPts = Array.isArray(raw.points) ? raw.points : [];
            if (rawPts.length < 2) throw new ToolError('bad_arguments', 'gesture step needs at least 2 points.');
            out.points = [];
            for (const wp of rawPts.slice(0, 60)) {
              const pt = await resolveStepTarget(wp);
              out.points.push({ x: pt.x, y: pt.y });
            }
            out.button = raw.button || 'left';
            out.holdButton = raw.holdButton !== false;
            out.preserveCursor = true;
            if (raw.durationMs != null) out.durationMs = Math.max(80, Math.min(4000, Math.round(Number(raw.durationMs))));
            pendingClickCoord = out.points[out.points.length - 1];
            break;
          }
          case 'scroll': {
            const clicks = Math.max(-20, Math.min(20, Math.trunc(Number(raw.clicks) || 0)));
            if (!clicks) throw new ToolError('bad_arguments', 'scroll step needs non-zero clicks.');
            out.clicks = clicks;
            out.horizontal = Boolean(raw.horizontal);
            out.preserveCursor = true;
            if (hasAnyTarget(raw)) {
              const pt = await resolveStepTarget(raw);
              out.x = pt.x;
              out.y = pt.y;
            }
            break;
          }
          case 'type': {
            const text = String(raw.text ?? '');
            if (!text) throw new ToolError('bad_arguments', 'type step needs text.');
            if (text.length > 10_000) throw new ToolError('too_long', 'Text is limited to 10000 characters per action.');
            out.text = text;
            if (raw.charDelayMs != null) out.charDelayMs = Math.max(0, Math.min(50, Math.round(Number(raw.charDelayMs))));
            break;
          }
          case 'key': {
            const keys = String(raw.keys || '').trim();
            if (!keys) throw new ToolError('bad_arguments', 'key step needs keys.');
            if (/\b(ESC|ESCAPE)\b/i.test(keys)) hasEsc = true;
            out.keys = keys;
            if (raw.holdMs != null) out.holdMs = Math.max(20, Math.min(3000, Math.round(Number(raw.holdMs))));
            break;
          }
          case 'wait': {
            const ms = addWait(raw.ms);
            if (ms < 10) throw new ToolError('bad_arguments', 'wait step needs ms >= 10.');
            out.ms = ms;
            break;
          }
          default:
            throw new ToolError('bad_arguments', `Unknown sequence step action: ${act}`);
        }
        resolvedSteps.push(out);
      }

      if (hasEsc) {
        emitActivity({ type: 'suppress_esc', durationMs: Math.min(5000, totalWaitMs + 800) });
        if (typeof onActivity === 'function') await sleep(25);
      }
      const keyStep = resolvedSteps.find((s) => s.action === 'key');
      const typeStep = resolvedSteps.find((s) => s.action === 'type');
      if (keyStep) {
        emitActivity({ type: 'key', keys: keyStep.keys });
      } else if (typeStep) {
        emitActivity({ type: 'type', characters: typeStep.text.length, preview: typeStep.text.slice(0, 24) });
      } else {
        emitActivity({ type: 'status', label: `Running ${resolvedSteps.length}-step sequence` });
      }
      if (pendingClickCoord) {
        await glideCursor(pendingClickCoord, 140);
        recordClick(pendingClickCoord.x, pendingClickCoord.y);
      }

      let shotPayload = null;
      let shotPath = null;
      if (screenshotAfter !== false) {
        const dir = shotDirectory();
        fs.mkdirSync(dir, { recursive: true });
        shotPath = path.join(dir, `shot-${Date.now()}.png`);
        shotPayload = {
          outputPath: shotPath,
          fullScreen: Boolean(fullScreen),
          grid: grid !== false,
          cols: clampGridSize(cols, 4, 26, DEFAULT_GRID_COLS),
          rows: clampGridSize(rows, 4, 20, DEFAULT_GRID_ROWS),
          showCursor: true,
          maxWidth: clampMaxWidth(maxWidth),
        };
        const lc = activeLastClickPayload();
        if (lc) shotPayload.lastClick = lc;
        if (virtualCursor) shotPayload.virtualCursor = { ...virtualCursor };
        if (Number.isInteger(monitor)) shotPayload.monitor = monitor;
      }

      const result = await runPlatformHelper(
        {
          action: 'sequence',
          steps: resolvedSteps,
          screenshotAfter: shotPayload,
          screenshotDelayMs: Math.max(0, Math.min(5000, Math.round(Number(screenshotDelayMs ?? 250)))),
        },
        { timeoutMs: Math.max(30_000, totalWaitMs + 20_000) },
      );

      let encoded = { dataUrl: '', mediaType: 'image/png' };
      if (result.screenshot && (result.screenshot.path || shotPath)) {
        cleanOldShots();
        updateFrameFromShot(result.screenshot, false);
        encoded = encodeImageDataUrl(result.screenshot.path || shotPath, result.screenshot.mediaType);
      }
      return {
        ...result,
        totalWaitMs,
        screenshot: result.screenshot
          ? { ...result.screenshot, dataUrl: encoded.dataUrl, mediaType: encoded.mediaType, lastClick: activeLastClickPayload() }
          : null,
      };
    },

    cursor() {
      enabled();
      return runPlatformHelper({ action: 'cursor' });
    },
  };
}

export function formatResolutionLine(shot) {
  if (!shot) return '';
  const frame = {
    left: Number(shot.boundsLeft) || 0,
    top: Number(shot.boundsTop) || 0,
    width: Number(shot.screenWidth) || 0,
    height: Number(shot.screenHeight) || 0,
  };
  const origin = (frame.left || frame.top) ? ` origin (${frame.left},${frame.top})` : '';
  const scaleStr = shot.scale && Number(shot.scale) !== 1 ? ` @${shot.scale}x` : '';
  const monitors = Array.isArray(shot.monitors) && shot.monitors.length > 1
    ? ` across ${shot.monitors.length} monitors`
    : '';
  const appTag = shot.targetApp?.app
    ? ` [APP WINDOW: ${shot.targetApp.app}${shot.targetApp.title && shot.targetApp.title !== shot.targetApp.app ? ` — ${shot.targetApp.title}` : ''} — nx/ny map inside this window]`
    : '';
  const zoomTag = shot.isRegion ? ' [ZOOMED REGION — nx/ny map inside this crop]' : '';
  const parts = [
    `Screenshot ${frame.width}x${frame.height}${origin}${scaleStr}${monitors} (image ${shot.width}x${shot.height})${appTag}${zoomTag}.`,
  ];

  if (shot.cursorX != null && shot.cursorY != null) {
    const cNorm = pointToNormalized(shot.cursorX, shot.cursorY, frame);
    parts.push(cNorm
      ? `Cursor (orange ring): (${shot.cursorX},${shot.cursorY}) = nx:${cNorm.nx}, ny:${cNorm.ny}.`
      : `Cursor: (${shot.cursorX},${shot.cursorY}) (outside frame).`);
  }

  if (shot.lastClick && shot.lastClick.x != null && shot.lastClick.y != null) {
    const lNorm = pointToNormalized(shot.lastClick.x, shot.lastClick.y, frame);
    if (lNorm) {
      parts.push(`Previous click (cyan crosshair): nx:${lNorm.nx}, ny:${lNorm.ny}.`);
    }
  }

  const winTitle = String(shot.activeWindow?.title || '').trim();
  if (winTitle) parts.push(`Active window: ${winTitle}.`);

  parts.push('Target with normalized nx/ny (0–1000 from the 4-edge rulers) or cell ("E4").');
  return parts.join(' ');
}

export function createComputerTool({ computer }) {
  const pointSchema = {
    type: 'object',
    properties: {
      cell: { type: 'string', description: 'Grid cell e.g. "E4".' },
      nx: { type: 'number', description: 'Normalized X (0–1000).' },
      ny: { type: 'number', description: 'Normalized Y (0–1000).' },
      x: { type: 'integer', description: 'Raw screen X coordinate.' },
      y: { type: 'integer', description: 'Raw screen Y coordinate.' },
    },
    additionalProperties: false,
  };

  const stepProperties = {
    action: {
      type: 'string',
      enum: ['move', 'click', 'drag', 'gesture', 'scroll', 'type', 'key', 'wait', 'mouse_down', 'mouse_up'],
      description: 'Input step to run.',
    },
    cell: { type: 'string', description: 'Grid cell target e.g. "E4", "E4:tl", "G7:bottom".' },
    nx: { type: 'number', description: 'Normalized X (0–1000) from top/bottom rulers.' },
    ny: { type: 'number', description: 'Normalized Y (0–1000) from left/right rulers.' },
    x: { type: 'integer', description: 'Raw screen X coordinate.' },
    y: { type: 'integer', description: 'Raw screen Y coordinate.' },
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
    count: { type: 'integer', description: '1 = single, 2 = double, 3 = triple click.' },
    doubleClick: { type: 'boolean' },
    clicks: { type: 'integer', description: 'Scroll steps (+ up/right, - down/left).' },
    horizontal: { type: 'boolean', description: 'Scroll horizontally.' },
    text: { type: 'string', description: 'Text to type.' },
    charDelayMs: { type: 'integer', description: 'Optional delay between typed chars (0–50ms).' },
    keys: { type: 'string', description: 'Key or shortcut e.g. CTRL+S, CMD+L, WIN+R, ALT+TAB, ENTER.' },
    holdMs: { type: 'integer', description: 'How long to hold key/combo (20–3000ms).' },
    fromCell: { type: 'string' },
    toCell: { type: 'string' },
    fromNx: { type: 'number' },
    fromNy: { type: 'number' },
    toNx: { type: 'number' },
    toNy: { type: 'number' },
    fromX: { type: 'integer' },
    fromY: { type: 'integer' },
    toX: { type: 'integer' },
    toY: { type: 'integer' },
    points: { type: 'array', items: pointSchema, description: 'Waypoints for a smooth gesture path.' },
    holdButton: { type: 'boolean', description: 'Hold mouse button during gesture (default true).' },
    durationMs: { type: 'integer', description: 'Drag or gesture duration in ms.' },
    ms: { type: 'integer', description: 'Milliseconds to wait (for action="wait").' },
    delayMs: { type: 'integer', description: 'Wait ms BEFORE running this step.' },
    afterMs: { type: 'integer', description: 'Wait ms AFTER running this step.' },
  };

  return {
    name: 'computer',
    group: 'computer',
    description: [
      'Control the desktop accurately at any screen resolution using 0–1000 normalized edge rulers, optional grid cells, zoom regions, app focusing/launching, smooth drag/swipe/multi-point gestures, keyboard shortcuts, and timed input sequences. Every action requires user approval unless allowed.',
      'Recommended workflow for pinpoint accuracy:',
      '1. Call screenshot first. Screenshots overlay non-occluding 0–1000 gridlines (major 100, minor 50), 4-edge 100..900 rulers, edge A–P / 1–10 labels, an orange cursor ring, and a cyan crosshair on the previous click.',
      '2. Prefer exact normalized nx/ny (0–1000) read from the 4-edge rulers for buttons/icons/links, OR cell ("E4", "E4:tl", etc.) — works identically on 720p, 1080p, Retina, 4K, ultrawide, and multi-monitor displays.',
      '3. For small/dense UI controls or after any miss, call screenshot with region (e.g. "D4:G6", "E4", or {nx0, ny0, nx1, ny1}) to zoom in at high resolution; subsequent nx/ny/cell coordinates map inside that zoomed region.',
      '4. Use list_apps, focus_app, open_app, screenshot(app: "<App>") to capture a specific app window even while covered in the background, and pass app + background: true on click/scroll/type/key/drag/gesture/swipe to interact with a background app without stealing focus (if an app ignores background clicks, fall back to focus_app).',
      '5. Use action="sequence" (or screenshotAfter: true on click/type/key/drag/gesture/swipe) to act and immediately receive a fresh screenshot.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['screenshot', 'click', 'move', 'drag', 'gesture', 'swipe', 'scroll', 'type', 'key', 'wait', 'sequence', 'cursor', 'info', 'list_apps', 'focus_app', 'open_app'],
          description: 'Action to perform.',
        },
        app: { type: 'string', description: 'Application name to screenshot (even in the background), list/focus/open, or target for click/drag/gesture/swipe/scroll/type/key.' },
        background: { type: 'boolean', description: 'Send input to `app` in the background without stealing focus or disturbing the user (supported on macOS via PID events, Windows via PostMessage, Linux X11 via xdotool --window; if an app ignores background clicks, fall back to focus_app).' },
        url: { type: 'string', description: 'Optional URL or file path to open with action="open_app".' },
        launch: { type: 'boolean', description: 'Launch the app if not running (for action="focus_app").' },
        cell: { type: 'string', description: 'Grid cell from the screenshot overlay, e.g. "E4", "G7:tl", "B2:bottom".' },
        nx: { type: 'number', description: 'Normalized 0–1000 X coordinate within the last screenshot (0 left, 1000 right).' },
        ny: { type: 'number', description: 'Normalized 0–1000 Y coordinate within the last screenshot (0 top, 1000 bottom).' },
        x: { type: 'integer', description: 'Raw screen X coordinate.' },
        y: { type: 'integer', description: 'Raw screen Y coordinate.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button for click/drag/gesture.' },
        count: { type: 'integer', description: 'Click count: 1 = single, 2 = double, 3 = triple.' },
        doubleClick: { type: 'boolean', description: 'Double click instead of single click.' },
        clicks: { type: 'integer', description: 'Scroll steps (+ up/right, - down/left).' },
        horizontal: { type: 'boolean', description: 'Scroll horizontally instead of vertically.' },
        text: { type: 'string', description: 'Text to type (supports Unicode and newlines).' },
        charDelayMs: { type: 'integer', description: 'Delay between characters in ms (default 6).' },
        keys: { type: 'string', description: 'Key or shortcut combo, e.g. ENTER, CMD+L, CTRL+S, WIN+R, ALT+TAB.' },
        holdMs: { type: 'integer', description: 'Hold duration for key/combo in ms (20–3000).' },
        fromCell: { type: 'string', description: 'Drag start grid cell.' },
        toCell: { type: 'string', description: 'Drag end grid cell.' },
        fromNx: { type: 'number', description: 'Drag start normalized X (0–1000).' },
        fromNy: { type: 'number', description: 'Drag start normalized Y (0–1000).' },
        toNx: { type: 'number', description: 'Drag end normalized X (0–1000).' },
        toNy: { type: 'number', description: 'Drag end normalized Y (0–1000).' },
        fromX: { type: 'integer', description: 'Drag start x.' },
        fromY: { type: 'integer', description: 'Drag start y.' },
        toX: { type: 'integer', description: 'Drag end x.' },
        toY: { type: 'integer', description: 'Drag end y.' },
        points: { type: 'array', items: pointSchema, description: 'Ordered waypoints (2–60) for smooth action="gesture".' },
        holdButton: { type: 'boolean', description: 'Hold mouse button during gesture (default true).' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Swipe direction (for action="swipe").' },
        distance: { type: 'integer', description: 'Swipe distance in 0–1000 normalized units (default 250).' },
        durationMs: { type: 'integer', description: 'Drag/gesture/swipe duration in ms (80–4000).' },
        ms: { type: 'integer', description: 'Milliseconds to wait (10–15000, for action="wait").' },
        region: {
          description: 'Zoom into a region of the last screenshot: cell/range string ("D4:G7", "E4") or normalized box {nx0, ny0, nx1, ny1}.',
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                nx0: { type: 'number' },
                ny0: { type: 'number' },
                nx1: { type: 'number' },
                ny1: { type: 'number' },
              },
              required: ['nx0', 'ny0', 'nx1', 'ny1'],
              additionalProperties: false,
            },
          ],
        },
        grid: { type: 'boolean', description: 'Overlay coordinate grid and rulers on screenshot (default true).' },
        cols: { type: 'integer', description: 'Grid columns (4–26, default 16).' },
        rows: { type: 'integer', description: 'Grid rows (4–20, default 10).' },
        maxWidth: { type: 'integer', description: 'Max image width in pixels (640–2560, default 1920).' },
        fullScreen: { type: 'boolean', description: 'Capture all monitors combined (virtual screen).' },
        monitor: { type: 'integer', description: 'Capture a specific monitor index (from action="info").' },
        steps: {
          type: 'array',
          description: 'Ordered list of timed input steps for action="sequence" (max 40).',
          items: {
            type: 'object',
            properties: stepProperties,
            required: ['action'],
            additionalProperties: false,
          },
        },
        screenshotAfter: { type: 'boolean', description: 'Capture a fresh screenshot after action finishes (default true for sequence, false for single steps).' },
        screenshotDelayMs: { type: 'integer', description: 'ms to wait before taking screenshotAfter (default 250).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args = {}) {
      if (!computer.available) throw new ToolError('computer_unsupported', 'Computer use is not available on this platform.');
      const action = String(args.action || '');
      switch (action) {
        case 'info': {
          const info = await computer.info();
          const lines = [
            `Platform: ${info.platform || process.platform}${info.sessionType ? ` (${info.sessionType})` : ''} · Primary shortcut modifier: ${info.primaryModifier || (process.platform === 'darwin' ? 'CMD' : 'CTRL')}`,
            `Primary: ${info.primaryBounds?.width}x${info.primaryBounds?.height} at (${info.primaryBounds?.left},${info.primaryBounds?.top})${info.scale && info.scale !== 1 ? ` @${info.scale}x` : ''}`,
            `Virtual: ${info.virtualBounds?.width}x${info.virtualBounds?.height} at (${info.virtualBounds?.left},${info.virtualBounds?.top})`,
            `Cursor: (${info.cursorX},${info.cursorY})`,
            ...(info.activeWindow?.title ? [`Active window: ${info.activeWindow.title}`] : []),
            ...(Array.isArray(info.monitors) ? info.monitors.map((m) => `Monitor ${m.index}${m.primary ? ' (primary)' : ''}: ${m.width}x${m.height} at (${m.left},${m.top})${m.scale && m.scale !== 1 ? ` @${m.scale}x` : ''}`) : []),
          ];
          return { title: 'Screen & monitor info', output: lines.join('\n'), meta: info };
        }
        case 'screenshot': {
          const shot = await computer.screenshot({
            app: args.app,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            region: args.region,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            maxWidth: args.maxWidth,
          });
          return {
            title: args.app
              ? `Captured ${shot.targetApp?.app || args.app} window`
              : (args.region ? `Zoomed screenshot (${typeof args.region === 'string' ? args.region : 'region'})` : 'Took a screenshot'),
            output: formatResolutionLine(shot),
            images: shot.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
            meta: {
              path: shot.path,
              mediaType: shot.mediaType || 'image/png',
              boundsLeft: shot.boundsLeft,
              boundsTop: shot.boundsTop,
              screenWidth: shot.screenWidth,
              screenHeight: shot.screenHeight,
              scale: shot.scale || 1,
              cols: shot.cols,
              rows: shot.rows,
              isRegion: Boolean(shot.isRegion),
              cursorX: shot.cursorX,
              cursorY: shot.cursorY,
              activeWindow: shot.activeWindow || null,
              targetApp: shot.targetApp || null,
            },
          };
        }
        case 'move': {
          if (!hasAnyTarget(args)) {
            throw new ToolError('bad_arguments', 'move needs cell, nx/ny, or x/y.');
          }
          const result = await computer.move({ cell: args.cell, nx: args.nx, ny: args.ny, x: args.x, y: args.y });
          return { title: `Moved to ${result.x},${result.y}`, output: `Moved the mouse to ${result.x},${result.y}.` };
        }
        case 'list_apps': {
          const result = await computer.listApps();
          const apps = Array.isArray(result.apps) ? result.apps : [];
          const lines = apps.length
            ? apps.map((a) => `- ${a.name}${a.active ? ' (active)' : ''}${a.pid ? ` [pid ${a.pid}]` : ''}${a.title && a.title !== a.name ? ` — ${a.title}` : ''}`)
            : ['No visible running applications found.'];
          return { title: `Running apps (${apps.length})`, output: lines.join('\n'), meta: result };
        }
        case 'focus_app': {
          const result = await computer.focusApp(args.app, { launch: Boolean(args.launch) });
          return { title: `Focused ${result.app || args.app}`, output: `Focused application: ${result.app || args.app}.`, meta: result };
        }
        case 'open_app': {
          const result = await computer.openApp({ app: args.app, url: args.url });
          return { title: `Opened ${result.app || args.app || args.url}`, output: `Opened ${result.app || args.app || args.url}.`, meta: result };
        }
        case 'click': {
          const result = await computer.click({
            app: args.app,
            background: Boolean(args.background),
            cell: args.cell,
            nx: args.nx,
            ny: args.ny,
            x: args.x,
            y: args.y,
            button: args.button || 'left',
            count: args.count,
            doubleClick: Boolean(args.doubleClick),
            screenshotAfter: Boolean(args.screenshotAfter),
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          return {
            title: formatStepSummary(args),
            output: `Clicked ${result.button} (x${result.count || 1}) at ${result.x},${result.y}${result.background ? ` in background (${result.app || args.app})` : ''}.${shot ? ` ${formatResolutionLine(shot)}` : ''}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
          };
        }
        case 'scroll': {
          const clicks = Math.max(-20, Math.min(20, Math.trunc(Number(args.clicks) || 0)));
          if (!clicks) throw new ToolError('bad_arguments', 'scroll needs a non-zero clicks value.');
          const result = await computer.scroll({
            app: args.app,
            background: Boolean(args.background),
            cell: args.cell,
            nx: args.nx,
            ny: args.ny,
            x: args.x,
            y: args.y,
            clicks,
            horizontal: Boolean(args.horizontal),
            screenshotAfter: Boolean(args.screenshotAfter),
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          return {
            title: formatStepSummary({ ...args, clicks }),
            output: `Scrolled ${result.horizontal ? 'horizontally' : 'vertically'} ${Math.abs(result.clicks)} wheel steps${result.background ? ` in background (${result.app || args.app})` : ''}.${shot ? ` ${formatResolutionLine(shot)}` : ''}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
          };
        }
        case 'type': {
          const text = String(args.text ?? '');
          if (!text) throw new ToolError('bad_arguments', 'type needs text.');
          if (text.length > 10_000) throw new ToolError('too_long', 'Text is limited to 10000 characters per action.');
          const result = await computer.type(text, {
            app: args.app,
            background: Boolean(args.background),
            charDelayMs: args.charDelayMs,
            screenshotAfter: Boolean(args.screenshotAfter),
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          return {
            title: `Typed ${result.characters} characters`,
            output: `Typed ${result.characters} characters${result.background ? ` in background (${result.app || args.app})` : ''}.${shot ? ` ${formatResolutionLine(shot)}` : ''}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
          };
        }
        case 'key': {
          const keys = String(args.keys || '').trim();
          if (!keys) throw new ToolError('bad_arguments', 'key needs a key or combination.');
          const result = await computer.key(keys, {
            app: args.app,
            background: Boolean(args.background),
            holdMs: args.holdMs,
            screenshotAfter: Boolean(args.screenshotAfter),
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          return {
            title: `Pressed ${result.keys}`,
            output: `Pressed ${result.keys}${result.background ? ` in background (${result.app || args.app})` : ''}.${shot ? ` ${formatResolutionLine(shot)}` : ''}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
          };
        }
        case 'drag': {
          const hasFrom = hasAnyTarget({ cell: args.fromCell, nx: args.fromNx, ny: args.fromNy, x: args.fromX, y: args.fromY });
          const hasTo = hasAnyTarget({ cell: args.toCell, nx: args.toNx, ny: args.toNy, x: args.toX, y: args.toY });
          if (!hasFrom || !hasTo) {
            throw new ToolError('bad_arguments', 'drag needs start (fromCell / fromNx,fromNy / fromX,fromY) and end (toCell / toNx,toNy / toX,toY).');
          }
          const result = await computer.drag({
            app: args.app,
            background: Boolean(args.background),
            button: args.button || 'left',
            fromCell: args.fromCell,
            fromNx: args.fromNx,
            fromNy: args.fromNy,
            fromX: args.fromX,
            fromY: args.fromY,
            toCell: args.toCell,
            toNx: args.toNx,
            toNy: args.toNy,
            toX: args.toX,
            toY: args.toY,
            durationMs: args.durationMs,
            screenshotAfter: Boolean(args.screenshotAfter),
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          return {
            title: formatStepSummary(args),
            output: `Dragged from ${result.fromX},${result.fromY} to ${result.toX},${result.toY}.${shot ? ` ${formatResolutionLine(shot)}` : ''}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
          };
        }
        case 'gesture': {
          const result = await computer.gesture({
            app: args.app,
            background: Boolean(args.background),
            points: args.points,
            button: args.button || 'left',
            holdButton: args.holdButton,
            durationMs: args.durationMs,
            screenshotAfter: Boolean(args.screenshotAfter),
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          return {
            title: formatStepSummary(args),
            output: `Performed gesture across ${Array.isArray(args.points) ? args.points.length : 0} waypoints.${shot ? ` ${formatResolutionLine(shot)}` : ''}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
          };
        }
        case 'swipe': {
          const result = await computer.swipe({
            app: args.app,
            background: Boolean(args.background),
            direction: args.direction,
            distance: args.distance,
            durationMs: args.durationMs,
            button: args.button || 'left',
            cell: args.cell,
            nx: args.nx,
            ny: args.ny,
            x: args.x,
            y: args.y,
            screenshotAfter: Boolean(args.screenshotAfter),
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          return {
            title: formatStepSummary(args),
            output: `Swiped ${args.direction || 'up'} from ${result.fromX},${result.fromY} to ${result.toX},${result.toY}.${shot ? ` ${formatResolutionLine(shot)}` : ''}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
          };
        }
        case 'wait': {
          const ms = Number(args.ms);
          if (!Number.isFinite(ms) || ms < 10 || ms > MAX_WAIT_MS) {
            throw new ToolError('bad_arguments', `wait needs ms between 10 and ${MAX_WAIT_MS}.`);
          }
          const result = await computer.wait(ms);
          return { title: `Waited ${result.waitedMs}ms`, output: `Waited ${result.waitedMs}ms.` };
        }
        case 'sequence': {
          const result = await computer.sequence({
            steps: args.steps,
            screenshotAfter: args.screenshotAfter,
            screenshotDelayMs: args.screenshotDelayMs,
            grid: args.grid,
            cols: args.cols,
            rows: args.rows,
            fullScreen: args.fullScreen,
            monitor: args.monitor,
            maxWidth: args.maxWidth,
          });
          const shot = result.screenshot;
          const summary = formatSequenceSummary(args.steps);
          const shotLine = shot ? ` ${formatResolutionLine(shot)}` : '';
          return {
            title: `Ran ${result.completedSteps} timed input steps`,
            output: `${summary}.${shotLine}`,
            images: shot?.dataUrl ? [{ dataUrl: shot.dataUrl, mediaType: shot.mediaType || 'image/png' }] : [],
            meta: {
              completedSteps: result.completedSteps,
              totalWaitMs: result.totalWaitMs,
              screenshot: shot ? { path: shot.path, screenWidth: shot.screenWidth, screenHeight: shot.screenHeight } : null,
            },
          };
        }
        case 'cursor': {
          const result = await computer.cursor();
          return { title: `Cursor at ${result.x},${result.y}`, output: `Cursor is at ${result.x},${result.y}. Screen is ${result.screenWidth}x${result.screenHeight}.` };
        }
        default:
          throw new ToolError('bad_arguments', `Unknown computer action: ${action}`);
      }
    },
  };
}
