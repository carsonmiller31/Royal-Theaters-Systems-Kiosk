// Fast receipt printing: render the receipt HTML to a picture ourselves and send
// it to the printer as raw ESC/POS, skipping Chromium's print pipeline and the
// Windows driver's rasterizer. Those two take several seconds per receipt; this
// path takes a few hundred milliseconds. Same file in systems-kiosk and pos-kiosk.
//
// Only runs on Windows. Anything that goes wrong throws, and main.js falls back to
// the old driver print, so a bad fast print costs time, never the receipt.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// AURES ODP333: 80 mm paper, 72 mm printable at 203 dpi = 576 dots.
const DOTS_WIDE = 576;
// 72 mm in CSS pixels (96 per inch): the width the driver path lays receipts out at.
const CSS_WIDE = 272;
// Below this grey level a dot prints. 160 keeps #666 text and light anti-aliasing.
const INK_THRESHOLD = 160;
// Rows per GS v 0 command. Small bands stay inside every printer's buffer.
const BAND_ROWS = 256;
const MAX_ROWS = 20000; // ~2.5 m of paper; anything longer is a broken page
const RENDER_TIMEOUT_MS = 8000;
const SEND_TIMEOUT_MS = 8000;

// ---------------------------------------------------------------- picture -> dots

// BGRA or RGBA pixels (alpha composited onto white paper) -> rows of packed bits,
// 1 = burn a dot. Blue and red are weighted the same, so byte order doesn't matter.
function toMonochrome(pixels, width, height, threshold = INK_THRESHOLD) {
  const bytesPerRow = Math.ceil(width / 8);
  const bits = Buffer.alloc(bytesPerRow * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = pixels[i + 3] / 255;
      const grey = ((pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) / 4) * a + 255 * (1 - a);
      if (grey < threshold) bits[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { bits, bytesPerRow, rows: height };
}

// Drop blank paper below the last printed dot, keeping a small margin.
function trimBottom({ bits, bytesPerRow, rows }, margin = 16) {
  let last = rows - 1;
  outer: for (; last >= 0; last--) {
    for (let b = 0; b < bytesPerRow; b++) if (bits[last * bytesPerRow + b]) break outer;
  }
  const keep = Math.min(rows, Math.max(1, last + 1 + margin));
  return { bits: bits.subarray(0, keep * bytesPerRow), bytesPerRow, rows: keep };
}

// ESC @ (reset), the picture in GS v 0 bands, then GS V A 0 (feed to the cutter and cut).
function buildEscPos({ bits, bytesPerRow, rows }) {
  const parts = [Buffer.from([0x1b, 0x40])];
  for (let y = 0; y < rows; y += BAND_ROWS) {
    const n = Math.min(BAND_ROWS, rows - y);
    parts.push(Buffer.from([0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, n & 0xff, n >> 8]));
    parts.push(bits.subarray(y * bytesPerRow, (y + n) * bytesPerRow));
  }
  parts.push(Buffer.from([0x1d, 0x56, 0x41, 0x00]));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- Windows spooler

// A PowerShell process that stays up, compiles a tiny winspool wrapper once, then
// sends each job it is handed on stdin as a RAW document to the default printer.
// Starting PowerShell per receipt would cost a second each time.
const SPOOLER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class RoyalRawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO { public string pDocName; public string pOutputFile; public string pDataType; }
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int StartDocPrinter(IntPtr h, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr h, byte[] buf, int count, out int written);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetDefaultPrinter(StringBuilder name, ref int size);
  static Exception Fail(string what) { return new Exception(what + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message); }
  public static string DefaultPrinter() {
    int size = 512; var sb = new StringBuilder(size);
    if (!GetDefaultPrinter(sb, ref size)) throw Fail("No default printer");
    return sb.ToString();
  }
  public static string Send(string printer, byte[] data) {
    if (String.IsNullOrEmpty(printer)) printer = DefaultPrinter();
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw Fail("OpenPrinter " + printer);
    try {
      var di = new DOCINFO { pDocName = "Royal Theaters receipt", pDataType = "RAW" };
      if (StartDocPrinter(h, 1, di) == 0) throw Fail("StartDocPrinter");
      try {
        if (!StartPagePrinter(h)) throw Fail("StartPagePrinter");
        int written;
        if (!WritePrinter(h, data, data.Length, out written)) throw Fail("WritePrinter");
        if (written != data.Length) throw new Exception("WritePrinter wrote " + written + " of " + data.Length);
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
    return printer;
  }
}
'@
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $job = $line | ConvertFrom-Json
    $name = [RoyalRawPrint]::Send([string]$job.printer, [Convert]::FromBase64String($job.data))
    [Console]::Out.WriteLine('OK ' + $job.id + ' ' + $name)
  } catch {
    [Console]::Out.WriteLine('ERR ' + $job.id + ' ' + ($_.Exception.Message -replace '\s+', ' '))
  }
  [Console]::Out.Flush()
}
`;

// The job was handed to the spooler and we never heard back: it may be on paper
// already, so the caller must not print it again another way.
function maybePrinted(error) {
  error.maybePrinted = true;
  return error;
}

class RawSpooler {
  constructor(log) {
    this.log = log;
    this.proc = null;
    this.ready = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  start() {
    if (this.ready) return this.ready;
    // A plain script file, not -EncodedCommand: antivirus treats encoded commands as suspect.
    // Written fresh on every start so it always matches this build. The BOM keeps
    // Windows PowerShell 5.1 reading it as UTF-8.
    const scriptPath = path.join(require('electron').app.getPath('userData'), 'raw-print.ps1');
    fs.writeFileSync(scriptPath, '\ufeff' + SPOOLER_SCRIPT, 'utf8');
    const proc = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    let buffered = '';
    let onReady;
    let onFail;
    this.ready = new Promise((resolve, reject) => { onReady = resolve; onFail = reject; });
    this.ready.catch(() => {}); // a failed start is reported to whoever awaits a job
    const startTimer = setTimeout(() => onFail(new Error('Printer helper did not start')), 20000);

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffered += chunk;
      let nl;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (line === 'READY') { clearTimeout(startTimer); onReady(); continue; }
        const m = /^(OK|ERR) (\d+) ?(.*)$/.exec(line);
        const job = m && this.pending.get(Number(m[2]));
        if (!job) continue;
        this.pending.delete(Number(m[2]));
        clearTimeout(job.timer);
        if (m[1] === 'OK') job.resolve(m[3]);
        else job.reject(new Error(m[3] || 'Raw print failed'));
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => this.log('[fast-print] helper stderr:', String(d).trim()));
    const dead = (why) => {
      clearTimeout(startTimer);
      onFail(new Error(why));
      for (const job of this.pending.values()) { clearTimeout(job.timer); job.reject(maybePrinted(new Error(why))); }
      this.pending.clear();
      if (this.proc === proc) { this.proc = null; this.ready = null; } // next job restarts it
    };
    proc.on('error', (err) => dead(`Printer helper failed: ${err.message}`));
    proc.on('exit', (code) => dead(`Printer helper exited (${code})`));
    return this.ready;
  }

  async send(data, printer = '') {
    await this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(maybePrinted(new Error('Raw print timed out')));
      }, SEND_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ id, printer, data: data.toString('base64') }) + '\n');
    });
  }

  stop() {
    if (this.proc) this.proc.kill();
    this.proc = null;
    this.ready = null;
  }
}

// ---------------------------------------------------------------- HTML -> picture

class ReceiptRenderer {
  constructor(BrowserWindow, webPreferences) {
    this.BrowserWindow = BrowserWindow;
    this.webPreferences = webPreferences;
    this.win = null;
    this.ready = null;
  }

  // One hidden offscreen window, reused for every receipt. Creating a window per
  // receipt was a large part of the old delay.
  start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const win = new this.BrowserWindow({
        show: false,
        width: CSS_WIDE,
        height: 200,
        useContentSize: true,
        webPreferences: { ...this.webPreferences, offscreen: true, javascript: false }
      });
      win.webContents.on('will-navigate', (e) => e.preventDefault());
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.on('closed', () => { if (this.win === win) { this.win = null; this.ready = null; } });
      await win.loadURL('about:blank');
      const dbg = win.webContents.debugger;
      dbg.attach('1.3');
      // Lay out exactly like the paper: 72 mm wide, print styles, no screen scaling.
      await dbg.sendCommand('Emulation.setEmulatedMedia', { media: 'print' });
      await dbg.sendCommand('Emulation.setDeviceMetricsOverride',
        { width: CSS_WIDE, height: 1, deviceScaleFactor: 1, mobile: false });
      this.win = win;
      return win;
    })();
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }

  async render(pageHtml) {
    const win = await this.start();
    const dbg = win.webContents.debugger;
    await win.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(pageHtml)}`);
    const metrics = await dbg.sendCommand('Page.getLayoutMetrics');
    const size = metrics.cssContentSize || metrics.contentSize;
    // Wider receipts shrink to fit, as the driver path's fit-to-page did.
    const cssWidth = Math.max(CSS_WIDE, Math.ceil(size.width));
    const scale = DOTS_WIDE / cssWidth;
    const cssHeight = Math.min(Math.ceil(size.height), Math.floor(MAX_ROWS / scale));
    const shot = await dbg.sendCommand('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: cssWidth, height: cssHeight, scale }
    });
    let image = require('electron').nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
    if (image.getSize().width !== DOTS_WIDE) image = image.resize({ width: DOTS_WIDE, quality: 'best' });
    const { width, height } = image.getSize();
    return { pixels: image.toBitmap(), width, height };
  }

  stop() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    this.ready = null;
  }
}

