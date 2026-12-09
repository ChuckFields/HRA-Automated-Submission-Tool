/**
 * Desktop-style window for the packaged app.
 *
 * The exe starts the local server and opens the dashboard in Edge's "app mode" (a bare window with no address
 * bar) using its own small browser profile, so we get a dedicated process. Closing that window exits the browser
 * process, which shuts the server down. As a fallback the page keeps an SSE connection open; when the last one
 * drops and nothing reconnects within a few seconds, the server exits as well.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from '../util/paths.js';

export const APP_ID = 'hra-submission-tool';

/** Pid of the browser process that owns the app window, published on /api/health for a second launch to focus. */
export const appState: { windowPid: number | null } = { windowPid: null };

export interface AppBrowser {
  exe: string;
  name: string;
}

/** Edge ships with Windows; Chrome is the fallback. Checked in the usual install locations. */
export function findAppBrowser(): AppBrowser | null {
  const pf = process.env.ProgramFiles ?? 'C:\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\Program Files (x86)';
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const candidates: AppBrowser[] = [
    { exe: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
    { exe: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
    { exe: path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
    { exe: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
    { exe: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
    { exe: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
  ];
  return candidates.find((c) => fs.existsSync(c.exe)) ?? null;
}

export interface AppWindow {
  child: ChildProcess;
  browser: AppBrowser;
  /** The throw-away profile folder this window runs from; removed once the browser exits. */
  profileDir: string;
}

const APP_PROFILE_PREFIX = 'profile-app-';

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

/**
 * Open `url` in an app-mode window. Every launch gets a fresh profile folder: Chromium hands a new launch off to
 * whichever process already holds the profile, even one that is half-way through shutting down, which would leave
 * us with a browser process we do not own (or no window at all). A unique folder makes the child process we spawn
 * the one that owns the window.
 */
export function openAppWindow(url: string, port: number, opts: { detached?: boolean } = {}): AppWindow | null {
  const browser = findAppBrowser();
  if (!browser) return null;
  const profile = path.join(paths.data, `${APP_PROFILE_PREFIX}${port}-${process.pid}-${Date.now().toString(36)}`);
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    `--app=${url}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-extensions',
    '--disable-sync',
    '--window-size=1280,900',
  ];
  // No windowsHide here: Chromium applies the startup SW_HIDE flag to its first window, which would leave the app invisible.
  const child = spawn(browser.exe, args, { stdio: 'ignore', detached: opts.detached ?? false });
  if (opts.detached) child.unref();
  return { child, browser, profileDir: profile };
}

const FOCUS_SCRIPT = String.raw`Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class HraFocus {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static int Focus(uint want) {
    int n = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != want || !IsWindowVisible(h)) return true;
      var sb = new StringBuilder(64); GetClassName(h, sb, 64);
      if (sb.ToString() != "Chrome_WidgetWin_1") return true;
      ShowWindow(h, 9);
      SetForegroundWindow(h);
      n++;
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
"@
[HraFocus]::Focus([uint32]__PID__)`;

/**
 * Bring the running instance's app window to the front. Windows only; done through PowerShell because Node has no
 * Win32 access of its own. Resolves true when at least one window was found and raised.
 */
export function focusAppWindow(browserPid: number): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const script = FOCUS_SCRIPT.replace('__PID__', String(browserPid));
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 15_000 },
      (err, stdout) => resolve(!err && Number(String(stdout).trim()) > 0),
    );
  });
}

/** The window may not exist yet while the other copy is still starting up, so try a few times. */
export async function focusAppWindowWithRetry(browserPid: number, attempts = 6, delayMs = 1000): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await focusAppWindow(browserPid)) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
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

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Open `url` in whatever the default browser is. Used when no Chromium browser is installed. */
export function openDefaultBrowser(url: string): void {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true, detached: true }).unref();
  } else {
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
  }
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
