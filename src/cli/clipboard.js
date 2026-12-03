import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function isWslEnv(env = process.env) {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  if (process.platform !== 'linux') return false;
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

export function encodeOsc52(text, { tmux = false } = {}) {
  const b64 = Buffer.from(String(text ?? ''), 'utf8').toString('base64');
  if (tmux) return `\u001bPtmux;\u001b\u001b]52;c;${b64}\u0007\u001b\\`;
  return `\u001b]52;c;${b64}\u0007`;
}

function writeOsc52(text, { env = process.env, stream = process.stdout } = {}) {
  if (!stream || !stream.isTTY || typeof stream.write !== 'function') {
    throw new Error('OSC 52 clipboard requires a TTY.');
  }
  const seq = encodeOsc52(text, { tmux: Boolean(env.TMUX) });
  stream.write(seq);
}

function runWrite(command, args, input, { timeoutMs = 6000, env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // Ignore stdout so daemons like xclip / wl-copy that fork to serve X11/Wayland
      // clipboard selections never keep our stdout pipe open and hang until timeout.
      child = spawn(command, args, {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
        env: env ? { ...process.env, ...env } : process.env,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let stderr = '';
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stderr?.destroy();
      } catch {
        // Already closed.
      }
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      finish(new Error(`Clipboard command "${command}" timed out.`));
    }, timeoutMs);
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4000);
    });
    child.on('error', (error) => finish(error));
    // Listen to 'exit' rather than 'close' so backgrounded selection-holder children
    // spawned by xclip / wl-copy do not keep the promise pending.
    child.on('exit', (code, signal) => {
      if (code === 0) finish(null);
      else finish(new Error(stderr.trim() || `Clipboard command "${command}" exited with ${signal || `code ${code}`}.`));
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE when the child exits before reading stdin.
    });
    if (input == null) child.stdin.end();
    else child.stdin.end(String(input), 'utf8');
  });
}

function runBuffer(command, args, input, { timeoutMs = 10_000, maxBytes = 8 * 1024 * 1024, env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: env ? { ...process.env, ...env } : process.env,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const chunks = [];
    let length = 0;
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      reject(new Error('Clipboard command timed out.'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (length >= maxBytes) return;
      const room = maxBytes - length;
      chunks.push(room >= chunk.length ? chunk : chunk.subarray(0, room));
      length += Math.min(room, chunk.length);
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks, length));
      else reject(new Error(stderr.trim() || `Clipboard command exited with code ${code}.`));
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE when the child exits before reading stdin.
    });
    if (input == null) child.stdin.end();
    else child.stdin.end(String(input), 'utf8');
  });
}

async function run(command, args, input, options) {
  const output = await runBuffer(command, args, input, { ...options, maxBytes: 1_000_000 });
  return output.toString('utf8');
}

const WIN_SET_CLIPBOARD_PS = '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t';
const WIN_GET_CLIPBOARD_PS = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw';

export function clipboardCandidates({ platform = process.platform, env = process.env, wsl } = {}) {
  if (platform === 'win32') {
    return {
      write: [
        { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_SET_CLIPBOARD_PS] },
        { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_SET_CLIPBOARD_PS] },
        { command: 'clip.exe', args: [] },
      ],
      read: [
        { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_GET_CLIPBOARD_PS] },
        { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_GET_CLIPBOARD_PS] },
      ],
    };
  }
  if (platform === 'darwin') {
    const utf8Env = { LC_CTYPE: 'UTF-8' };
    const write = [
      { command: 'pbcopy', args: [], env: utf8Env },
    ];
    const read = [
      { command: 'pbpaste', args: [], env: utf8Env },
      { command: 'osascript', args: ['-e', 'the clipboard as text'] },
    ];
    if (env.TMUX) {
      write.push({ command: 'tmux', args: ['load-buffer', '-'] });
      read.push({ command: 'tmux', args: ['save-buffer', '-'] });
    }
    return { write, read };
  }

  // Linux / BSD / POSIX: try session-appropriate backends first, then fall back across every tool.
  const isWayland = Boolean(env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland');
  const isX11 = Boolean(env.DISPLAY);
  const isWsl = wsl ?? isWslEnv(env);

  const waylandWrite = [
    { command: 'wl-copy', args: [] },
    { command: 'wl-copy', args: ['--type', 'text/plain;charset=utf-8'] },
  ];
  const x11Write = [
    { command: 'xclip', args: ['-in', '-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] },
    { command: 'xsel', args: ['-b', '-i'] },
  ];
  const waylandRead = [
    { command: 'wl-paste', args: ['--no-newline'] },
    { command: 'wl-paste', args: [] },
  ];
  const x11Read = [
    { command: 'xclip', args: ['-selection', 'clipboard', '-o'] },
    { command: 'xsel', args: ['--clipboard', '--output'] },
  ];

  const write = [];
  const read = [];

  if (isWsl) {
    write.push(
      { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_SET_CLIPBOARD_PS] },
      { command: 'clip.exe', args: [] },
      { command: '/mnt/c/Windows/System32/clip.exe', args: [] },
    );
    read.push(
      { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_GET_CLIPBOARD_PS] },
      { command: '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_GET_CLIPBOARD_PS] },
    );
  }

  if (isWayland && !isX11) {
    write.push(...waylandWrite, ...x11Write);
    read.push(...waylandRead, ...x11Read);
  } else if (isWayland && isX11) {
    write.push(...waylandWrite, ...x11Write);
    read.push(...waylandRead, ...x11Read);
  } else {
    write.push(...x11Write, ...waylandWrite);
    read.push(...x11Read, ...waylandRead);
  }

  // Additional Linux / mobile / multiplexer clipboard utilities.
  write.push({ command: 'termux-clipboard-set', args: [] });
  read.push({ command: 'termux-clipboard-get', args: [] });

  if (env.TMUX) {
    write.push({ command: 'tmux', args: ['load-buffer', '-'] });
    read.push({ command: 'tmux', args: ['save-buffer', '-'] });
  }

  return { write, read };
}

export async function writeClipboard(text, options = {}) {
  const value = String(text ?? '');
  const env = options.env || process.env;
  const attempts = clipboardCandidates({ platform: options.platform || process.platform, env }).write;
  let lastError = null;
  for (const attempt of attempts) {
    try {
      await runWrite(attempt.command, attempt.args, value, { env: attempt.env });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  // Last-resort universal terminal fallback (works over SSH, headless Linux, Wayland/X11 without tools).
  if (options.osc52 !== false) {
    try {
      writeOsc52(value, { env, stream: options.stream || process.stdout });
      return;
    } catch (error) {
      lastError = lastError || error;
    }
  }
  throw lastError || new Error('No clipboard command is available.');
}

export async function readClipboard(options = {}) {
  const env = options.env || process.env;
  const attempts = clipboardCandidates({ platform: options.platform || process.platform, env }).read;
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const output = await run(attempt.command, attempt.args, null, { env: attempt.env });
      return output.replace(/\r\n/g, '\n');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No clipboard command is available.');
}

function looksLikePng(data) {
  return data.length > 8
    && data[0] === 0x89
    && data[1] === 0x50
    && data[2] === 0x4e
    && data[3] === 0x47;
}

function looksLikeJpeg(data) {
  return data.length > 4
    && data[0] === 0xff
    && data[1] === 0xd8
    && data[2] === 0xff;
}

function imageFromBuffer(data) {
  if (!data?.length || data.length > MAX_IMAGE_BYTES) return null;
  const mediaType = looksLikePng(data) ? 'image/png' : looksLikeJpeg(data) ? 'image/jpeg' : null;
  if (!mediaType) return null;
  return {
    mediaType,
    dataUrl: `data:${mediaType};base64,${data.toString('base64')}`,
  };
}

function imageFromFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) return null;
    return imageFromBuffer(fs.readFileSync(file));
  } catch {
    return null;
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gatita-clipboard-'));
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Temp cleanup is best effort.
  }
}

