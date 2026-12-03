import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSyncNow = vi.hoisted(() => vi.fn());
vi.mock('../../src/sync-now.js', () => ({
  syncNow: mockSyncNow,
  SYNC_NOW_TIMEOUT_MS: 240_000,
}));

const mockGetPlatform = vi.hoisted(() => vi.fn());
vi.mock('../../src/daemon/platform.js', () => ({
  getPlatform: mockGetPlatform,
}));

const mockAccess = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  access: mockAccess,
}));

const mockPrintJson = vi.hoisted(() => vi.fn());
const mockPrintJsonError = vi.hoisted(() => vi.fn());
vi.mock('../../src/json-output.js', () => ({
  printJson: mockPrintJson,
  printJsonError: mockPrintJsonError,
}));

import { describeSyncResult, handleSync } from '../../src/commands/sync.js';

class ExitError extends Error {}

describe('handleSync', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new ExitError();
    });
    mockAccess.mockResolvedValue(undefined);
  });

  function output(): string {
    return logSpy.mock.calls.map((c) => c[0]).join('\n');
  }

  describe('single directory', () => {
    it('syncs interactively and prints the result', async () => {
      mockSyncNow.mockResolvedValue({ via: 'direct', status: 'synced', filesChanged: 3 });

      await handleSync({ path: '/vault' });

      expect(mockSyncNow).toHaveBeenCalledWith('/vault', {
        interactive: true,
        logToConsole: true,
      });
      expect(output()).toBe('✓ 3 files committed and pushed');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('mentions when the running service did the sync', async () => {
      mockSyncNow.mockResolvedValue({ via: 'daemon', status: 'no-changes' });

      await handleSync({ path: '/vault' });

      expect(output()).toBe('✓ already up to date (via running service)');
    });

    it('exits with 1 when the sync fails', async () => {
      mockSyncNow.mockResolvedValue({
        via: 'direct',
        status: 'network-error',
        error: 'hint: x\nfatal: could not read Username',
      });

      await expect(handleSync({ path: '/vault' })).rejects.toThrow(ExitError);

      expect(output()).toBe("✗ sync failed: fatal: could not read Username — see 'syncthis logs'");
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('does not fail when the service has not finished yet', async () => {
      mockSyncNow.mockResolvedValue({ via: 'daemon', status: 'pending' });

      await handleSync({ path: '/vault' });

      expect(output()).toMatch(/^… triggered, but the service did not finish within 240s/);
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('prints an error when the directory cannot be synced', async () => {
      mockSyncNow.mockRejectedValue(new Error('No config found'));

      await expect(handleSync({ path: '/vault' })).rejects.toThrow(ExitError);

      expect(errorSpy).toHaveBeenCalledWith('Error: No config found');
    });

    it('outputs JSON without console logging or interaction', async () => {
      mockSyncNow.mockResolvedValue({ via: 'direct', status: 'pulled' });

      await handleSync({ path: '/vault', json: true });

      expect(mockSyncNow).toHaveBeenCalledWith('/vault', {
        interactive: false,
        logToConsole: false,
      });
      expect(mockPrintJson).toHaveBeenCalledWith('sync', {
        dirPath: '/vault',
        via: 'direct',
        status: 'pulled',
      });
    });
  });

  describe('--all', () => {
    const daemons = [
      { label: 'vault', dirPath: '/vault', state: 'running' },
      { label: 'notes', dirPath: '/notes', state: 'stopped' },
      { label: 'gone', dirPath: '/gone', state: 'stopped' },
    ];

    beforeEach(() => {
      mockGetPlatform.mockReturnValue({ listAll: vi.fn().mockResolvedValue(daemons) });
      mockAccess.mockImplementation(async (path: string) => {
        if (path === '/gone') throw new Error('ENOENT');
      });
    });

    it('prints a message when no services are registered', async () => {
      mockGetPlatform.mockReturnValue({ listAll: vi.fn().mockResolvedValue([]) });

      await handleSync({ path: '/x', all: true });

      expect(logSpy).toHaveBeenCalledWith('No syncthis services registered.');
    });

    it('syncs every registered service non-interactively and skips missing directories', async () => {
      mockSyncNow
        .mockResolvedValueOnce({ via: 'daemon', status: 'pulled' })
        .mockResolvedValueOnce({ via: 'direct', status: 'no-changes' });

      await handleSync({ path: '/x', all: true, json: true });

      expect(mockSyncNow).toHaveBeenCalledTimes(2);
      expect(mockSyncNow).toHaveBeenNthCalledWith(1, '/vault');
      expect(mockSyncNow).toHaveBeenNthCalledWith(2, '/notes');
      expect(mockPrintJson).toHaveBeenCalledWith('sync', {
        results: [
          { label: 'vault', dirPath: '/vault', outcome: 'ok', message: 'pulled remote changes' },
          { label: 'notes', dirPath: '/notes', outcome: 'ok', message: 'already up to date' },
          { label: 'gone', dirPath: '/gone', outcome: 'skipped', message: 'directory missing' },
        ],
      });
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('keeps going after a failure and exits with 1 at the end', async () => {
      mockSyncNow
        .mockRejectedValueOnce(new Error('No config found'))
        .mockResolvedValueOnce({ via: 'direct', status: 'conflict', error: 'CONFLICTS' });

      await expect(handleSync({ path: '/x', all: true })).rejects.toThrow(ExitError);

      expect(mockSyncNow).toHaveBeenCalledTimes(2);
      expect(output()).toMatch(/✗ vault \(\/vault\) — No config found/);
      expect(output()).toMatch(
        /✗ notes \(\/notes\) — conflict: CONFLICTS — run 'syncthis resolve'/,
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });
});

describe('describeSyncResult', () => {
  it('uses singular for a single file', () => {
    expect(describeSyncResult({ via: 'direct', status: 'synced', filesChanged: 1 })).toBe(
      '1 file committed and pushed',
    );
  });

  it('describes a daemon sync without a file count', () => {
    expect(describeSyncResult({ via: 'daemon', status: 'synced' })).toBe(
      'local changes committed and pushed',
    );
  });
});
