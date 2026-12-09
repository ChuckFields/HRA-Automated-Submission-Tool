import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import Fastify from 'fastify';
import { db } from './db/db.js';
import { failStaleJobs } from './db/repo.js';
import { runner } from './jobs/runner.js';
import { fetchEobsJob } from './jobs/fetchEobs.js';
import { syncSummitJob } from './jobs/syncSummit.js';
import { prefillJob } from './jobs/prefill.js';
import { exploreJob } from './jobs/explore.js';
import { DATA_DIR, IS_SEA } from './util/paths.js';
import { registerApi } from './routes/api.js';
import { getAsset } from './web/assets.js';
import {
  APP_ID,
  acquireInstanceLock,
  appProfilePrefix,
  appState,
  cleanupAppProfiles,
  focusAppWindowsWithRetry,
  launchAppWindow,
  lifecycle,
  openDefaultBrowser,
  processAlive,
  type AppWindow,
} from './app/window.js';

const DEFAULT_PORT = 3210;

/**
 * The packaged exe behaves like a desktop app: it opens its own window and quits when that window closes.
 * HRA_APP_WINDOW=1 gives the dev server the same behaviour; HRA_NO_OPEN=1 turns it off.
 */
const OWNS_WINDOW = (IS_SEA || process.env.HRA_APP_WINDOW === '1') && process.env.HRA_NO_OPEN !== '1';

/** The exe has no console window, so keep a log file in the data folder for troubleshooting. */
function setupFileLog(): void {
  if (!IS_SEA) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = path.join(DATA_DIR, 'server.log');
    try {
      if (fs.statSync(file).size > 2_000_000) fs.rmSync(file);
    } catch {
      /* no log yet */
    }
    const format = (a: unknown): string => (a instanceof Error ? a.stack ?? a.message : typeof a === 'string' ? a : JSON.stringify(a));
    const write = (level: string, args: unknown[]): void => {
      try {
        fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${args.map(format).join(' ')}\n`);
      } catch {
        /* ignore */
      }
    };
    const origLog = console.log.bind(console);
    const origErr = console.error.bind(console);
    console.log = (...a: unknown[]) => {
      write('INFO', a);
      try {
        origLog(...a);
      } catch {
        /* no console */
      }
    };
    console.error = (...a: unknown[]) => {
      write('ERROR', a);
      try {
        origErr(...a);
      } catch {
        /* no console */
      }
    };
  } catch {
    /* logging is best effort */
  }
}

function portFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function freePort(start: number): Promise<number> {
  for (let p = start; p < start + 20; p++) {
    if (await portFree(p)) return p;
  }
  throw new Error('No free port found');
}

interface RunningInstance {
  url: string;
  dataDir: string;
}

/** If another copy of this app already owns `port`, describe it so we can hand over to it instead of starting again. */
async function runningInstance(port: number): Promise<RunningInstance | null> {
  try {
    const url = `http://127.0.0.1:${port}`;
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const body = (await res.json()) as { app?: string; data_dir?: string };
    return body.app === APP_ID ? { url, dataDir: body.data_dir ?? DATA_DIR } : null;
  } catch {
    return null;
  }
}

/**
 * Hand over to the copy that is already running (or still starting): raise its window, or open one if it has none.
 * Gives up early when `ownerPid` (the lock holder) exits, which is what happens right after its window was closed.
 */
async function handOverToRunningInstance(port: number, waitMs: number, ownerPid: number | null = null): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  let existing = await runningInstance(port);
  while (!existing && Date.now() < deadline) {
    if (ownerPid && !processAlive(ownerPid)) break;
    await new Promise((r) => setTimeout(r, 250));
    existing = await runningInstance(port);
  }
  if (!existing) return false;
  // Any window from any launch of this app qualifies; they all live under the same profile prefix.
  const focused = await focusAppWindowsWithRetry(appProfilePrefix(existing.dataDir));
  console.log(`Already running at ${existing.url}; ${focused ? 'brought its window to the front' : 'it has no window, opening one'}`);
  if (!focused) {
    const win = await launchAppWindow(existing.url, port, console.log, { detached: true });
    if (!win) openDefaultBrowser(existing.url);
  }
  return true;
}

