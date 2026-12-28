import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeProvider } from '../src/providers/claude-code.js';

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const inHours = (h: number): string => new Date(NOW + h * HOUR).toISOString();

interface Window {
  utilization: number;
  resets_at: string | null;
}

/** The part of ~/.claude.json we read, in the shape Claude Code writes. */
function state(fiveHour: Window | null, sevenDay: Window | null, fetchedAtMs = NOW): Record<string, unknown> {
  return {
    oauthAccount: { accountUuid: 'account-a' },
    cachedUsageUtilization: {
      fetchedAtMs,
      accountUuid: 'account-a',
      utilization: { five_hour: fiveHour, seven_day: sevenDay, seven_day_opus: null },
    },
  };
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'quota-claude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stateFile(t: TestContext, content: unknown): string {
  const file = join(tempDir(t), '.claude.json');
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

test('reports the tighter of the two windows, with its own reset time', async (t) => {
  const file = stateFile(
    t,
    state({ utilization: 90, resets_at: inHours(2) }, { utilization: 30, resets_at: inHours(90) }, NOW - 5 * MINUTE),
  );
  const status = await new ClaudeCodeProvider(file).fetchStatus();
  assert.equal(status.state, 'limited');
  assert.equal(status.remainingFraction, 0.1);
  assert.equal(status.remainingLabel, '10% of 5h limit, 5m old');
  assert.equal(status.resetsAt?.toISOString(), inHours(2));
  assert.equal(status.error, undefined);
});

test('drops a window that has reset since the reading', async (t) => {
  const file = stateFile(
    t,
    state({ utilization: 100, resets_at: inHours(-1) }, { utilization: 30, resets_at: inHours(90) }, NOW - 6 * HOUR),
  );
  const status = await new ClaudeCodeProvider(file).fetchStatus();
  assert.equal(status.state, 'ok');
  assert.equal(status.remainingLabel, '70% of weekly limit, 6h old');
});

test('is unknown, not stale, once every window has reset', async (t) => {
  const file = stateFile(
    t,
    state({ utilization: 100, resets_at: inHours(-60) }, { utilization: 100, resets_at: inHours(-1) }, NOW - 70 * HOUR),
  );
  const status = await new ClaudeCodeProvider(file).fetchStatus();
  assert.equal(status.state, 'unknown');
  assert.equal(status.remainingFraction, null);
  assert.match(status.error ?? '', /reset since/);
});

test('skips a window that has not started', async (t) => {
  const file = stateFile(t, state({ utilization: 0, resets_at: null }, { utilization: 96, resets_at: inHours(20) }));
  const status = await new ClaudeCodeProvider(file).fetchStatus();
  assert.equal(status.remainingLabel, '4% of weekly limit, 0m old');
});

test('does not report a reading cached for another account', async (t) => {
  const content = state({ utilization: 90, resets_at: inHours(2) }, null);
  content.oauthAccount = { accountUuid: 'account-b' };
  const status = await new ClaudeCodeProvider(stateFile(t, content)).fetchStatus();
  assert.equal(status.state, 'unknown');
  assert.match(status.error ?? '', /another account/);
});

test('clamps usage above 100%', async (t) => {
  const file = stateFile(t, state({ utilization: 104, resets_at: inHours(1) }, null));
  const status = await new ClaudeCodeProvider(file).fetchStatus();
  assert.equal(status.remainingFraction, 0);
  assert.equal(status.state, 'limited');
});

test('is unknown with an explanation when there is no usable reading', async (t) => {
  const files = [
    join(tempDir(t), 'missing.json'),
    stateFile(t, '{"cachedUsageUtilization":{"fetch'),
    stateFile(t, 'null'),
    stateFile(t, { oauthAccount: { accountUuid: 'account-a' } }),
    stateFile(t, { cachedUsageUtilization: { fetchedAtMs: NOW, utilization: null } }),
    stateFile(t, state(null, null)),
  ];
  for (const file of files) {
    const status = await new ClaudeCodeProvider(file).fetchStatus();
    assert.equal(status.state, 'unknown');
    assert.equal(status.remainingFraction, null);
    assert.match(status.error ?? '', /No Claude Code limits recorded/);
  }
});

test('reads .claude.json inside CLAUDE_CONFIG_DIR when it is set', async (t) => {
  const dir = tempDir(t);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });
  process.env.CLAUDE_CONFIG_DIR = dir;
  writeFileSync(join(dir, '.claude.json'), JSON.stringify(state(null, { utilization: 25, resets_at: inHours(48) })));
  const status = await new ClaudeCodeProvider().fetchStatus();
  assert.equal(status.remainingFraction, 0.75);
});
