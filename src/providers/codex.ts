// Codex provider for Quota.
//
// Codex appends the rate limits it received from the server to its session files
// (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl), as `token_count` events. We read
// the newest one without making network calls (privacy-first).
//
// If there is no usable snapshot, we return 'unknown' rather than fabricating
// numbers.

import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Provider, UsageStatus } from '../types.js';
import { formatCountdown } from '../types.js';

/** Session files can reach hundreds of MB; the latest snapshot is near the end. */
const TAIL_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 20;

interface RateLimitWindow {
  used_percent: number;
  window_minutes: number | null;
  /** Unix seconds. */
  resets_at: number | null;
}

interface Snapshot {
  /** When Codex recorded it, epoch ms. */
  at: number;
  windows: RateLimitWindow[];
}

function readTail(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8', 0, read);
  } finally {
    closeSync(fd);
  }
}

function parseSnapshot(line: string): Snapshot | null {
  if (!line.includes('"rate_limits"')) return null;
  try {
    const { timestamp, payload } = JSON.parse(line);
    const limits = payload?.type === 'token_count' ? payload.rate_limits : null;
    // Other limit ids describe separate per-model or credit limits.
    if (!limits || (limits.limit_id ?? 'codex') !== 'codex') return null;
    const windows = [limits.primary, limits.secondary].filter((w) => typeof w?.used_percent === 'number');
    const at = Date.parse(timestamp);
    return windows.length > 0 && !Number.isNaN(at) ? { at, windows } : null;
  } catch {
    return null; // truncated or half-written line
  }
}

function lastSnapshotIn(file: string): Snapshot | null {
  const lines = readTail(file).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const snapshot = parseSnapshot(lines[i]);
    if (snapshot) return snapshot;
  }
  return null;
}

function readLatestSnapshot(sessionsDir: string): Snapshot | null {
  let names: string[];
  try {
    names = readdirSync(sessionsDir, { recursive: true }) as string[];
  } catch {
    return null;
  }

  const files: { path: string; mtime: number }[] = [];
  for (const name of names) {
    if (!/^rollout-.*\.jsonl$/.test(basename(name))) continue;
    const path = join(sessionsDir, name);
    try {
      files.push({ path, mtime: statSync(path).mtimeMs });
    } catch {
      // removed since listing
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  let latest: Snapshot | null = null;
  for (const { path, mtime } of files.slice(0, MAX_FILES)) {
    // A file cannot hold a snapshot newer than its last write.
    if (latest && latest.at >= mtime) break;
    try {
      const snapshot = lastSnapshotIn(path);
      if (snapshot && (!latest || snapshot.at > latest.at)) latest = snapshot;
    } catch {
      // unreadable
    }
  }
  return latest;
}

function windowName(minutes: number | null): string {
  if (!minutes) return 'current';
  const hours = Math.round(minutes / 60);
  if (hours === 168) return 'weekly';
  return hours >= 24 ? `${Math.round(hours / 24)}d` : `${hours}h`;
}

export class CodexProvider implements Provider {
  name = 'Codex';

  constructor(private readonly codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {}

  async fetchStatus(): Promise<UsageStatus> {
    const sessionsDir = join(this.codexHome, 'sessions');
    const snapshot = readLatestSnapshot(sessionsDir);
    // Once a window resets, its recorded usage says nothing about the new one.
    const live = (snapshot?.windows ?? []).filter((w) => (w.resets_at ?? 0) * 1000 > Date.now());

    if (live.length === 0) {
      return {
        provider: this.name,
        remainingFraction: null,
        remainingLabel: null,
        resetsAt: null,
        resetsInLabel: null,
        state: 'unknown',
        error: snapshot
          ? 'Codex limits have reset since your last session; use Codex to refresh'
          : `No Codex limits recorded in ${sessionsDir}`,
      };
    }

    const tightest = live.reduce((a, b) => (b.used_percent > a.used_percent ? b : a));
    const remainingPercent = Math.max(0, Math.min(100, 100 - tightest.used_percent));
    const remainingFraction = remainingPercent / 100;
    const resetsAt = new Date(tightest.resets_at! * 1000);

    return {
      provider: this.name,
      remainingFraction,
      remainingLabel: `${Math.floor(remainingPercent)}% of ${windowName(tightest.window_minutes)} limit`,
      resetsAt,
      resetsInLabel: formatCountdown(resetsAt),
      state: remainingFraction > 0.15 ? 'ok' : 'limited',
    };
  }
}