async function readMacClipboardImage() {
  const dir = tempDir();
  const pngFile = path.join(dir, 'clipboard.png');
  const tiffFile = path.join(dir, 'clipboard.tiff');
  try {
    const script = [
      `set targetPath to ${JSON.stringify(pngFile)}`,
      'try',
      '  set imageData to the clipboard as «class PNGf»',
      '  set outFile to open for access (POSIX file targetPath) with write permission',
      '  set eof outFile to 0',
      '  write imageData to outFile',
      '  close access outFile',
      '  return "png"',
      'on error',
      '  try',
      `    set tiffPath to ${JSON.stringify(tiffFile)}`,
      '    set imageData to the clipboard as «class TIFF»',
      '    set outFile to open for access (POSIX file tiffPath) with write permission',
      '    set eof outFile to 0',
      '    write imageData to outFile',
      '    close access outFile',
      '    return "tiff"',
      '  on error',
      '    return "none"',
      '  end try',
      'end try',
    ].join('\n');
    const result = await run('osascript', ['-e', script], null, { timeoutMs: 8000 });
    if (result.trim() === 'png') return imageFromFile(pngFile);
    if (result.trim() !== 'tiff') return null;
    await run('sips', ['-s', 'format', 'png', tiffFile, '--out', pngFile], null, { timeoutMs: 8000 });
    return imageFromFile(pngFile);
  } catch {
    return null;
  } finally {
    removeDir(dir);
  }
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function readWindowsClipboardImage() {
  const dir = tempDir();
  const pngFile = path.join(dir, 'clipboard.png');
  try {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$image = [System.Windows.Forms.Clipboard]::GetImage()',
      'if ($null -eq $image) { exit 2 }',
      `$image.Save(${psQuote(pngFile)}, [System.Drawing.Imaging.ImageFormat]::Png)`,
      '$image.Dispose()',
    ].join('; ');
    await run('powershell.exe', ['-NoProfile', '-STA', '-Command', script], null, { timeoutMs: 8000 });
    return imageFromFile(pngFile);
  } catch {
    return null;
  } finally {
    removeDir(dir);
  }
}

async function readLinuxClipboardImage() {
  const attempts = [
    { command: 'wl-paste', args: ['--no-newline', '--type', 'image/png'] },
    { command: 'wl-paste', args: ['--no-newline', '--type', 'image/jpeg'] },
    { command: 'xclip', args: ['-selection', 'clipboard', '-t', 'image/png', '-o'] },
    { command: 'xclip', args: ['-selection', 'clipboard', '-t', 'image/jpeg', '-o'] },
  ];
  for (const attempt of attempts) {
    try {
      const data = await runBuffer(attempt.command, attempt.args, null, { timeoutMs: 8000, maxBytes: MAX_IMAGE_BYTES + 1 });
      if (data.length > MAX_IMAGE_BYTES) continue;
      const image = imageFromBuffer(data);
      if (image) return image;
    } catch {
      // Try the next clipboard backend.
    }
  }
  return null;
}

export async function readClipboardImage() {
  if (process.platform === 'darwin') return readMacClipboardImage();
  if (process.platform === 'win32') return readWindowsClipboardImage();
  return readLinuxClipboardImage();
}
