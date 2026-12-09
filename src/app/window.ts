/**
 * Desktop-style window for the packaged app.
 *
 * The exe starts the local server and opens the dashboard in Edge's "app mode" (a bare window with no address
 * bar) from a throw-away browser profile. The window is then located by that profile folder rather than by the
 * process we spawned, because Chromium is free to hand the window to another process or to exit the launcher.
 * Closing the window shuts the server down: the browser process going away is one signal, the page's SSE
 * connection dropping is the other.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from '../util/paths.js';

export const APP_ID = 'hra-submission-tool';

/** Published on /api/health so a second launch can find and raise the window instead of starting again. */
export const appState: { windowPid: number | null; profileDir: string | null } = { windowPid: null, profileDir: null };

export interface AppBrowser {
  exe: string;
  name: string;
}

/** Edge ships with Windows; Chrome is the fallback. Checked in the usual install locations. */
export function findAppBrowsers(): AppBrowser[] {
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const candidates: AppBrowser[] = [
    { exe: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
    { exe: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
    { exe: path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
    { exe: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
    { exe: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
    { exe: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
  ];
  const found: AppBrowser[] = [];
  for (const c of candidates) {
    if (fs.existsSync(c.exe) && !found.some((f) => f.name === c.name)) found.push(c);
  }
  return found;
}

export const APP_PROFILE_PREFIX = 'profile-app-';

/** The prefix every app-window profile folder shares; used to find windows from any launch of this app. */
export function appProfilePrefix(dataDir: string = paths.data): string {
  return path.join(dataDir, APP_PROFILE_PREFIX);
}

/**
 * Remove browser profiles left behind by earlier launches. A profile still locked by a browser that is shutting
 * down is skipped and picked up next time.
 */
export function cleanupAppProfiles(keep: string | null): void {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(paths.data);
  } catch {
    return;
  }
  for (const name of entries) {
    const dir = path.join(paths.data, name);
    if (!name.startsWith(APP_PROFILE_PREFIX) || dir === keep) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      /* in use; next launch will try again */
    }
  }
}

export interface AppWindowHandle {
  pid: number;
  hwnd: string;
}

/**
 * PowerShell does the Win32 work Node cannot: list the visible top-level Chromium windows whose owning process
 * was started with a command line containing __MATCH__ (our profile folder), optionally bringing them forward.
 */
const WINDOWS_SCRIPT = String.raw`
$match = '__MATCH__'
$mode = '__MODE__'
$procs = Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -and $_.CommandLine.Contains($match) -and -not $_.CommandLine.Contains('--type=') }
$want = @{}
foreach ($p in $procs) { $want[[uint32]$p.ProcessId] = $true }
if ($want.Count -eq 0) { exit 0 }
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class HraWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static List<string> Find(HashSet<uint> pids, bool focus) {
    var found = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!pids.Contains(pid) || !IsWindowVisible(h)) return true;
      var sb = new StringBuilder(64); GetClassName(h, sb, 64);
      if (sb.ToString() != "Chrome_WidgetWin_1") return true;
      if (focus) { ShowWindow(h, 9); SetForegroundWindow(h); }
      found.Add(pid + "|" + h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$set = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($k in $want.Keys) { [void]$set.Add($k) }
[HraWin]::Find($set, ($mode -eq 'focus')) | ForEach-Object { $_ }
`;

function runWindowsScript(match: string, mode: 'list' | 'focus'): Promise<AppWindowHandle[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const script = WINDOWS_SCRIPT.replace('__MATCH__', match.replace(/'/g, "''")).replace('__MODE__', mode);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 20_000 },
      (err, stdout) => {
        if (err) return resolve([]);
        const out: AppWindowHandle[] = [];
        for (const line of String(stdout).split(/\r?\n/)) {
          const m = line.trim().match(/^(\d+)\|(\d+)$/);
          if (m) out.push({ pid: Number(m[1]), hwnd: m[2] });
        }
        resolve(out);
      },
    );
  });
}

/** Visible app windows whose browser was started from a profile folder containing `match`. */
export function findAppWindows(match: string): Promise<AppWindowHandle[]> {
  return runWindowsScript(match, 'list');
}

/** Bring those windows to the front. Resolves true when at least one was found. */
export async function focusAppWindows(match: string): Promise<boolean> {
  return (await runWindowsScript(match, 'focus')).length > 0;
}

/** The window may not exist yet while the other copy is still starting up, so try a few times. */
export async function focusAppWindowsWithRetry(match: string, attempts = 6, delayMs = 1000): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await focusAppWindows(match)) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

export interface AppWindow {
  browser: AppBrowser;
  /** The throw-away profile folder this window runs from. */
  profileDir: string;
  /** The browser process that owns the window (not necessarily the one we spawned). */
  pid: number;
  hwnd: string;
}

function spawnAppBrowser(browser: AppBrowser, url: string, profileDir: string, detached: boolean): ChildProcess {
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-extensions',
    '--disable-sync',
    '--window-size=1280,900',
  ];
  // No windowsHide here: Chromium applies the startup SW_HIDE flag to its first window, which would leave the app invisible.
  const child = spawn(browser.exe, args, { stdio: 'ignore', detached });
  if (detached) child.unref();
  return child;
}

/**
 * Open `url` in an app-mode window and wait until the window is actually on screen. Edge occasionally exits
 * straight away when launched soon after another Edge closed, so a launch that shows no window within a few
 * seconds is retried with a fresh profile, then with Chrome if installed. Resolves null when nothing worked.
 */
export async function launchAppWindow(url: string, port: number, log: (line: string) => void, opts: { detached?: boolean } = {}): Promise<AppWindow | null> {
  const browsers = findAppBrowsers();
  if (!browsers.length) return null;
  // Edge twice, then Chrome (when present) twice.
  const plan: AppBrowser[] = browsers.flatMap((b) => [b, b]).slice(0, 4);
  for (let attempt = 0; attempt < plan.length; attempt++) {
    const browser = plan[attempt];
    const profileDir = path.join(paths.data, `${APP_PROFILE_PREFIX}${port}-${process.pid}-${Date.now().toString(36)}`);
    const child = spawnAppBrowser(browser, url, profileDir, opts.detached ?? false);
    let exited = false;
    child.on('exit', () => {
      exited = true;
    });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 600));
      const wins = await findAppWindows(profileDir);
      if (wins.length) return { browser, profileDir, pid: wins[0].pid, hwnd: wins[0].hwnd };
      if (exited && Date.now() > deadline - 5500) break; // launcher gone and still no window: do not wait the full time
    }
    log(`${browser.name} did not show a window (attempt ${attempt + 1} of ${plan.length})`);
    if (!exited) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return null;
}

