param(
  [Parameter(Mandatory = $true)][string]$Payload
)
$ErrorActionPreference = 'Stop'

# CRITICAL: Set Per-Monitor V2 DPI awareness BEFORE loading System.Windows.Forms or
# System.Drawing so Screen::AllScreens, Cursor::Position, CopyFromScreen, and
# SetCursorPos all operate in true physical pixels at 125%/150%/200% scaling.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class GatitaDpiBootstrap {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    public static void Enable() {
        try {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        } catch {
            // Fall back on older Windows versions.
        }
        try {
            SetProcessDPIAware();
        } catch {
            // Ignore.
        }
    }
}
"@
[GatitaDpiBootstrap]::Enable()

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($Payload)) | ConvertFrom-Json

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class GatitaInput {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, IntPtr dwExtraInfo);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    public const uint INPUT_KEYBOARD = 1;
    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public const uint LEFTDOWN = 0x0002;
    public const uint LEFTUP = 0x0004;
    public const uint RIGHTDOWN = 0x0008;
    public const uint RIGHTUP = 0x0010;
    public const uint MIDDLEDOWN = 0x0020;
    public const uint MIDDLEUP = 0x0040;
    public const uint WHEEL = 0x0800;
    public const uint HWHEEL = 0x1000;

    public static double GetMonitorScale(int x, int y) {
        try {
            var pt = new POINT { X = x, Y = y };
            IntPtr mon = MonitorFromPoint(pt, 2); // MONITOR_DEFAULTTONEAREST
            uint dx, dy;
            if (mon != IntPtr.Zero && GetDpiForMonitor(mon, 0, out dx, out dy) == 0 && dx > 0) {
                return Math.Round(dx / 96.0, 2);
            }
        } catch {
            // shcore.dll unavailable on older Windows.
        }
        return 1.0;
    }

    public static string GetForegroundTitle() {
        try {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return "";
            var sb = new StringBuilder(512);
            GetWindowText(hwnd, sb, sb.Capacity);
            return sb.ToString().Trim();
        } catch {
            return "";
        }
    }

    public static int[] GetForegroundRect() {
        try {
            IntPtr hwnd = GetForegroundWindow();
            RECT r;
            if (hwnd != IntPtr.Zero && GetWindowRect(hwnd, out r)) {
                return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
            }
        } catch {
            // Ignore.
        }
        return null;
    }

    public static void FocusHandle(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return;
        if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
        SetForegroundWindow(hwnd);
    }

    public static void Move(int x, int y) {
        SetCursorPos(x, y);
    }

    public static void MouseButton(string button, bool down) {
        uint flag;
        string b = (button ?? "left").ToLowerInvariant();
        if (b == "right") flag = down ? RIGHTDOWN : RIGHTUP;
        else if (b == "middle") flag = down ? MIDDLEDOWN : MIDDLEUP;
        else flag = down ? LEFTDOWN : LEFTUP;
        mouse_event(flag, 0, 0, 0, IntPtr.Zero);
    }

    public static void Click(string button, int count) {
        int times = Math.Max(1, Math.Min(3, count));
        for (int i = 0; i < times; i++) {
            MouseButton(button, true);
            Thread.Sleep(35);
            MouseButton(button, false);
            if (i + 1 < times) Thread.Sleep(55);
        }
    }

    private static double EaseInOutCubic(double t) {
        return t < 0.5 ? 4.0 * t * t * t : 1.0 - Math.Pow(-2.0 * t + 2.0, 3.0) / 2.0;
    }

    public static void Drag(int fromX, int fromY, int toX, int toY, int durationMs) {
        DragSmooth(fromX, fromY, toX, toY, durationMs, "left", false);
    }

    public static void DragSmooth(int fromX, int fromY, int toX, int toY, int durationMs, string button, bool preserveCursor) {
        var saved = Cursor.Position;
        try {
            SetCursorPos(fromX, fromY);
            Thread.Sleep(45);
            MouseButton(button, true);
            Thread.Sleep(45);
            int dur = Math.Max(80, Math.Min(3000, durationMs));
            int steps = Math.Max(12, Math.Min(72, dur / 14));
            int stepSleep = Math.Max(5, dur / steps);
            for (int i = 1; i <= steps; i++) {
                double k = EaseInOutCubic((double)i / steps);
                int x = (int)Math.Round(fromX + (toX - fromX) * k);
                int y = (int)Math.Round(fromY + (toY - fromY) * k);
                SetCursorPos(x, y);
                Thread.Sleep(stepSleep);
            }
            Thread.Sleep(40);
            MouseButton(button, false);
        } finally {
            if (preserveCursor) {
                Thread.Sleep(12);
                SetCursorPos(saved.X, saved.Y);
            }
        }
    }

    public static void RunGesture(int[] xs, int[] ys, int durationMs, string button, bool holdButton, bool preserveCursor) {
        if (xs == null || ys == null || xs.Length < 2 || xs.Length != ys.Length) {
            throw new ArgumentException("gesture requires at least 2 matching x/y points.");
        }
        var saved = Cursor.Position;
        try {
            SetCursorPos(xs[0], ys[0]);
            Thread.Sleep(35);
            if (holdButton) {
                MouseButton(button, true);
                Thread.Sleep(35);
            }
            int segCount = xs.Length - 1;
            double[] segLens = new double[segCount];
            double totalLen = 0.0;
            for (int i = 0; i < segCount; i++) {
                double d = Math.Sqrt(Math.Pow(xs[i + 1] - xs[i], 2) + Math.Pow(ys[i + 1] - ys[i], 2));
                segLens[i] = Math.Max(1.0, d);
                totalLen += segLens[i];
            }
            int dur = Math.Max(80, Math.Min(4000, durationMs));
            int samples = Math.Max(xs.Length, Math.Min(90, dur / 12));
            int stepSleep = Math.Max(5, dur / samples);
            for (int s = 1; s <= samples; s++) {
                double targetDist = EaseInOutCubic((double)s / samples) * totalLen;
                double accum = 0.0;
                int segIdx = segCount - 1;
                for (int j = 0; j < segCount; j++) {
                    if (accum + segLens[j] >= targetDist) {
                        segIdx = j;
                        break;
                    }
                    accum += segLens[j];
                }
                double localT = Math.Min(1.0, Math.Max(0.0, (targetDist - accum) / segLens[segIdx]));
                int x = (int)Math.Round(xs[segIdx] + (xs[segIdx + 1] - xs[segIdx]) * localT);
                int y = (int)Math.Round(ys[segIdx] + (ys[segIdx + 1] - ys[segIdx]) * localT);
                SetCursorPos(x, y);
                Thread.Sleep(stepSleep);
            }
            if (holdButton) {
                Thread.Sleep(30);
                MouseButton(button, false);
            }
        } finally {
            if (preserveCursor) {
                Thread.Sleep(12);
                SetCursorPos(saved.X, saved.Y);
            }
        }
    }

    public static void Scroll(int clicks, bool horizontal) {
        uint flag = horizontal ? HWHEEL : WHEEL;
        mouse_event(flag, 0, 0, clicks * 120, IntPtr.Zero);
    }

    private static void SendKeyInput(ushort vk, ushort scan, uint flags) {
        var inp = new INPUT {
            type = INPUT_KEYBOARD,
            u = new INPUTUNION {
                ki = new KEYBDINPUT {
                    wVk = vk,
                    wScan = scan,
                    dwFlags = flags,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero,
                }
            }
        };
        SendInput(1, new[] { inp }, Marshal.SizeOf(typeof(INPUT)));
    }

    private static bool IsExtendedKey(ushort vk) {
        return vk == 0xA3 || vk == 0xA5
            || vk == 0x5B || vk == 0x5C || vk == 0x5D
            || (vk >= 0x21 && vk <= 0x28)
            || vk == 0x2C || vk == 0x2D || vk == 0x2E
            || vk == 0x6F || vk == 0x90;
    }

    public static void TypeText(string text, int charDelayMs) {
        if (string.IsNullOrEmpty(text)) return;
        int delay = Math.Max(0, Math.Min(50, charDelayMs));
        foreach (char ch in text) {
            if (ch == '\r') continue;
            if (ch == '\n') {
                SendKeyInput(0x0D, 0, 0);
                Thread.Sleep(8);
                SendKeyInput(0x0D, 0, KEYEVENTF_KEYUP);
            } else {
                SendKeyInput(0, (ushort)ch, KEYEVENTF_UNICODE);
                SendKeyInput(0, (ushort)ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
            }
            if (delay > 0) Thread.Sleep(delay);
        }
    }

    private static ushort ResolveVk(string raw) {
        string k = (raw ?? "").Trim().ToUpperInvariant();
        switch (k) {
            case "CTRL":
            case "CONTROL":
            case "LCTRL":
                return (ushort)Keys.LControlKey;
            case "RCTRL":
                return (ushort)Keys.RControlKey;
            case "SHIFT":
            case "LSHIFT":
                return (ushort)Keys.LShiftKey;
            case "RSHIFT":
                return (ushort)Keys.RShiftKey;
            case "ALT":
            case "LALT":
            case "OPTION":
                return (ushort)Keys.LMenu;
            case "RALT":
                return (ushort)Keys.RMenu;
            case "WIN":
            case "SUPER":
            case "CMD":
            case "META":
            case "LWIN":
                return (ushort)Keys.LWin;
            case "RWIN":
                return (ushort)Keys.RWin;
            case "ENTER":
            case "RETURN":
                return (ushort)Keys.Return;
            case "ESC":
            case "ESCAPE":
                return (ushort)Keys.Escape;
            case "SPACE":
            case "SPACEBAR":
                return (ushort)Keys.Space;
            case "TAB":
                return (ushort)Keys.Tab;
            case "BACKSPACE":
            case "BS":
            case "BACK":
                return (ushort)Keys.Back;
            case "DEL":
            case "DELETE":
                return (ushort)Keys.Delete;
            case "INS":
            case "INSERT":
                return (ushort)Keys.Insert;
            case "HOME":
                return (ushort)Keys.Home;
            case "END":
                return (ushort)Keys.End;
            case "PGUP":
            case "PAGEUP":
                return (ushort)Keys.PageUp;
            case "PGDN":
            case "PAGEDOWN":
                return (ushort)Keys.PageDown;
            case "UP":
                return (ushort)Keys.Up;
            case "DOWN":
                return (ushort)Keys.Down;
            case "LEFT":
                return (ushort)Keys.Left;
            case "RIGHT":
                return (ushort)Keys.Right;
            case "PRINTSCREEN":
            case "PRTSC":
            case "SNAPSHOT":
                return (ushort)Keys.PrintScreen;
            case "CAPSLOCK":
            case "CAPS":
                return (ushort)Keys.CapsLock;
            case "NUMLOCK":
                return (ushort)Keys.NumLock;
            case "SCROLLLOCK":
                return (ushort)Keys.Scroll;
            case "PAUSE":
            case "BREAK":
                return (ushort)Keys.Pause;
            case "MENU":
            case "APPS":
                return (ushort)Keys.Apps;
            case "-":
            case "MINUS":
            case "SUBTRACT":
                return (ushort)Keys.OemMinus;
            case "=":
            case "EQUALS":
            case "PLUS":
                return (ushort)Keys.Oemplus;
            case "[":
            case "LBRACKET":
                return (ushort)Keys.OemOpenBrackets;
            case "]":
            case "RBRACKET":
                return (ushort)Keys.OemCloseBrackets;
            case "\\":
            case "BACKSLASH":
                return (ushort)Keys.OemPipe;
            case ";":
            case "SEMICOLON":
                return (ushort)Keys.OemSemicolon;
            case "'":
            case "QUOTE":
            case "APOSTROPHE":
                return (ushort)Keys.OemQuotes;
            case ",":
            case "COMMA":
                return (ushort)Keys.Oemcomma;
            case ".":
            case "PERIOD":
                return (ushort)Keys.OemPeriod;
            case "/":
            case "SLASH":
                return (ushort)Keys.OemQuestion;
            case "`":
            case "GRAVE":
            case "BACKTICK":
            case "TILDE":
                return (ushort)Keys.Oemtilde;
            case "VOLUMEUP":
                return (ushort)Keys.VolumeUp;
            case "VOLUMEDOWN":
                return (ushort)Keys.VolumeDown;
            case "MUTE":
            case "VOLUMEMUTE":
                return (ushort)Keys.VolumeMute;
            case "PLAYPAUSE":
                return (ushort)Keys.MediaPlayPause;
            case "NEXTTRACK":
                return (ushort)Keys.MediaNextTrack;
            case "PREVTRACK":
                return (ushort)Keys.MediaPreviousTrack;
        }
        if (k.Length == 1 && k[0] >= '0' && k[0] <= '9') {
            return (ushort)(Keys.D0 + (k[0] - '0'));
        }
        Keys parsed;
        if (Enum.TryParse(k, true, out parsed)) {
            return (ushort)parsed;
        }
        throw new ArgumentException("Unknown key: " + raw);
    }

    public static void KeyCombo(string combo, int holdMs) {
        string[] parts = (combo ?? "").Split('+');
        if (parts.Length == 0) throw new ArgumentException("Empty key combo.");
        var vks = new List<ushort>();
        foreach (string part in parts) {
            string p = part.Trim();
            if (p.Length == 0) continue;
            vks.Add(ResolveVk(p));
        }
        if (vks.Count == 0) throw new ArgumentException("Empty key combo.");

        int hold = Math.Max(20, Math.Min(3000, holdMs));
        for (int i = 0; i < vks.Count - 1; i++) {
            ushort vk = vks[i];
            SendKeyInput(vk, 0, IsExtendedKey(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
            Thread.Sleep(15);
        }
        ushort mainVk = vks[vks.Count - 1];
        uint mainExt = IsExtendedKey(mainVk) ? KEYEVENTF_EXTENDEDKEY : 0;
        SendKeyInput(mainVk, 0, mainExt);
        Thread.Sleep(hold);
        SendKeyInput(mainVk, 0, mainExt | KEYEVENTF_KEYUP);
        for (int i = vks.Count - 2; i >= 0; i--) {
            ushort vk = vks[i];
            uint ext = IsExtendedKey(vk) ? KEYEVENTF_EXTENDEDKEY : 0;
            Thread.Sleep(15);
            SendKeyInput(vk, 0, ext | KEYEVENTF_KEYUP);
        }
    }
}
"@ -ReferencedAssemblies System.Windows.Forms, System.Drawing

$action = [string]$json.action

function Out-Json($obj) {
  $obj | ConvertTo-Json -Compress -Depth 6
}

function Get-ActiveWindowInfo() {
  $title = [GatitaInput]::GetForegroundTitle()
  $rect = [GatitaInput]::GetForegroundRect()
  if ($rect -and $rect.Length -eq 4) {
    return @{
      title = $title
      left = $rect[0]
      top = $rect[1]
      width = $rect[2]
      height = $rect[3]
    }
  }
  return @{ title = $title }
}

function Get-MonitorsList() {
  $screens = [System.Windows.Forms.Screen]::AllScreens
  $list = @()
  for ($i = 0; $i -lt $screens.Length; $i++) {
    $s = $screens[$i]
    $cx = $s.Bounds.Left + [int]($s.Bounds.Width / 2)
    $cy = $s.Bounds.Top + [int]($s.Bounds.Height / 2)
    $scale = [GatitaInput]::GetMonitorScale($cx, $cy)
    $list += @{
      index = $i
      primary = [bool]$s.Primary
      left = $s.Bounds.Left
      top = $s.Bounds.Top
      width = $s.Bounds.Width
      height = $s.Bounds.Height
      workWidth = $s.WorkingArea.Width
      workHeight = $s.WorkingArea.Height
      scale = $scale
    }
  }
  return ,$list
}

function Col-Label([int]$index) {
  $n = $index
  $out = ''
  while ($n -ge 0) {
    $out = [char](65 + ($n % 26)) + $out
    $n = [int][Math]::Floor($n / 26) - 1
  }
  return $out
}

function Save-OptimalImage($bitmap, $outputPath) {
  $directory = Split-Path -Parent $outputPath
  if (!(Test-Path $directory)) { New-Item -ItemType Directory -Force -Path $directory | Out-Null }

  $bitmap.Save($outputPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $sizeBytes = (Get-Item $outputPath).Length
  if ($sizeBytes -le 1572864) {
    return @{ path = $outputPath; mediaType = 'image/png' }
  }

  $jpgPath = [System.IO.Path]::ChangeExtension($outputPath, '.jpg')
  $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  if ($jpegCodec) {
    $encParams = New-Object System.Drawing.Imaging.EncoderParameters 1
    $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]90)
    $bitmap.Save($jpgPath, $jpegCodec, $encParams)
    $encParams.Dispose()
    Remove-Item -LiteralPath $outputPath -Force -ErrorAction SilentlyContinue
    return @{ path = $jpgPath; mediaType = 'image/jpeg' }
  }
  return @{ path = $outputPath; mediaType = 'image/png' }
}

function Invoke-Screenshot($shot) {
  $screens = [System.Windows.Forms.Screen]::AllScreens
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

  if ($shot.crop) {
    $bounds = New-Object System.Drawing.Rectangle ([int]$shot.crop.left), ([int]$shot.crop.top), ([int]$shot.crop.width), ([int]$shot.crop.height)
  } elseif ($null -ne $shot.monitor -and [int]$shot.monitor -ge 0 -and [int]$shot.monitor -lt $screens.Length) {
    $bounds = $screens[[int]$shot.monitor].Bounds
  } elseif ($shot.fullScreen) {
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  }

  if ($bounds.Width -lt 16 -or $bounds.Height -lt 16) {
    throw "Invalid screenshot bounds: $($bounds.Width)x$($bounds.Height)"
  }

  $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $graphics.Dispose()

  $maxWidth = 1920
  if ($null -ne $shot.maxWidth -and [int]$shot.maxWidth -ge 640 -and [int]$shot.maxWidth -le 2560) {
    $maxWidth = [int]$shot.maxWidth
  }

  $targetW = $bitmap.Width
  $targetH = $bitmap.Height
  if ($bitmap.Width -gt $maxWidth) {
    $ratio = $maxWidth / $bitmap.Width
    $targetW = [int]$maxWidth
    $targetH = [Math]::Max(32, [int][Math]::Round($bitmap.Height * $ratio))
  } elseif ($shot.crop -and $bitmap.Width -lt 960) {
    $upScale = [Math]::Min(2.5, 1280.0 / $bitmap.Width)
    if ($upScale -gt 1.05) {
      $targetW = [int][Math]::Round($bitmap.Width * $upScale)
      $targetH = [int][Math]::Round($bitmap.Height * $upScale)
    }
  }

  if ($targetW -ne $bitmap.Width -or $targetH -ne $bitmap.Height) {
    $scaled = New-Object System.Drawing.Bitmap $targetW, $targetH
    $scaledGraphics = [System.Drawing.Graphics]::FromImage($scaled)
    $scaledGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $scaledGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $scaledGraphics.DrawImage($bitmap, 0, 0, $targetW, $targetH)
    $scaledGraphics.Dispose()
    $bitmap.Dispose()
    $bitmap = $scaled
  }

  $cols = 16
  if ($null -ne $shot.cols -and [int]$shot.cols -ge 4 -and [int]$shot.cols -le 26) { $cols = [int]$shot.cols }
  $rows = 10
  if ($null -ne $shot.rows -and [int]$shot.rows -ge 4 -and [int]$shot.rows -le 20) { $rows = [int]$shot.rows }
  $drawGrid = $true
  if ($null -ne $shot.grid) { $drawGrid = [bool]$shot.grid }
  $showCursor = $true
  if ($null -ne $shot.showCursor) { $showCursor = [bool]$shot.showCursor }

  $cursorPos = [System.Windows.Forms.Cursor]::Position

  if ($drawGrid -or $showCursor) {
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit

    $w = [float]$bitmap.Width
    $h = [float]$bitmap.Height

    if ($drawGrid) {
      # Precision non-occluding 0..1000 coordinate overlay (never covers buttons in the middle of the screen)
      $minorPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(24, 255, 130, 30)), 1
      $majorPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(58, 255, 115, 20)), 1
      $crossPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(115, 255, 165, 90)), 1
      $pillBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(165, 12, 14, 18))
      $rulerBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(235, 245, 245, 245))
      $cellEdgeBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(215, 255, 165, 90))
      $rulerFont = New-Object System.Drawing.Font ('Consolas', 8.0, [System.Drawing.FontStyle]::Bold)
      $edgeFont = New-Object System.Drawing.Font ('Consolas', 7.5, [System.Drawing.FontStyle]::Bold)

      for ($t = 50; $t -lt 1000; $t += 50) {
        $px = ($t / 1000.0) * $w
        $py = ($t / 1000.0) * $h
        $pen = if ($t % 100 -eq 0) { $majorPen } else { $minorPen }
        $g.DrawLine($pen, $px, 0, $px, $h)
        $g.DrawLine($pen, 0, $py, $w, $py)
      }

      for ($tx = 100; $tx -le 900; $tx += 100) {
        for ($ty = 100; $ty -le 900; $ty += 100) {
          $cx = ($tx / 1000.0) * $w
          $cy = ($ty / 1000.0) * $h
          $g.DrawLine($crossPen, [float]($cx - 4), $cy, [float]($cx + 4), $cy)
          $g.DrawLine($crossPen, $cx, [float]($cy - 4), $cx, [float]($cy + 4))
        }
      }

      # 0..1000 ruler labels along ALL 4 edges
      for ($t = 100; $t -le 900; $t += 100) {
        $tx = ($t / 1000.0) * $w
        $ty = ($t / 1000.0) * $h
        $tStr = $t.ToString()
        $tsz = $g.MeasureString($tStr, $rulerFont)
        $rw = [float]($tsz.Width + 2)
        $rh = [float]$tsz.Height
        # Top & Bottom X rulers
        $rx = [float][Math]::Max(2, [Math]::Min($w - $rw - 2, $tx - ($rw / 2)))
        $g.FillRectangle($pillBrush, $rx, [float]2, $rw, $rh)
        $g.DrawString($tStr, $rulerFont, $rulerBrush, [float]($rx + 1), [float]2)
        $g.FillRectangle($pillBrush, $rx, [float]($h - $rh - 2), $rw, $rh)
        $g.DrawString($tStr, $rulerFont, $rulerBrush, [float]($rx + 1), [float]($h - $rh - 2))
        # Left & Right Y rulers
        $ry = [float][Math]::Max(2, [Math]::Min($h - $rh - 2, $ty - ($rh / 2)))
        $g.FillRectangle($pillBrush, [float]2, $ry, $rw, $rh)
        $g.DrawString($tStr, $rulerFont, $rulerBrush, [float]3, $ry)
        $g.FillRectangle($pillBrush, [float]($w - $rw - 2), $ry, $rw, $rh)
        $g.DrawString($tStr, $rulerFont, $rulerBrush, [float]($w - $rw - 1), $ry)
      }

      # Edge-only column (A..P) and row (1..10) hints so cells stay usable without occluding content
      $cellW = $w / $cols
      $cellH = $h / $rows
      for ($c = 0; $c -lt $cols; $c++) {
        $lbl = Col-Label $c
        $sz = $g.MeasureString($lbl, $edgeFont)
        $lx = [float](($c + 0.5) * $cellW - ($sz.Width / 2))
        if ($cellW -ge ($sz.Width + 6)) {
          $g.FillRectangle($pillBrush, $lx, [float]19, [float]($sz.Width + 1), [float]$sz.Height)
          $g.DrawString($lbl, $edgeFont, $cellEdgeBrush, $lx, [float]19)
        }
      }
      for ($r = 0; $r -lt $rows; $r++) {
        $lbl = ($r + 1).ToString()
        $sz = $g.MeasureString($lbl, $edgeFont)
        $ly = [float](($r + 0.5) * $cellH - ($sz.Height / 2))
        if ($cellH -ge ($sz.Height + 6)) {
          $g.FillRectangle($pillBrush, [float]32, $ly, [float]($sz.Width + 1), [float]$sz.Height)
          $g.DrawString($lbl, $edgeFont, $cellEdgeBrush, [float]32, $ly)
        }
      }

      $minorPen.Dispose(); $majorPen.Dispose(); $crossPen.Dispose(); $pillBrush.Dispose()
      $rulerBrush.Dispose(); $cellEdgeBrush.Dispose(); $rulerFont.Dispose(); $edgeFont.Dispose()
    }

    # Last click feedback crosshair (cyan bullseye) if inside captured bounds
    if ($shot.lastClick -and $null -ne $shot.lastClick.x -and $null -ne $shot.lastClick.y) {
      $lcx = [int]$shot.lastClick.x
      $lcy = [int]$shot.lastClick.y
      if ($lcx -ge $bounds.Left -and $lcx -lt ($bounds.Left + $bounds.Width) -and $lcy -ge $bounds.Top -and $lcy -lt ($bounds.Top + $bounds.Height)) {
        $cx = (($lcx - $bounds.Left) / [float]$bounds.Width) * $w
        $cy = (($lcy - $bounds.Top) / [float]$bounds.Height) * $h
        $cyanOuter = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(220, 0, 0, 0)), 4
        $cyanInner = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(245, 0, 229, 255)), 2
        $g.DrawEllipse($cyanOuter, [float]($cx - 12), [float]($cy - 12), 24.0, 24.0)
        $g.DrawEllipse($cyanInner, [float]($cx - 12), [float]($cy - 12), 24.0, 24.0)
        $g.DrawLine($cyanInner, [float]($cx - 16), $cy, [float]($cx + 16), $cy)
        $g.DrawLine($cyanInner, $cx, [float]($cy - 16), $cx, [float]($cy + 16))
        $cyanOuter.Dispose(); $cyanInner.Dispose()
      }
    }

    if ($showCursor) {
      $drawCurX = $cursorPos.X
      $drawCurY = $cursorPos.Y
      if ($shot.virtualCursor -and $null -ne $shot.virtualCursor.x -and $null -ne $shot.virtualCursor.y) {
        $drawCurX = [int]$shot.virtualCursor.x
        $drawCurY = [int]$shot.virtualCursor.y
      }
      if ($drawCurX -ge $bounds.Left -and $drawCurX -lt ($bounds.Left + $bounds.Width) -and $drawCurY -ge $bounds.Top -and $drawCurY -lt ($bounds.Top + $bounds.Height)) {
        $sx = (($drawCurX - $bounds.Left) / [float]$bounds.Width) * $w
        $sy = (($drawCurY - $bounds.Top) / [float]$bounds.Height) * $h
        $outerPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(220, 0, 0, 0)), 4
        $innerPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(245, 255, 102, 0)), 2
        $g.DrawEllipse($outerPen, [float]($sx - 9), [float]($sy - 9), 18.0, 18.0)
        $g.DrawEllipse($innerPen, [float]($sx - 9), [float]($sy - 9), 18.0, 18.0)
        $outerPen.Dispose(); $innerPen.Dispose()
      }
    }

    $g.Dispose()
  }

  $saved = Save-OptimalImage $bitmap $shot.outputPath
  $centerScale = [GatitaInput]::GetMonitorScale(($bounds.Left + [int]($bounds.Width / 2)), ($bounds.Top + [int]($bounds.Height / 2)))

  $res = @{
    ok = $true
    platform = 'win32'
    primaryModifier = 'CTRL'
    path = $saved.path
    mediaType = $saved.mediaType
    width = $bitmap.Width
    height = $bitmap.Height
    boundsLeft = $bounds.Left
    boundsTop = $bounds.Top
    screenWidth = $bounds.Width
    screenHeight = $bounds.Height
    scale = $centerScale
    cols = $cols
    rows = $rows
    cursorX = $cursorPos.X
    cursorY = $cursorPos.Y
    activeWindow = (Get-ActiveWindowInfo)
    monitors = (Get-MonitorsList)
  }
  $bitmap.Dispose()
  return $res
}

