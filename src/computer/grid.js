import { ToolError } from '../tools/errors.js';

export const DEFAULT_GRID_COLS = 16; // Columns A–P
export const DEFAULT_GRID_ROWS = 10; // Rows 1–10
export const MAX_SEQUENCE_STEPS = 40;
export const MAX_WAIT_MS = 15_000;
export const MAX_SEQUENCE_WAIT_MS = 30_000;

const ANCHORS = {
  center: [0.5, 0.5],
  c: [0.5, 0.5],
  tl: [0.2, 0.2],
  'top-left': [0.2, 0.2],
  topleft: [0.2, 0.2],
  tr: [0.8, 0.2],
  'top-right': [0.8, 0.2],
  topright: [0.8, 0.2],
  bl: [0.2, 0.8],
  'bottom-left': [0.2, 0.8],
  bottomleft: [0.2, 0.8],
  br: [0.8, 0.8],
  'bottom-right': [0.8, 0.8],
  bottomright: [0.8, 0.8],
  top: [0.5, 0.2],
  t: [0.5, 0.2],
  bottom: [0.5, 0.8],
  b: [0.5, 0.8],
  left: [0.2, 0.5],
  l: [0.2, 0.5],
  right: [0.8, 0.5],
  r: [0.8, 0.5],
};

