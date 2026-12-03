import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type HealthFileData, readHealthFile, writeHealthFile } from '../../src/health.js';

const mockRunSyncCycle = vi.hoisted(() => vi.fn());
vi.mock('../../src/sync.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/sync.js')>()),
  runSyncCycle: mockRunSyncCycle,
}));

const mockLoadConfig = vi.hoisted(() => vi.fn());
vi.mock('../../src/config.js', () => ({ loadConfig: mockLoadConfig }));

import { syncNow, syncViaDaemon } from '../../src/sync-now.js';

const health: HealthFileData = {
  startedAt: '2026-01-01T00:00:00.000Z',
  lastSyncAt: '2026-01-01T00:05:00.000Z',
  lastSyncResult: 'no-changes',
  consecutiveFailures: 0,
  lastSuccessAt: '2026-01-01T00:05:00.000Z',
  cycleCount: 1,
};

const config = {
  remote: 'git@github.com:user/vault.git',
  branch: 'main',
  cron: null,
  interval: 300,
  onConflict: 'ask',
};

let tempDir: string;

async function writeLock(data: Record<string, unknown>): Promise<void> {
  await writeFile(join(tempDir, '.syncthis.lock'), JSON.stringify(data));
}

function mockDaemonCycle(result: HealthFileData['lastSyncResult']) {
  return vi.spyOn(process, 'kill').mockImplementation(() => {
    setTimeout(() => {
      void writeHealthFile(tempDir, {
        ...health,
        lastSyncAt: '2026-01-01T00:06:00.000Z',
        lastSyncResult: result,
      });
    }, 20);
    return true;
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  tempDir = await mkdtemp(join(tmpdir(), 'syncthis-sync-now-test-'));
  await writeHealthFile(tempDir, health);
  mockLoadConfig.mockResolvedValue(config);
  mockRunSyncCycle.mockResolvedValue({ status: 'synced', filesChanged: 2 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

describe('syncViaDaemon', () => {
  it('returns null without signalling when there is no lock file', async () => {
    const kill = vi.spyOn(process, 'kill');

    expect(await syncViaDaemon(tempDir, 1000, 10)).toBeNull();
    expect(kill).not.toHaveBeenCalled();
  });

  it('returns null without signalling a daemon that does not advertise a sync signal', async () => {
    await writeLock({ pid: 12345, startedAt: health.startedAt });
    const kill = vi.spyOn(process, 'kill');

    expect(await syncViaDaemon(tempDir, 1000, 10)).toBeNull();
    expect(kill).not.toHaveBeenCalled();
  });

  it('returns null when the daemon process is gone', async () => {
    await writeLock({ pid: 999999, startedAt: health.startedAt, syncSignal: 'SIGUSR2' });

    expect(await syncViaDaemon(tempDir, 1000, 10)).toBeNull();
  });

  it('signals the daemon and reports the result of its new cycle', async () => {
    await writeLock({ pid: 12345, startedAt: health.startedAt, syncSignal: 'SIGUSR2' });
    const kill = mockDaemonCycle('pulled');
    const started = Date.now();

    expect(await syncViaDaemon(tempDir, 5000, 10)).toEqual({ via: 'daemon', status: 'pulled' });
    expect(kill).toHaveBeenCalledWith(12345, 'SIGUSR2');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('reports pending when the daemon does not finish before the timeout', async () => {
    await writeLock({ pid: 12345, startedAt: health.startedAt, syncSignal: 'SIGUSR2' });
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(await syncViaDaemon(tempDir, 50, 10)).toEqual({ via: 'daemon', status: 'pending' });
  });
});

describe('syncNow', () => {
  it('lets a running daemon sync and does not run a cycle itself', async () => {
    await writeLock({ pid: 12345, startedAt: health.startedAt, syncSignal: 'SIGUSR2' });
    mockDaemonCycle('network-error');

    const result = await syncNow(tempDir, { timeoutMs: 5000, pollMs: 10 });

    expect(result).toEqual({ via: 'daemon', status: 'network-error' });
    expect(mockRunSyncCycle).not.toHaveBeenCalled();
  });

  it('syncs directly without a daemon and records the cycle in the health file', async () => {
    const result = await syncNow(tempDir, { gitBinary: '/opt/git', gitEnv: { A: 'b' } });

    expect(result).toEqual({ via: 'direct', status: 'synced', filesChanged: 2 });
    expect(mockRunSyncCycle).toHaveBeenCalledWith(tempDir, config, expect.anything(), {
      forceNonInteractive: true,
      gitBinary: '/opt/git',
      gitEnv: { A: 'b' },
    });
    const updated = await readHealthFile(tempDir);
    expect(updated?.cycleCount).toBe(2);
    expect(updated?.lastSyncResult).toBe('synced');
  });

  it('allows interactive conflict resolution only when asked to', async () => {
    await syncNow(tempDir, { interactive: true });

    expect(mockRunSyncCycle).toHaveBeenCalledWith(
      tempDir,
      config,
      expect.anything(),
      expect.objectContaining({ forceNonInteractive: false }),
    );
  });

  it('passes the cycle error through', async () => {
    mockRunSyncCycle.mockResolvedValue({
      status: 'network-error',
      error: 'fatal: boom',
      filesChanged: 0,
    });

    expect(await syncNow(tempDir)).toEqual({
      via: 'direct',
      status: 'network-error',
      filesChanged: 0,
      error: 'fatal: boom',
    });
  });

  it('does not write log lines to stdout unless asked to', async () => {
    const write = vi.spyOn(process.stdout, 'write');
    mockRunSyncCycle.mockImplementation(async (_dir, _config, logger) => {
      logger.info('cycle ran');
      return { status: 'no-changes' };
    });

    await syncNow(tempDir);

    expect(write).not.toHaveBeenCalled();
  });
});
