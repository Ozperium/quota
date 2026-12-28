// Claude Code provider for Quota.
//
// Claude Code caches the plan limits behind its /usage screen in its state file,
// ~/.claude.json (next to ~/.claude, not inside it), under
// `cachedUsageUtilization`. We read that without making network calls
// (privacy-first). The format is undocumented and can change.
//
// If there is no usable reading, we return 'unknown' rather than fabricating
// numbers.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Provider, UsageStatus } from '../types.js';
import { formatCountdown } from '../types.js';

interface LimitWindow {
  name: string;
  usedPercent: number;
  resetsAt: Date;
}

interface Reading {
  fetchedAt: number;
  /** False when the reading was cached for an account other than the signed-in one. */
  sameAccount: boolean;
  windows: LimitWindow[];
}

function readUsage(stateFile: string): Reading | null {
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    const { fetchedAtMs, accountUuid, utilization } = state.cachedUsageUtilization;
    if (typeof fetchedAtMs !== 'number') return null;

    const windows: LimitWindow[] = [];
    for (const [key, name] of [['five_hour', '5h'], ['seven_day', 'weekly']]) {
      const usedPercent = utilization[key]?.utilization;
      // Null until the window starts.
      const resetsAt = new Date(utilization[key]?.resets_at ?? NaN);
      if (typeof usedPercent === 'number' && !Number.isNaN(resetsAt.getTime())) {
        windows.push({ name, usedPercent, resetsAt });
      }
    }
    if (windows.length === 0) return null;

    const signedIn = state.oauthAccount?.accountUuid;
    return { fetchedAt: fetchedAtMs, sameAccount: !accountUuid || !signedIn || accountUuid === signedIn, windows };
  } catch {
    return null; // missing, half-written or reshaped
  }
}

function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export class ClaudeCodeProvider implements Provider {
  name = 'Claude Code';

  constructor(private readonly stateFile = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')) {}

  async fetchStatus(): Promise<UsageStatus> {
    const now = Date.now();
    const reading = readUsage(this.stateFile);
    // Once a window resets, its recorded usage says nothing about the new one.
    const live = reading?.sameAccount ? reading.windows.filter((w) => w.resetsAt.getTime() > now) : [];

    if (!reading || live.length === 0) {
      let error = `No Claude Code limits recorded in ${this.stateFile}; run /usage in Claude Code`;
      if (reading) {
        error = reading.sameAccount
          ? 'Claude Code limits have reset since they were last read; run /usage in Claude Code to refresh'
          : 'Claude Code limits were last read for another account; run /usage in Claude Code to refresh';
      }
      return {
        provider: this.name,
        remainingFraction: null,
        remainingLabel: null,
        resetsAt: null,
        resetsInLabel: null,
        state: 'unknown',
        error,
      };
    }

    const tightest = live.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
    const remainingPercent = Math.max(0, Math.min(100, 100 - tightest.usedPercent));
    const remainingFraction = remainingPercent / 100;

    return {
      provider: this.name,
      remainingFraction,
      // Claude Code does not refresh this on every response, so show its age.
      remainingLabel: `${Math.floor(remainingPercent)}% of ${tightest.name} limit, ${formatAge(now - reading.fetchedAt)} old`,
      resetsAt: tightest.resetsAt,
      resetsInLabel: formatCountdown(tightest.resetsAt),
      state: remainingFraction > 0.15 ? 'ok' : 'limited',
    };
  }
}
