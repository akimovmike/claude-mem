import { spawnSync } from 'child_process';
import { homedir } from 'os';
import path from 'path';
import { logger } from '../utils/logger.js';
import { isPidAlive } from './process-registry.js';

const DATA_DIR = path.join(homedir(), '.claude-mem');
const CHROMA_DATA_DIR = path.join(DATA_DIR, 'chroma');

interface PsRow {
  pid: number;
  ppid: number;
  command: string;
}

function listProcesses(): PsRow[] {
  if (process.platform === 'win32') {
    return [];
  }
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) {
    return [];
  }
  const rows: PsRow[] = [];
  for (const line of result.stdout.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    rows.push({
      pid: parseInt(match[1], 10),
      ppid: parseInt(match[2], 10),
      command: match[3]
    });
  }
  return rows;
}

function isClaudeMemChromaProcess(row: PsRow): boolean {
  // Match `uvx ... chroma-mcp ... --data-dir <ours>` or
  // `python ... chroma_mcp/server.py ... --data-dir <ours>`. Sticking to the
  // configured data dir avoids touching chroma instances belonging to other
  // tools/users on the same machine.
  if (!/\bchroma[-_]mcp\b/.test(row.command)) return false;
  if (!row.command.includes(CHROMA_DATA_DIR)) return false;
  return true;
}

function killSafely(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error: unknown) {
    if (error instanceof Error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return false; // already gone
    }
    logger.debug('SYSTEM', 'Failed to send signal to orphan', {
      pid,
      signal,
      error: error instanceof Error ? error.message : String(error)
    });
    return false;
  }
}

function sleepSync(ms: number): void {
  // Synchronous sleep without busy-spinning. Atomics.wait on a SharedArrayBuffer
  // blocks the current thread cleanly. We only use this during startup, so a
  // few hundred ms is fine.
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Reaps chroma-mcp processes orphaned by a prior worker that crashed or was
 * SIGKILL'd. The supervisor's registry-based shutdown only runs when the
 * worker exits cleanly; on `kill -9` (e.g. launchd kill, OOM kill, manual
 * SIGKILL) the registered chroma child is reparented to init and stays alive
 * indefinitely.
 *
 * On worker startup we scan the process table for chroma-mcp processes
 * whose data-dir matches ours and whose PPID is 1 (orphan) — those can only
 * be leftovers from a previous worker run. We send SIGTERM, wait briefly,
 * then SIGKILL stragglers. Same data-dir is the key constraint: we never
 * touch chroma processes that belong to other tools or users.
 */
export function reapOrphanedChromaMcp(): void {
  if (process.platform === 'win32') return;

  let rows: PsRow[];
  try {
    rows = listProcesses();
  } catch (error: unknown) {
    logger.debug('SYSTEM', 'orphan reaper: failed to enumerate processes',
      {}, error instanceof Error ? error : new Error(String(error)));
    return;
  }

  const orphans = rows.filter(row =>
    row.ppid === 1
    && row.pid !== process.pid
    && isClaudeMemChromaProcess(row)
  );

  if (!orphans.length) return;

  logger.warn('SYSTEM', 'orphan reaper: found orphaned chroma-mcp processes from prior worker run', {
    count: orphans.length,
    pids: orphans.map(o => o.pid)
  });

  for (const row of orphans) {
    killSafely(row.pid, 'SIGTERM');
  }

  // Wait up to 1s for graceful exit.
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (!orphans.some(o => isPidAlive(o.pid))) break;
    sleepSync(100);
  }

  for (const row of orphans) {
    if (isPidAlive(row.pid)) killSafely(row.pid, 'SIGKILL');
  }

  logger.info('SYSTEM', 'orphan reaper: cleanup complete', {
    pids: orphans.map(o => o.pid)
  });
}