function Get-RunningApps() {
  $fg = [GatitaInput]::GetForegroundWindow()
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and -not [string]::IsNullOrWhiteSpace($_.MainWindowTitle) }
  $out = @()
  foreach ($p in $procs) {
    $out += @{
      name = [string]$p.ProcessName
      pid = [int]$p.Id
      active = ($p.MainWindowHandle -eq $fg)
      title = [string]$p.MainWindowTitle
    }
  }
  return ,$out
}

function Focus-App([string]$appName, [bool]$launch) {
  $query = ($appName ?? '').Trim()
  if (-not $query) { throw 'focus_app requires an app name.' }
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
  $match = $procs | Where-Object { $_.ProcessName -ieq $query -or $_.MainWindowTitle -ieq $query } | Select-Object -First 1
  if (-not $match) {
    $match = $procs | Where-Object { $_.ProcessName -ilike "*$query*" -or $_.MainWindowTitle -ilike "*$query*" } | Select-Object -First 1
  }
  if (-not $match -and $launch) {
    Start-Process -FilePath $query
    Start-Sleep -Milliseconds 600
    $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
    $match = $procs | Where-Object { $_.ProcessName -ilike "*$query*" -or $_.MainWindowTitle -ilike "*$query*" } | Select-Object -First 1
  }
  if (-not $match) { throw "Application not found: $query" }
  [GatitaInput]::FocusHandle($match.MainWindowHandle)
  Start-Sleep -Milliseconds 80
  return @{ ok = $true; app = [string]$match.ProcessName; pid = [int]$match.Id; title = [string]$match.MainWindowTitle }
}

