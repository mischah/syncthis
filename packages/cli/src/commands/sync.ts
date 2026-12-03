import { access } from 'node:fs/promises';
import { getPlatform } from '../daemon/platform.js';
import { type BatchData, printJson, printJsonError, type SyncNowData } from '../json-output.js';
import { summarizeGitError } from '../sync.js';
import { SYNC_NOW_TIMEOUT_MS, type SyncNowResult, syncNow } from '../sync-now.js';
import { type BatchResult, printBatchSummary } from './daemon.js';

export interface SyncFlags {
  path: string;
  all?: boolean;
  json?: boolean;
}

const FAILED_STATUSES: ReadonlySet<SyncNowResult['status']> = new Set([
  'conflict',
  'network-error',
]);

export function describeSyncResult(result: SyncNowResult): string {
  switch (result.status) {
    case 'synced':
      return result.filesChanged !== undefined
        ? `${result.filesChanged} file${result.filesChanged === 1 ? '' : 's'} committed and pushed`
        : 'local changes committed and pushed';
    case 'pulled':
      return 'pulled remote changes';
    case 'no-changes':
      return 'already up to date';
    case 'conflict':
      return `conflict${result.error ? `: ${summarizeGitError(result.error)}` : ''} — run 'syncthis resolve'`;
    case 'network-error':
      return `sync failed${result.error ? `: ${summarizeGitError(result.error)}` : ''} — see 'syncthis logs'`;
    case 'pending':
      return `triggered, but the service did not finish within ${SYNC_NOW_TIMEOUT_MS / 1000}s — see 'syncthis logs'`;
  }
}

function toSyncNowData(dirPath: string, result: SyncNowResult): SyncNowData {
  return { dirPath, ...result };
}

async function syncAll(flags: SyncFlags): Promise<void> {
  let platform: ReturnType<typeof getPlatform>;
  try {
    platform = getPlatform();
  } catch (err) {
    if (flags.json) printJsonError('sync', (err as Error).message);
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  const daemons = await platform.listAll();
  if (daemons.length === 0) {
    if (flags.json) printJson('sync', { results: [] } satisfies BatchData);
    else console.log('No syncthis services registered.');
    return;
  }

  const results: BatchResult[] = [];
  for (const d of daemons) {
    const entry = { label: d.label, dirPath: d.dirPath };
    try {
      await access(d.dirPath);
    } catch {
      results.push({ ...entry, outcome: 'skipped', message: 'directory missing' });
      continue;
    }
    try {
      const result = await syncNow(d.dirPath);
      results.push({
        ...entry,
        outcome: FAILED_STATUSES.has(result.status) ? 'failed' : 'ok',
        message: describeSyncResult(result),
      });
    } catch (err) {
      results.push({ ...entry, outcome: 'failed', message: (err as Error).message });
    }
  }

  if (flags.json) printJson('sync', { results } satisfies BatchData);
  else printBatchSummary(results);
  if (results.some((r) => r.outcome === 'failed')) process.exit(1);
}

export async function handleSync(flags: SyncFlags): Promise<void> {
  if (flags.all) {
    await syncAll(flags);
    return;
  }

  const dirPath = flags.path;
  let result: SyncNowResult;
  try {
    result = await syncNow(dirPath, {
      interactive: !flags.json,
      logToConsole: !flags.json,
    });
  } catch (err) {
    if (flags.json) printJsonError('sync', (err as Error).message);
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  const failed = FAILED_STATUSES.has(result.status);
  if (flags.json) {
    printJson('sync', toSyncNowData(dirPath, result));
  } else {
    const icon = failed ? '✗' : result.status === 'pending' ? '…' : '✓';
    const via = result.via === 'daemon' ? ' (via running service)' : '';
    console.log(`${icon} ${describeSyncResult(result)}${via}`);
  }
  if (failed) process.exit(1);
}