export function colIndexToLabel(index) {
  let n = Math.trunc(Number(index));
  if (!Number.isFinite(n) || n < 0) return '';
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function colLabelToIndex(label) {
  const clean = String(label || '').trim().toUpperCase();
  if (!/^[A-Z]+$/.test(clean)) return -1;
  let result = 0;
  for (let i = 0; i < clean.length; i += 1) {
    result = result * 26 + (clean.charCodeAt(i) - 64);
  }
  return result - 1;
}

export function parseCellRef(cell, { cols = DEFAULT_GRID_COLS, rows = DEFAULT_GRID_ROWS } = {}) {
  const text = String(cell || '').trim();
  const match = /^([A-Za-z]+)\s*(\d+)(?:\s*:\s*([A-Za-z-]+))?$/.exec(text);
  if (!match) {
    throw new ToolError('bad_arguments', `Invalid grid cell "${text}". Expected e.g. "E4" or "E4:tl".`);
  }
  const col = colLabelToIndex(match[1]);
  const rowNum = Number.parseInt(match[2], 10);
  const row = rowNum - 1;
  if (col < 0 || col >= cols || row < 0 || row >= rows) {
    const maxCol = colIndexToLabel(cols - 1);
    throw new ToolError('bad_arguments', `Grid cell "${text}" is out of range (valid: A1–${maxCol}${rows}).`);
  }
  const anchorName = String(match[3] || 'center').toLowerCase();
  const anchor = ANCHORS[anchorName];
  if (!anchor) {
    throw new ToolError('bad_arguments', `Unknown cell anchor "${anchorName}". Use center, tl, tr, bl, br, top, bottom, left, or right.`);
  }

  const [ax, ay] = anchor;
  const nx0 = (col / cols) * 1000;
  const ny0 = (row / rows) * 1000;
  const nx1 = ((col + 1) / cols) * 1000;
  const ny1 = ((row + 1) / rows) * 1000;
  const nx = ((col + ax) / cols) * 1000;
  const ny = ((row + ay) / rows) * 1000;

  return {
    col,
    row,
    label: `${colIndexToLabel(col)}${rowNum}`,
    nx,
    ny,
    box: { nx0, ny0, nx1, ny1 },
  };
}

export function parseRegionRef(region, { cols = DEFAULT_GRID_COLS, rows = DEFAULT_GRID_ROWS } = {}) {
  if (!region) {
    throw new ToolError('bad_arguments', 'region cannot be empty.');
  }

  let nx0;
  let ny0;
  let nx1;
  let ny1;

  if (typeof region === 'string') {
    const text = region.trim();
    const rangeMatch = /^([A-Za-z]+\s*\d+)\s*:\s*([A-Za-z]+\s*\d+)$/.exec(text);
    if (rangeMatch) {
      const a = parseCellRef(rangeMatch[1], { cols, rows });
      const b = parseCellRef(rangeMatch[2], { cols, rows });
      nx0 = Math.min(a.box.nx0, b.box.nx0);
      ny0 = Math.min(a.box.ny0, b.box.ny0);
      nx1 = Math.max(a.box.nx1, b.box.nx1);
      ny1 = Math.max(a.box.ny1, b.box.ny1);
    } else {
      const single = parseCellRef(text, { cols, rows });
      ({ nx0, ny0, nx1, ny1 } = single.box);
    }
  } else if (typeof region === 'object') {
    if (region.nx0 != null && region.ny0 != null && region.nx1 != null && region.ny1 != null) {
      nx0 = Number(region.nx0);
      ny0 = Number(region.ny0);
      nx1 = Number(region.nx1);
      ny1 = Number(region.ny1);
    } else if (region.nx != null && region.ny != null && region.width != null && region.height != null) {
      nx0 = Number(region.nx);
      ny0 = Number(region.ny);
      nx1 = nx0 + Number(region.width);
      ny1 = ny0 + Number(region.height);
    } else {
      throw new ToolError('bad_arguments', 'region object must have {nx0, ny0, nx1, ny1} or {nx, ny, width, height}.');
    }
  } else {
    throw new ToolError('bad_arguments', 'region must be a cell/range string (e.g. "D4:G7") or normalized box.');
  }

  if (
    !Number.isFinite(nx0) || !Number.isFinite(ny0)
    || !Number.isFinite(nx1) || !Number.isFinite(ny1)
    || nx0 < 0 || ny0 < 0 || nx1 > 1000 || ny1 > 1000
    || nx0 >= nx1 || ny0 >= ny1
  ) {
    throw new ToolError('bad_arguments', 'region bounds must satisfy 0 <= nx0 < nx1 <= 1000 and 0 <= ny0 < ny1 <= 1000.');
  }

  return { nx0, ny0, nx1, ny1 };
}

export function isFiniteCoord(value) {
  return value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function resolvePoint(target = {}, frame = {}) {
  const left = Number(frame.left) || 0;
  const top = Number(frame.top) || 0;
  const width = Number(frame.width) || 0;
  const height = Number(frame.height) || 0;
  const cols = Number(frame.cols) || DEFAULT_GRID_COLS;
  const rows = Number(frame.rows) || DEFAULT_GRID_ROWS;

  let rawX;
  let rawY;
  let nx;
  let ny;
  let via;

  const hasNorm = isFiniteCoord(target.nx) && isFiniteCoord(target.ny);
  const hasPixel = isFiniteCoord(target.x) && isFiniteCoord(target.y);
  const normIsSuspiciousZero = hasNorm && hasPixel
    && Number(target.nx) === 0 && Number(target.ny) === 0
    && (Number(target.x) !== 0 || Number(target.y) !== 0);

  if (target.cell != null && String(target.cell).trim() !== '') {
    if (width <= 0 || height <= 0) {
      throw new ToolError('computer_no_frame', 'Screen dimensions are unavailable to resolve grid cell.');
    }
    const parsed = parseCellRef(target.cell, { cols, rows });
    nx = parsed.nx;
    ny = parsed.ny;
    rawX = Math.round(left + (nx / 1000) * width);
    rawY = Math.round(top + (ny / 1000) * height);
    via = 'cell';
  } else if (hasNorm && !normIsSuspiciousZero) {
    if (width <= 0 || height <= 0) {
      throw new ToolError('computer_no_frame', 'Screen dimensions are unavailable to resolve normalized coordinates.');
    }
    nx = clamp(Number(target.nx), 0, 1000);
    ny = clamp(Number(target.ny), 0, 1000);
    rawX = Math.round(left + (nx / 1000) * width);
    rawY = Math.round(top + (ny / 1000) * height);
    via = 'norm';
  } else if (hasPixel) {
    rawX = Math.round(Number(target.x));
    rawY = Math.round(Number(target.y));
    nx = width > 0 ? clamp(((rawX - left) / width) * 1000, 0, 1000) : null;
    ny = height > 0 ? clamp(((rawY - top) / height) * 1000, 0, 1000) : null;
    via = 'pixel';
  } else {
    throw new ToolError('bad_arguments', 'Target requires cell (e.g. "E4"), normalized nx/ny (0–1000), or pixel x/y.');
  }

  const x = width > 0 ? clamp(rawX, left, left + width - 1) : rawX;
  const y = height > 0 ? clamp(rawY, top, top + height - 1) : rawY;

  return { x, y, nx, ny, via };
}

export function pointToNormalized(x, y, frame = {}) {
  const left = Number(frame.left) || 0;
  const top = Number(frame.top) || 0;
  const width = Number(frame.width) || 0;
  const height = Number(frame.height) || 0;
  if (width <= 0 || height <= 0) return null;
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  if (px < left || px >= left + width || py < top || py >= top + height) return null;
  return {
    nx: Math.round(clamp(((px - left) / width) * 1000, 0, 1000)),
    ny: Math.round(clamp(((py - top) / height) * 1000, 0, 1000)),
  };
}

export function resolveCropPixels(regionBox, parentBounds) {
  const pLeft = Number(parentBounds?.left) || 0;
  const pTop = Number(parentBounds?.top) || 0;
  const pWidth = Math.max(32, Number(parentBounds?.width) || 0);
  const pHeight = Math.max(32, Number(parentBounds?.height) || 0);

  let left = Math.round(pLeft + (regionBox.nx0 / 1000) * pWidth);
  let top = Math.round(pTop + (regionBox.ny0 / 1000) * pHeight);
  let right = Math.round(pLeft + (regionBox.nx1 / 1000) * pWidth);
  let bottom = Math.round(pTop + (regionBox.ny1 / 1000) * pHeight);

  left = clamp(left, pLeft, pLeft + pWidth - 32);
  top = clamp(top, pTop, pTop + pHeight - 32);
  right = clamp(Math.max(left + 32, right), left + 32, pLeft + pWidth);
  bottom = clamp(Math.max(top + 32, bottom), top + 32, pTop + pHeight);

  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

function formatTargetBrief(step = {}) {
  if (step.cell) return String(step.cell);
  if (isFiniteCoord(step.nx) && isFiniteCoord(step.ny)) {
    return `${Math.round(Number(step.nx))},${Math.round(Number(step.ny))}n`;
  }
  if (isFiniteCoord(step.x) && isFiniteCoord(step.y)) {
    return `${Math.round(Number(step.x))},${Math.round(Number(step.y))}`;
  }
  return '';
}

export function formatStepSummary(step = {}) {
  const action = String(step.action || '').trim();
  switch (action) {
    case 'screenshot':
      return step.region ? `screenshot (${typeof step.region === 'string' ? step.region : 'region'})` : 'screenshot';
    case 'list_apps':
      return 'list apps';
    case 'focus_app':
      return `focus ${String(step.app || 'app').trim()}`;
    case 'open_app':
      return `open ${String(step.app || step.url || 'app').trim()}`;
    case 'click': {
      const count = Number(step.count) || (step.doubleClick ? 2 : 1);
      const kind = count === 3 ? 'triple-click' : count === 2 ? 'double-click' : (step.button && step.button !== 'left' ? `${step.button}-click` : 'click');
      const target = formatTargetBrief(step);
      return `${kind}${target ? ` ${target}` : ''}`;
    }
    case 'move': {
      const target = formatTargetBrief(step);
      return `move${target ? ` ${target}` : ''}`;
    }
    case 'drag': {
      const from = formatTargetBrief({ cell: step.fromCell, nx: step.fromNx, ny: step.fromNy, x: step.fromX, y: step.fromY });
      const to = formatTargetBrief({ cell: step.toCell, nx: step.toNx, ny: step.toNy, x: step.toX, y: step.toY });
      return `drag ${from || '?'} → ${to || '?'}`;
    }
    case 'gesture': {
      const count = Array.isArray(step.points) ? step.points.length : 0;
      return `gesture (${count} pts)`;
    }
    case 'swipe':
      return `swipe ${String(step.direction || 'up').trim()}`;
    case 'scroll': {
      const clicks = Math.trunc(Number(step.clicks) || 0);
      const dir = step.horizontal ? (clicks >= 0 ? 'right' : 'left') : (clicks >= 0 ? 'up' : 'down');
      return `scroll ${dir} ${Math.abs(clicks)}`;
    }
    case 'type': {
      const text = String(step.text || '');
      const preview = text.length > 24 ? `${text.slice(0, 23)}…` : text;
      return `type ${JSON.stringify(preview)}`;
    }
    case 'key':
      return `key ${String(step.keys || '').trim()}`;
    case 'wait':
      return `wait ${Math.max(0, Math.round(Number(step.ms) || 0))}ms`;
    case 'mouse_down':
    case 'mouse_up': {
      const target = formatTargetBrief(step);
      return `${action}${target ? ` ${target}` : ''}`;
    }
    default:
      return action || 'computer';
  }
}

export function formatSequenceSummary(steps = []) {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) return 'sequence (0 steps)';
  const shown = list.slice(0, 5).map(formatStepSummary).join(' → ');
  const tail = list.length > 5 ? ` → …+${list.length - 5} more` : '';
  return `sequence (${list.length} steps): ${shown}${tail}`;
}