function Open-App([string]$appName, [string]$targetUrl, $appArgs) {
  $name = ($appName ?? '').Trim()
  $url = ($targetUrl ?? '').Trim()
  if (-not $name -and -not $url) { throw 'open_app requires app or url.' }
  if ($name -and $url) {
    Start-Process -FilePath $name -ArgumentList $url
  } elseif ($name) {
    Start-Process -FilePath $name
  } else {
    Start-Process -FilePath $url
  }
  Start-Sleep -Milliseconds 400
  return @{ ok = $true; app = $(if ($name) { $name } else { $url }) }
}

function Invoke-SingleStep($step) {
  if ($null -ne $step.delayMs -and [int]$step.delayMs -gt 0) {
    Start-Sleep -Milliseconds ([Math]::Min(15000, [int]$step.delayMs))
  }
  $act = [string]$step.action
  switch ($act) {
    'move' {
      [GatitaInput]::Move([int]$step.x, [int]$step.y)
    }
    'click' {
      $savedPos = [System.Windows.Forms.Cursor]::Position
      try {
        if ($null -ne $step.x -and $null -ne $step.y) {
          [GatitaInput]::Move([int]$step.x, [int]$step.y)
          Start-Sleep -Milliseconds 45
        }
        $btn = if ($step.button) { [string]$step.button } else { 'left' }
        $cnt = if ($null -ne $step.count) { [int]$step.count } elseif ($step.doubleClick) { 2 } else { 1 }
        [GatitaInput]::Click($btn, $cnt)
      } finally {
        if ([bool]$step.preserveCursor) {
          Start-Sleep -Milliseconds 12
          [GatitaInput]::Move($savedPos.X, $savedPos.Y)
        }
      }
    }
    'mouse_down' {
      if ($null -ne $step.x -and $null -ne $step.y) {
        [GatitaInput]::Move([int]$step.x, [int]$step.y)
        Start-Sleep -Milliseconds 40
      }
      $btn = if ($step.button) { [string]$step.button } else { 'left' }
      [GatitaInput]::MouseButton($btn, $true)
    }
    'mouse_up' {
      if ($null -ne $step.x -and $null -ne $step.y) {
        [GatitaInput]::Move([int]$step.x, [int]$step.y)
        Start-Sleep -Milliseconds 40
      }
      $btn = if ($step.button) { [string]$step.button } else { 'left' }
      [GatitaInput]::MouseButton($btn, $false)
    }
    'drag' {
      $dur = if ($null -ne $step.durationMs) { [int]$step.durationMs } else { 320 }
      $btn = if ($step.button) { [string]$step.button } else { 'left' }
      [GatitaInput]::DragSmooth([int]$step.fromX, [int]$step.fromY, [int]$step.toX, [int]$step.toY, $dur, $btn, [bool]$step.preserveCursor)
    }
    'gesture' {
      $pts = @($step.points)
      [int[]]$xs = $pts | ForEach-Object { [int]$_.x }
      [int[]]$ys = $pts | ForEach-Object { [int]$_.y }
      $dur = if ($null -ne $step.durationMs) { [int]$step.durationMs } else { 420 }
      $btn = if ($step.button) { [string]$step.button } else { 'left' }
      $holdBtn = if ($null -ne $step.holdButton) { [bool]$step.holdButton } else { $true }
      [GatitaInput]::RunGesture($xs, $ys, $dur, $btn, $holdBtn, [bool]$step.preserveCursor)
    }
    'scroll' {
      $savedPos = [System.Windows.Forms.Cursor]::Position
      try {
        if ($null -ne $step.x -and $null -ne $step.y) {
          [GatitaInput]::Move([int]$step.x, [int]$step.y)
          Start-Sleep -Milliseconds 35
        }
        [GatitaInput]::Scroll([int]$step.clicks, [bool]$step.horizontal)
      } finally {
        if ([bool]$step.preserveCursor) {
          Start-Sleep -Milliseconds 12
          [GatitaInput]::Move($savedPos.X, $savedPos.Y)
        }
      }
    }
    'type' {
      $cd = if ($null -ne $step.charDelayMs) { [int]$step.charDelayMs } else { 6 }
      [GatitaInput]::TypeText([string]$step.text, $cd)
    }
    'key' {
      $hold = if ($null -ne $step.holdMs) { [int]$step.holdMs } else { 35 }
      [GatitaInput]::KeyCombo([string]$step.keys, $hold)
    }
    'wait' {
      $ms = [Math]::Max(10, [Math]::Min(15000, [int]$step.ms))
      Start-Sleep -Milliseconds $ms
    }
    default {
      throw "Unknown sequence step action: $act"
    }
  }
  if ($null -ne $step.afterMs -and [int]$step.afterMs -gt 0) {
    Start-Sleep -Milliseconds ([Math]::Min(15000, [int]$step.afterMs))
  }
}

