// ------------------------------------------------------------------------------------------------
//                record-fixtures.ts - Recording spike entry point (not published) - Dependencies: Claude Agent SDK
// ------------------------------------------------------------------------------------------------
// Usage: tsx scripts/record-fixtures.ts <scenario...>. Writes raw recordings to /tmp/nhf-claude-spike/raw.
// Reads the credential from the inherited environment only; it is never written anywhere.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { SCENARIOS, BUNDLED } from './spike/scenarios.js';
import { RAW_ROOT } from './spike/workspace.js';

const require = createRequire(import.meta.url);
const sdkVersion = (JSON.parse(readFileSync(new URL('package.json', `file://${require.resolve('@anthropic-ai/claude-agent-sdk')}`), 'utf8')) as { version: string }).version;

import { RecordingSession } from './spike/session.js';

const live = new Set<RecordingSession>();
const original = RecordingSession.prototype.start;
RecordingSession.prototype.start = function start(this: RecordingSession, options) {
  live.add(this);
  return original.call(this, options);
};
for (const event of ['unhandledRejection', 'uncaughtException'] as const) {
  process.on(event, (error: Error) => {
    for (const session of live) {
      session.record('error', { phase: event, name: error?.name, message: String(error?.message).slice(0, 2000) });
      session.write(RAW_ROOT, { sdkVersion, partial: true });
    }
    process.stderr.write(`${event}: ${String(error?.message).slice(0, 500)}\n`);
    process.exit(1);
  });
}

for (const name of process.argv.slice(2)) {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`unknown scenario ${name}`);
  const started = Date.now();
  const session = await scenario(name);
  live.clear();
  const file = session.write(RAW_ROOT, { sdkVersion, bundledExecutable: BUNDLED.includes('claude-agent-sdk-') });
  const results = session.messages.filter((message) => message.type === 'result') as { subtype: string; total_cost_usd?: number }[];
  process.stdout.write(`${name}: ${session.events.length} events, ${results.map((r) => `${r.subtype}:$${r.total_cost_usd?.toFixed(4)}`).join(' ')} ${Date.now() - started}ms -> ${file}\n`);
}