/** Open `url` in whatever the default browser is. Used when no Chromium browser is installed or none would start. */
export function openDefaultBrowser(url: string): void {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true, detached: true }).unref();
  } else {
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * One copy at a time. The lock file holds the owning pid; a lock whose process is gone is stale and taken over.
 * Returns the pid of the live owner when the lock is already held.
 */
export function acquireInstanceLock(): { acquired: true; release: () => void } | { acquired: false; ownerPid: number | null } {
  fs.mkdirSync(paths.data, { recursive: true });
  const file = path.join(paths.data, 'app.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      const release = (): void => {
        try {
          if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
      };
      return { acquired: true, release };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return { acquired: false, ownerPid: null };
      let ownerPid: number | null = null;
      try {
        ownerPid = Number(fs.readFileSync(file, 'utf8').trim()) || null;
      } catch {
        /* unreadable */
      }
      if (ownerPid && ownerPid !== process.pid && processAlive(ownerPid)) return { acquired: false, ownerPid };
      try {
        fs.rmSync(file, { force: true }); // stale: owner is gone
      } catch {
        return { acquired: false, ownerPid };
      }
    }
  }
  return { acquired: false, ownerPid: null };
}

/**
 * Tracks the dashboard's live connections and asks for a shutdown once none are left.
 * Armed only when the app owns its window; a dev server keeps running with no page open.
 */
class Lifecycle {
  private clients = 0;
  private armed = false;
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  /** Set by index.ts: cancels running jobs, closes the server, exits. */
  onShutdown: ((reason: string) => Promise<void>) | null = null;

  /** Start watching. If no page connects within `firstConnectMs`, assume the window never opened and quit. */
  arm(firstConnectMs = 30_000): void {
    this.armed = true;
    this.schedule(firstConnectMs, 'the app window never connected');
  }

  get clientCount(): number {
    return this.clients;
  }

  clientConnected(): void {
    this.clients += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  clientDisconnected(): void {
    this.clients = Math.max(0, this.clients - 1);
    if (this.armed && this.clients === 0) this.schedule(4000, 'the app window was closed');
  }

  private schedule(ms: number, reason: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.clients === 0) void this.shutdown(reason);
    }, ms);
  }

  async shutdown(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.onShutdown?.(reason);
  }
}

export const lifecycle = new Lifecycle();