async function main(): Promise<void> {
  setupFileLog();
  const t0 = Date.now();
  const since = (): string => `+${Date.now() - t0}ms`;
  const wantedPort = Number(process.env.PORT) || DEFAULT_PORT;
  if (OWNS_WINDOW) console.log(`Starting (pid ${process.pid})`);

  let releaseLock: (() => void) | null = null;
  if (OWNS_WINDOW) {
    const lock = acquireInstanceLock();
    if (!lock.acquired) {
      // Another copy owns the lock. It may still be starting, so give it time to come up before giving up on it.
      console.log(`Lock held by pid ${lock.ownerPid ?? '?'}; waiting for that copy to answer (${since()})`);
      if (await handOverToRunningInstance(wantedPort, 15_000, lock.ownerPid)) return;
      console.log(`That copy is gone or not answering; starting anyway (${since()})`);
      const retry = acquireInstanceLock();
      if (retry.acquired) {
        releaseLock = retry.release;
        process.on('exit', releaseLock);
      }
    } else {
      releaseLock = lock.release;
      process.on('exit', releaseLock);
      console.log(`Lock acquired (${since()})`);
    }
    if (!(await portFree(wantedPort))) {
      console.log(`Port ${wantedPort} is busy (${since()})`);
      if (await handOverToRunningInstance(wantedPort, 0)) {
        releaseLock?.();
        return;
      }
      // Most likely the previous copy is still letting go of the port; give it a moment before taking the next one.
      const until = Date.now() + 5000;
      while (Date.now() < until && !(await portFree(wantedPort))) await new Promise((r) => setTimeout(r, 250));
    }
  }

  db();
  failStaleJobs();

  runner.register('fetch_eobs', fetchEobsJob);
  runner.register('sync_summit', syncSummitJob);
  runner.register('prefill', prefillJob);
  if (!IS_SEA) runner.register('explore', exploreJob);
  runner.register('noop', async (job) => {
    for (let i = 1; i <= 5; i++) {
      job.log(`Test job step ${i}/5`);
      job.progress({ step: i, of: 5 });
      await new Promise((r) => setTimeout(r, 400));
    }
    return 'Test job finished';
  });

  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  await registerApi(app);

  app.get('/', async (_req, reply) => {
    const a = getAsset('index.html')!;
    return reply.type(a.type).send(a.body);
  });
  app.get<{ Params: { file: string } }>('/:file', async (req, reply) => {
    const a = getAsset(req.params.file);
    if (!a) return reply.code(404).send('not found');
    return reply.type(a.type).header('Cache-Control', 'no-cache').send(a.body);
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode ?? (err.name === 'ZodError' ? 400 : 500);
    reply.code(status).send({ error: err.message });
  });

  const port = await freePort(wantedPort);
  await app.listen({ port, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${port}`;
  console.log(`2026 HRA Automated Submission Tool running at ${url}${OWNS_WINDOW ? ` (${since()})` : ''}`);
  console.log(`Data folder: ${DATA_DIR}`);

  if (!OWNS_WINDOW) {
    if (process.env.HRA_OPEN_BROWSER === '1') openDefaultBrowser(url);
    return;
  }

  let win: AppWindow | null = null;
  let watch: NodeJS.Timeout | null = null;
  lifecycle.onShutdown = async (reason) => {
    console.log(`Shutting down: ${reason}`);
    // Let a relaunch proceed straight away; everything below is cleanup.
    releaseLock?.();
    releaseLock = null;
    if (watch) clearInterval(watch);
    setTimeout(() => process.exit(0), 8000).unref();
    const id = runner.currentJobId();
    if (id !== null) await runner.cancel(id).catch(() => undefined);
    if (win && processAlive(win.pid)) {
      try {
        process.kill(win.pid);
      } catch {
        /* already gone */
      }
    }
    // Closing waits for open keep-alive connections; do not let that hold the exit up.
    await Promise.race([app.close().catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
    cleanupAppProfiles(null);
    process.exit(0);
  };

  // Arm first: if the window never connects, the server still exits instead of lingering invisibly.
  lifecycle.arm(45_000);
  win = await launchAppWindow(url, port, console.log);
  if (win) {
    appState.windowPid = win.pid;
    appState.profileDir = win.profileDir;
    console.log(`Opened the dashboard in a ${win.browser.name} app window (browser pid ${win.pid}, ${since()})`);
    cleanupAppProfiles(win.profileDir);
    const pid = win.pid;
    watch = setInterval(() => {
      if (!processAlive(pid)) {
        if (watch) clearInterval(watch);
        void lifecycle.shutdown('the app window was closed');
      }
    }, 1000);
  } else {
    console.log('No browser would open an app window; opening the default browser instead');
    openDefaultBrowser(url);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