try {
  switch ($action) {
    'info' {
      $primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $virtual = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $pos = [System.Windows.Forms.Cursor]::Position
      Out-Json @{
        ok = $true
        platform = 'win32'
        primaryModifier = 'CTRL'
        primaryBounds = @{ left = $primary.Left; top = $primary.Top; width = $primary.Width; height = $primary.Height }
        virtualBounds = @{ left = $virtual.Left; top = $virtual.Top; width = $virtual.Width; height = $virtual.Height }
        monitors = (Get-MonitorsList)
        cursorX = $pos.X
        cursorY = $pos.Y
        scale = [GatitaInput]::GetMonitorScale(($primary.Left + [int]($primary.Width / 2)), ($primary.Top + [int]($primary.Height / 2)))
        activeWindow = (Get-ActiveWindowInfo)
      }
    }
    'screenshot' {
      $res = Invoke-Screenshot $json
      Out-Json $res
    }
    'list_apps' {
      Out-Json @{ ok = $true; apps = (Get-RunningApps) }
    }
    'focus_app' {
      Out-Json (Focus-App ([string]$json.app) ([bool]$json.launch))
    }
    'open_app' {
      Out-Json (Open-App ([string]$json.app) ([string]$json.url) $json.args)
    }
    'move' {
      [GatitaInput]::Move([int]$json.x, [int]$json.y)
      Out-Json @{ ok = $true; x = [int]$json.x; y = [int]$json.y }
    }
    'click' {
      $savedPos = [System.Windows.Forms.Cursor]::Position
      $button = if ($json.button) { [string]$json.button } else { 'left' }
      $count = if ($null -ne $json.count) { [int]$json.count } elseif ($json.doubleClick) { 2 } else { 1 }
      $clickX = $savedPos.X
      $clickY = $savedPos.Y
      try {
        if ($null -ne $json.x -and $null -ne $json.y) {
          $clickX = [int]$json.x
          $clickY = [int]$json.y
          [GatitaInput]::Move($clickX, $clickY)
          Start-Sleep -Milliseconds 45
        }
        [GatitaInput]::Click($button, $count)
      } finally {
        if ([bool]$json.preserveCursor) {
          Start-Sleep -Milliseconds 12
          [GatitaInput]::Move($savedPos.X, $savedPos.Y)
        }
      }
      Out-Json @{ ok = $true; button = $button; count = $count; x = $clickX; y = $clickY }
    }
    'scroll' {
      $savedPos = [System.Windows.Forms.Cursor]::Position
      try {
        if ($null -ne $json.x -and $null -ne $json.y) {
          [GatitaInput]::Move([int]$json.x, [int]$json.y)
          Start-Sleep -Milliseconds 35
        }
        [GatitaInput]::Scroll([int]$json.clicks, [bool]$json.horizontal)
      } finally {
        if ([bool]$json.preserveCursor) {
          Start-Sleep -Milliseconds 12
          [GatitaInput]::Move($savedPos.X, $savedPos.Y)
        }
      }
      Out-Json @{ ok = $true; clicks = [int]$json.clicks; horizontal = [bool]$json.horizontal }
    }
    'type' {
      $cd = if ($null -ne $json.charDelayMs) { [int]$json.charDelayMs } else { 6 }
      [GatitaInput]::TypeText([string]$json.text, $cd)
      Out-Json @{ ok = $true; characters = ([string]$json.text).Length }
    }
    'key' {
      $hold = if ($null -ne $json.holdMs) { [int]$json.holdMs } else { 35 }
      [GatitaInput]::KeyCombo([string]$json.keys, $hold)
      Out-Json @{ ok = $true; keys = [string]$json.keys }
    }
    'drag' {
      $dur = if ($null -ne $json.durationMs) { [int]$json.durationMs } else { 320 }
      $button = if ($json.button) { [string]$json.button } else { 'left' }
      [GatitaInput]::DragSmooth([int]$json.fromX, [int]$json.fromY, [int]$json.toX, [int]$json.toY, $dur, $button, [bool]$json.preserveCursor)
      Out-Json @{ ok = $true; fromX = [int]$json.fromX; fromY = [int]$json.fromY; toX = [int]$json.toX; toY = [int]$json.toY }
    }
    'gesture' {
      $pts = @($json.points)
      [int[]]$xs = $pts | ForEach-Object { [int]$_.x }
      [int[]]$ys = $pts | ForEach-Object { [int]$_.y }
      $dur = if ($null -ne $json.durationMs) { [int]$json.durationMs } else { 420 }
      $button = if ($json.button) { [string]$json.button } else { 'left' }
      $holdBtn = if ($null -ne $json.holdButton) { [bool]$json.holdButton } else { $true }
      [GatitaInput]::RunGesture($xs, $ys, $dur, $button, $holdBtn, [bool]$json.preserveCursor)
      Out-Json @{ ok = $true; points = $pts.Length }
    }
    'wait' {
      $ms = [Math]::Max(10, [Math]::Min(15000, [int]$json.ms))
      Start-Sleep -Milliseconds $ms
      Out-Json @{ ok = $true; waitedMs = $ms }
    }
    'sequence' {
      $steps = @($json.steps)
      $completed = 0
      foreach ($s in $steps) {
        Invoke-SingleStep $s
        $completed += 1
      }
      $shotOut = $null
      if ($json.screenshotAfter) {
        $delayAfter = if ($null -ne $json.screenshotDelayMs) { [Math]::Max(0, [Math]::Min(5000, [int]$json.screenshotDelayMs)) } else { 250 }
        if ($delayAfter -gt 0) { Start-Sleep -Milliseconds $delayAfter }
        $shotOut = Invoke-Screenshot $json.screenshotAfter
      }
      Out-Json @{
        ok = $true
        completedSteps = $completed
        screenshot = $shotOut
      }
    }
    'cursor' {
      $position = [System.Windows.Forms.Cursor]::Position
      $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      Out-Json @{ ok = $true; x = $position.X; y = $position.Y; screenWidth = $bounds.Width; screenHeight = $bounds.Height }
    }
    default {
      throw "Unknown action: $action"
    }
  }
} catch {
  Out-Json @{ ok = $false; error = $_.Exception.Message }
  exit 1
}
