import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config.js';
import { readHealthFile, updateHealthAfterCycle } from './health.js';
import { readLockFile } from './lock.js';
import { createLogger, type LogLevel } from './logger.js';
import { GIT_BLOCK_TIMEOUT_MS, runSyncCycle, type SyncResult } from './sync.js';

// A cycle runs pull and push, each of which may run into the git block timeout.
export const SYNC_NOW_TIMEOUT_MS = 2 * GIT_BLOCK_TIMEOUT_MS;

export interface SyncNowResult {
  /** Whether the running service ran the cycle or it ran in this process. */
  via: 'daemon' | 'direct';
  /** `pending`: the service was triggered but did not finish its cycle before the timeout. */
  status: SyncResult['status'] | 'pending';
  filesChanged?: number;
  error?: string;
}

export interface SyncNowOptions {
  /** Allow interactive conflict resolution (onConflict: ask) when syncing directly in a TTY. */
  interactive?: boolean;
  gitBinary?: string;
  gitEnv?: Record<string, string>;
  logLevel?: LogLevel;
  /** Echo log lines of a direct sync to stdout. */
  logToConsole?: boolean;
  timeoutMs?: number;
  pollMs?: number;
}

/**
 * Asks the running daemon to sync now and waits until its health file reports
 * a new cycle, so manual syncs never overlap with the daemon's own cycles.
 * Returns null if no daemon is running or it doesn't advertise a sync signal;
 * the caller should then sync directly.
 */
export async function syncViaDaemon(
  dirPath: string,
  timeoutMs: number,
  pollMs = 500,
): Promise<SyncNowResult | null> {
  const lockData = await readLockFile(dirPath);
  if (lockData?.syncSignal === undefined) return null;

  const previousLastSyncAt = (await readHealthFile(dirPath))?.lastSyncAt ?? null;
  try {
    process.kill(lockData.pid, lockData.syncSignal);
  } catch {
    return null; // stale lock – daemon is gone
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await readHealthFile(dirPath);
    if (data !== null && data.lastSyncAt !== previousLastSyncAt) {
      return { via: 'daemon', status: data.lastSyncResult ?? 'pending' };
    }
    await sleep(pollMs);
  }
  return { via: 'daemon', status: 'pending' };
}

/**
 * Runs one sync cycle for dirPath now: through the running daemon if there is
 * one, otherwise in this process (without taking the lock, like a GUI sync).
 */
export async function syncNow(
  dirPath: string,
  options: SyncNowOptions = {},
): Promise<SyncNowResult> {
  const viaDaemon = await syncViaDaemon(
    dirPath,
    options.timeoutMs ?? SYNC_NOW_TIMEOUT_MS,
    options.pollMs,
  );
  if (viaDaemon !== null) return viaDaemon;

  const config = await loadConfig(dirPath);
  const logger = createLogger({
    level: options.logLevel ?? 'info',
    logDir: join(dirPath, '.syncthis', 'logs'),
    console: options.logToConsole ?? false,
  });
  const result = await runSyncCycle(dirPath, config, logger, {
    forceNonInteractive: !options.interactive,
    gitBinary: options.gitBinary,
    gitEnv: options.gitEnv,
  });
  await updateHealthAfterCycle(dirPath, result, new Date().toISOString());

  return {
    via: 'direct',
    status: result.status,
    ...(result.filesChanged !== undefined && { filesChanged: result.filesChanged }),
    ...(result.error !== undefined && { error: result.error }),
  };
}
