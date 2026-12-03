import simpleGit from 'simple-git';
import type { SyncthisConfig } from './config.js';
import { resolveInteractive } from './conflict/interactive.js';
import { getConflictFiles, isRebaseInProgress, resolveRebase } from './conflict/resolver.js';
import type { Logger } from './logger.js';

export interface SyncResult {
  status: 'no-changes' | 'pulled' | 'synced' | 'conflict' | 'network-error';
  filesChanged?: number;
  conflictCopies?: string[];
  interactiveDecisions?: Array<{ filePath: string; choice: string }>;
  error?: string;
}

// Kill git if it produces no output for this long. Without it, a fetch whose
// TCP connection died during OS sleep hangs forever and stalls the scheduler.
export const GIT_BLOCK_TIMEOUT_MS = 2 * 60 * 1000;

const CONFLICT_PREFIXES = ['UU ', 'AA ', 'DD ', 'AU ', 'UA ', 'DU ', 'UD '];

function toLocalISOString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const AUTH_ERROR_PATTERNS = [
  /could not read (username|password)/i,
  /terminal prompts disabled/i,
  /authentication failed/i,
  /permission denied \(publickey/i,
  /requested url returned error: 40[13]/i,
  /invalid username or (password|token)/i,
];

const NETWORK_ERROR_PATTERNS = [
  /could not resolve host/i,
  /could not resolve hostname/i,
  /failed to connect/i,
  /connection (timed out|refused|reset)/i,
  /operation timed out/i,
  /network is unreachable/i,
  /no route to host/i,
  /ssl_connect|ssl_error|tls connection/i,
  /the remote end hung up unexpectedly/i,
  /could not read from remote repository/i,
];

const MAX_ERROR_DETAIL_LENGTH = 300;

/** Condenses a git error into a single log-friendly line, preferring fatal:/error: lines. */
export function summarizeGitError(err: unknown): string {
  // String(err) of an Error starts with "Error: ", which adds nothing to the git message.
  const raw = err instanceof Error ? err.message : String(err).replace(/^Error:\s*/, '');
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const relevant = lines.filter((line) => /^(fatal|error):/i.test(line));
  const summary = (relevant.length > 0 ? relevant : lines).join(' | ') || 'unknown error';
  return summary.length > MAX_ERROR_DETAIL_LENGTH
    ? `${summary.slice(0, MAX_ERROR_DETAIL_LENGTH)}…`
    : summary;
}

/** Builds the log message for a failed pull, naming the likely cause and the git error. */
export function describePullFailure(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const detail = summarizeGitError(err);

  if (/block timeout reached/i.test(raw)) {
    return `Pull failed: git produced no output for ${GIT_BLOCK_TIMEOUT_MS / 1000}s and was aborted (stalled connection or git waiting for credentials). Will retry next cycle.`;
  }
  if (AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(raw))) {
    return `Pull failed: Authentication failed (${detail}). Check the credential helper or SSH key available to syncthis. Will retry next cycle.`;
  }
  if (NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(raw))) {
    return `Pull failed: Network unreachable (${detail}). Will retry next cycle.`;
  }
  return `Pull failed: ${detail}. Will retry next cycle.`;
}

function hasConflictMarkers(porcelainOutput: string): boolean {
  return porcelainOutput
    .split('\n')
    .filter(Boolean)
    .some((line) => CONFLICT_PREFIXES.some((prefix) => line.startsWith(prefix)));
}