// ---------------------------------------------------------------- the printer

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms); })
  ]).finally(() => clearTimeout(timer));
}

function createFastPrinter({ BrowserWindow, webPreferences = {}, log = console.log }) {
  const renderer = new ReceiptRenderer(BrowserWindow, webPreferences);
  const spooler = new RawSpooler(log);
  let queue = Promise.resolve();

  async function printNow(pageHtml) {
    const t0 = Date.now();
    let picture;
    try {
      picture = await withTimeout(renderer.render(pageHtml), RENDER_TIMEOUT_MS, 'Receipt render');
    } catch (err) {
      renderer.stop(); // start clean next time rather than reuse a stuck window
      throw err;
    }
    const t1 = Date.now();
    const dots = trimBottom(toMonochrome(picture.pixels, picture.width, picture.height));
    const printer = await spooler.send(buildEscPos(dots));
    log(`[fast-print] ${dots.rows} rows to "${printer}": render ${t1 - t0} ms, send ${Date.now() - t1} ms`);
  }

  return {
    supported: process.platform === 'win32',
    // Warm both halves up front so the first receipt is as fast as the rest.
    warmUp() {
      renderer.start().catch((e) => log('[fast-print] renderer warm-up failed:', e.message));
      Promise.resolve().then(() => spooler.start())
        .catch((e) => log('[fast-print] helper warm-up failed:', e.message));
    },
    // One receipt at a time: they share the window and the paper.
    print(pageHtml) {
      const job = queue.then(() => printNow(pageHtml));
      queue = job.catch(() => {});
      return job;
    },
    stop() {
      renderer.stop();
      spooler.stop();
    }
  };
}

module.exports = { createFastPrinter, ReceiptRenderer, toMonochrome, trimBottom, buildEscPos, DOTS_WIDE, CSS_WIDE };
