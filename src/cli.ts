#!/usr/bin/env node
// Quota CLI entry point.
// Usage:
//   quota            — show usage for all connected providers
//   quota watch      — re-check every N seconds (default 60)
//   quota login      — (todo) connect a provider via OAuth
//   quota --json     — machine-readable output
//   quota --help     — help

import { ClaudeCodeProvider } from './providers/claude-code.js';
import { CodexProvider } from './providers/codex.js';
import { StubProvider } from './providers/stub.js';
import type { Provider, UsageStatus } from './types.js';
import { renderReport, renderJson } from './reporter.js';
import { createServer, type ModelProviderMapping } from './webhook.js';

function getProviders(): Provider[] {
  // For the MVP, show all known providers. Connected ones report real data;
  // others show a "not connected" stub so the user sees what's possible.
  return [
    new ClaudeCodeProvider(),
    new CodexProvider(),
    new StubProvider('Cursor'),
    new StubProvider('Grok'),
  ];
}

async function fetchAll(providers: Provider[]): Promise<UsageStatus[]> {
  const results = await Promise.allSettled(providers.map((p) => p.fetchStatus()));
  return results.map((r, i) =>
    r.status === 'fulfilled'
      ? r.value
      : {
          provider: providers[i].name,
          remainingFraction: null,
          remainingLabel: null,
          resetsAt: null,
          resetsInLabel: null,
          state: 'unknown',
          error: String(r.reason),
        },
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes('--json') || args.includes('-j');
  const help = args.includes('--help') || args.includes('-h');

  if (help) {
    printHelp();
    return;
  }

  const sub = args.find((a) => !a.startsWith('-'));
  const providers = getProviders();

  if (sub === 'watch') {
    const intervalArg = args[args.indexOf('watch') + 1];
    const interval = Number.parseInt(intervalArg ?? '60', 10);
    const ms = Number.isFinite(interval) && interval > 0 ? interval * 1000 : 60000;
    await printOnce(providers, json);
    setInterval(() => printOnce(providers, json, true), ms);
    return; // keep alive
  }

  if (sub === 'login') {
    console.log('\nquota login — provider setup\n');
    console.log('OAuth flows are coming in the next release. For now, Quota reads');
    console.log('local state files for Claude Code and Codex automatically — just');
    console.log('make sure the provider CLIs are installed and you have used them.');
    console.log('\nProviders detected:');
    for (const p of providers) {
      const s = await p.fetchStatus();
      const connected = s.state !== 'unknown' || !s.error;
      console.log(`  ${connected ? '✓' : '○'} ${p.name}`);
    }
    console.log('');
    return;
  }

  if (sub === 'check') {
    const minIdx = args.indexOf('--min-remaining');
    const minPct = minIdx >= 0 ? Number.parseFloat(args[minIdx + 1] ?? '0') : 0;
    const minFraction = minPct / 100;
    const statuses = await fetchAll(providers);
    const connected = statuses.filter((s) => s.remainingFraction !== null);

    if (connected.length === 0) {
      if (!json) console.error('quota check: no providers connected');
      else process.stdout.write(renderJson(statuses) + '\n');
      process.exit(2);
    }

    const failing = connected.filter((s) => (s.remainingFraction ?? 1) < minFraction);

    if (json) {
      process.stdout.write(renderJson(statuses) + '\n');
    } else {
      for (const s of connected) {
        const pct = Math.floor((s.remainingFraction ?? 0) * 100);
        const ok = !failing.includes(s);
        console.log(`  ${ok ? '✓' : '✗'} ${s.provider}: ${pct}% remaining${!ok ? ` (below ${minPct}% threshold)` : ''}`);
      }
    }

    process.exit(failing.length > 0 ? 1 : 0);
  }

  if (sub === 'serve') {
    const portIdx = args.indexOf('--port');
    const port = portIdx >= 0 ? Number.parseInt(args[portIdx + 1] ?? '8790', 10) : 8790;
    const strict = args.includes('--strict');
    const mappings: ModelProviderMapping[] = [
      { prefix: 'claude', provider: new ClaudeCodeProvider() },
      { prefix: 'codex', provider: new CodexProvider() },
    ];
    const handle = await createServer(mappings, { port, strict });
    console.log(`quota serve — listening on http://127.0.0.1:${handle.port}`);
    console.log(`Point a Stoke pre_request plugin at it:\n`);
    console.log(`  [plugins]\n  pre_request = ["http://127.0.0.1:${handle.port}/"]\n`);
    if (strict) console.log('(strict mode: blocks requests instead of rerouting when quota is exhausted)\n');
    return; // keep alive
  }

  await printOnce(providers, json);
}

async function printOnce(providers: Provider[], json: boolean, clear = false): Promise<void> {
  const statuses = await fetchAll(providers);
  if (clear && process.stdout.isTTY) {
    process.stdout.write('\x1B[2J\x1B[H');
  }
  process.stdout.write((json ? renderJson(statuses) : renderReport(statuses)) + '\n');
}

function printHelp(): void {
  console.log(`
quota — terminal-first AI usage & limit tracker

USAGE
  quota                              Show usage for all connected providers
  quota watch [sec]                  Live-monitor (re-checks every N seconds, default 60)
  quota check [--min-remaining <n>]  Exit 1 if any provider is below n% remaining (default 0)
  quota login                        Show provider connection status
  quota serve [--port <n>] [--strict]  Run as a Stoke (stokegate.com) pre_request plugin webhook
  quota --json                       Machine-readable JSON output
  quota --help                       This help

PROVIDERS (MVP)
  Claude Code        reads local usage state from ~/.claude.json
  Codex             reads local usage state from ~/.codex
  Cursor            (coming soon)
  Grok              (coming soon)

PRIVACY
  Quota reads provider state locally. No data leaves your machine except
  direct calls you initiate to provider APIs. Config lives in ~/.quota.

  https://github.com/Ozperium/quota
`);
}

main().catch((err) => {
  console.error('quota: error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});