export async function runSyncCycle(
  dirPath: string,
  config: SyncthisConfig,
  logger: Logger,
  options?: { forceNonInteractive?: boolean; gitBinary?: string; gitEnv?: Record<string, string> },
): Promise<SyncResult> {
  const git = simpleGit(dirPath, {
    ...(options?.gitBinary ? { binary: options.gitBinary } : {}),
    timeout: { block: GIT_BLOCK_TIMEOUT_MS },
  });
  if (options?.gitEnv) git.env(options.gitEnv);

  // Check if rebase is in progress from a previous conflict
  const rebaseInProgress = await isRebaseInProgress(git);
  if (rebaseInProgress) {
    logger.info('Rebase in progress, skipping sync cycle. Run "syncthis resolve" to continue.');
    return { status: 'conflict', error: 'Rebase in progress' };
  }

  // Step 1: Check for local changes
  const statusOutput = await git.raw(['status', '--porcelain']);
  const changedLines = statusOutput.split('\n').filter(Boolean);
  const filesChanged = changedLines.length;

  // Step 2: Commit local changes (if any)
  if (filesChanged > 0) {
    const timestamp = toLocalISOString(new Date());
    const commitMessage = `sync: auto-commit ${timestamp} (${filesChanged} files changed)`;
    await git.add(['-A']);
    await git.commit(commitMessage);
  }

  // Step 3: Always pull with rebase to get remote changes from other devices
  const headBefore = await git.raw(['rev-parse', 'HEAD']);
  try {
    await git.pull('origin', config.branch, ['--rebase']);
  } catch (err) {
    const postPullStatus = await git.raw(['status', '--porcelain', '-z']);
    if (hasConflictMarkers(postPullStatus)) {
      const conflictedFiles = postPullStatus
        .split('\0')
        .filter(Boolean)
        .filter((line) => CONFLICT_PREFIXES.some((prefix) => line.startsWith(prefix)))
        .map((line) => line.slice(3));

      if (config.onConflict === 'auto-both' || config.onConflict === 'auto-newest') {
        const resolveResult = await resolveRebase(git, config.onConflict, dirPath, logger);
        if (resolveResult.status === 'resolved') {
          logger.info(
            `Conflicts auto-resolved (${config.onConflict}): ${resolveResult.resolvedFiles.join(', ')}`,
          );
          try {
            await git.push('origin', config.branch);
            logger.info(`Sync cycle: ${filesChanged} files changed, committed, pushed.`);
            return { status: 'synced', filesChanged, conflictCopies: resolveResult.conflictCopies };
          } catch (pushErr) {
            logger.warn(`Push failed: ${String(pushErr)}. Will retry next cycle.`);
            return { status: 'network-error', error: String(pushErr), filesChanged };
          }
        }
        logger.error(
          'Too many consecutive conflicts during rebase. Auto-resolution aborted. Resolve manually.',
        );
        return { status: 'conflict', error: 'Rebase limit reached', filesChanged };
      }

      if (config.onConflict === 'ask') {
        const isInteractive = !options?.forceNonInteractive && process.stdin.isTTY === true;

        if (!isInteractive) {
          logger.error(
            `Rebase conflict detected in: ${conflictedFiles.join(', ')}. No interactive terminal available. Run: syncthis resolve --path ${dirPath}`,
          );
          return { status: 'conflict', error: 'Awaiting interactive resolution', filesChanged };
        }

        // Interactive mode: resolve conflicts in a loop (handles cascading conflicts)
        let currentFiles = await getConflictFiles(git);
        const allDecisions: Array<{ filePath: string; choice: string }> = [];
        const allConflictCopies: string[] = [];
        let steps = 0;
        const maxSteps = 20;

        while (currentFiles.length > 0) {
          steps++;
          if (steps > maxSteps) {
            logger.error(
              `Too many consecutive conflicts during rebase (${maxSteps}+). Interactive resolution aborted. Run 'git rebase --abort' to reset.`,
            );
            await git.raw(['rebase', '--abort']);
            return { status: 'conflict', error: 'Rebase limit reached', filesChanged };
          }

          const result = await resolveInteractive({ git, files: currentFiles, logger, dirPath });

          if (result.status !== 'resolved') {
            logger.error('Conflict resolution cancelled/aborted by user.');
            return { status: 'conflict', error: 'Resolution cancelled/aborted', filesChanged };
          }

          allDecisions.push(...result.decisions);
          allConflictCopies.push(...result.conflictCopies);

          try {
            await git.raw(['-c', 'core.editor=true', 'rebase', '--continue']);
          } catch {
            // Next commit may also have conflicts — detected by getConflictFiles below
          }
          const moreConflicts = await getConflictFiles(git);
          currentFiles = moreConflicts;
        }

        logger.info(
          `Conflicts interactively resolved: ${allDecisions.map((d) => d.filePath).join(', ')}`,
        );

        try {
          await git.push('origin', config.branch);
          logger.info(`Sync cycle: ${filesChanged} files changed, committed, pushed.`);
          return {
            status: 'synced',
            filesChanged,
            interactiveDecisions: allDecisions,
            conflictCopies: allConflictCopies,
          };
        } catch (pushErr) {
          logger.warn(`Push failed: ${String(pushErr)}. Will retry next cycle.`);
          return { status: 'network-error', error: String(pushErr), filesChanged };
        }
      }

      logger.error(
        `Rebase conflict detected in: ${conflictedFiles.join(', ')}. Sync paused. Resolve conflicts manually, then run 'git rebase --continue' and restart syncthis.`,
      );
      return { status: 'conflict', error: String(err), filesChanged };
    }
    logger.warn(describePullFailure(err));
    return { status: 'network-error', error: String(err), filesChanged };
  }

  // Step 4: Push only if we committed local changes
  if (filesChanged > 0) {
    try {
      await git.push('origin', config.branch);
      logger.info(`Sync cycle: ${filesChanged} files changed, committed, pushed.`);
      return { status: 'synced', filesChanged };
    } catch (err) {
      logger.warn(`Push failed: ${String(err)}. Will retry next cycle.`);
      return { status: 'network-error', error: String(err), filesChanged };
    }
  }

  // No local changes — check if pull brought in remote changes
  const headAfter = await git.raw(['rev-parse', 'HEAD']);
  if (headBefore.trim() !== headAfter.trim()) {
    logger.info('Sync cycle: pulled remote changes.');
    return { status: 'pulled' };
  }

  logger.debug('Sync cycle: no changes detected.');
  return { status: 'no-changes' };
}
