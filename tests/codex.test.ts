import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodexProvider } from '../src/providers/codex.js';

const NOW = Date.now();
const HOUR = 3_600_000;
const inHours = (h: number): number => Math.floor((NOW + h * HOUR) / 1000);

interface Window {
  used_percent: number;
  window_minutes: number;
  resets_at: number;
}

/** One rollout line, in the shape Codex writes after each model response. */
function tokenCount(at: number, primary: Window | null, secondary: Window | null = null, limitId = 'codex'): string {
  return JSON.stringify({
    timestamp: new Date(at).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: null,
      rate_limits: { limit_id: limitId, limit_name: null, primary, secondary, plan_type: 'plus' },
    },
  });
}

function codexHome(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'quota-codex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRollout(home: string, name: string, lines: string[], mtime = NOW): void {
  const file = join(home, 'sessions', '2026', '12', '25', `rollout-${name}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.join('\n') + '\n');
  utimesSync(file, new Date(mtime), new Date(mtime));
}

test('reads the last snapshot from a Codex session, ignoring unrelated top-level JSON', async (t) => {
  const home = codexHome(t);
  writeFileSync(join(home, 'models_cache.json'), '{"models":[]}');
  writeRollout(home, 'a', [
    tokenCount(NOW - 2 * HOUR, { used_percent: 10, window_minutes: 10080, resets_at: inHours(48) }),
    tokenCount(NOW - HOUR, { used_percent: 40, window_minutes: 10080, resets_at: inHours(48) }),
    '{"type":"response_item","payload":{}}',
  ]);
  const status = await new CodexProvider(home).fetchStatus();
  assert.equal(status.state, 'ok');
  assert.equal(status.remainingFraction, 0.6);
  assert.equal(status.remainingLabel, '60% of weekly limit');
  assert.equal(status.resetsAt?.getTime(), inHours(48) * 1000);
  assert.equal(status.error, undefined);
});

test('reports the tighter of the two windows, with its own reset time', async (t) => {
  const home = codexHome(t);
  writeRollout(home, 'a', [
    tokenCount(
      NOW,
      { used_percent: 90, window_minutes: 300, resets_at: inHours(2) },
      { used_percent: 30, window_minutes: 10080, resets_at: inHours(90) },
    ),
  ]);
  const status = await new CodexProvider(home).fetchStatus();
  assert.equal(status.state, 'limited');
  assert.equal(status.remainingLabel, '10% of 5h limit');
  assert.equal(status.resetsAt?.getTime(), inHours(2) * 1000);
});

test('drops a window that has reset since the snapshot', async (t) => {
  const home = codexHome(t);
  writeRollout(home, 'a', [
    tokenCount(
      NOW - 6 * HOUR,
      { used_percent: 100, window_minutes: 300, resets_at: inHours(-1) },
      { used_percent: 30, window_minutes: 10080, resets_at: inHours(90) },
    ),
  ]);
  const status = await new CodexProvider(home).fetchStatus();
  assert.equal(status.remainingLabel, '70% of weekly limit');
});

test('is unknown, not stale, once every window has reset', async (t) => {
  const home = codexHome(t);
  writeRollout(home, 'a', [
    tokenCount(NOW - 200 * HOUR, { used_percent: 100, window_minutes: 10080, resets_at: inHours(-1) }),
  ]);
  const status = await new CodexProvider(home).fetchStatus();
  assert.equal(status.state, 'unknown');
  assert.equal(status.remainingFraction, null);
  assert.match(status.error ?? '', /reset since/);
});

test('uses the newest snapshot even when another file was touched later', async (t) => {
  const home = codexHome(t);
  const window = (used: number): Window => ({ used_percent: used, window_minutes: 10080, resets_at: inHours(48) });
  writeRollout(home, 'touched-last', [tokenCount(NOW - 5 * HOUR, window(20))], NOW);
  writeRollout(home, 'newest-snapshot', [tokenCount(NOW - HOUR, window(55))], NOW - HOUR);
  const status = await new CodexProvider(home).fetchStatus();
  assert.equal(status.remainingLabel, '45% of weekly limit');
});

test('skips null snapshots, other limits and a half-written last line', async (t) => {
  const home = codexHome(t);
  writeRollout(home, 'a', [
    tokenCount(NOW - HOUR, { used_percent: 25, window_minutes: 10080, resets_at: inHours(48) }),
    tokenCount(NOW, { used_percent: 99, window_minutes: 10080, resets_at: inHours(48) }, null, 'other-model'),
    '{"timestamp":"x","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":null}}',
    '{"timestamp":"x","type":"event_msg","payload":{"type":"token_count","rate_limits":{"pri',
  ]);
  const status = await new CodexProvider(home).fetchStatus();
  assert.equal(status.remainingLabel, '75% of weekly limit');
});

test('clamps usage above 100%', async (t) => {
  const home = codexHome(t);
  writeRollout(home, 'a', [tokenCount(NOW, { used_percent: 104, window_minutes: 300, resets_at: inHours(1) })]);
  const status = await new CodexProvider(home).fetchStatus();
  assert.equal(status.remainingFraction, 0);
  assert.equal(status.state, 'limited');
});

test('is unknown with an explanation when no session has recorded limits', async (t) => {
  const status = await new CodexProvider(codexHome(t)).fetchStatus();
  assert.equal(status.state, 'unknown');
  assert.match(status.error ?? '', /No Codex limits recorded/);
});
