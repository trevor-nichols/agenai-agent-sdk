// ------------------------------------------------------------------------------------------------
//                mcpAuthStore.ts - Write Cursor MCP OAuth stores and publish native text past them
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs, { mkdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentOptions, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { createScriptedCursorSdk } from '../../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from '../support.js';
import { observations } from './mcpFixtures.js';
import { compatibility } from './recordings.js';

export const authDataDir = () => process.env.CURSOR_DATA_DIR ?? join(process.env.HOME!, '.cursor');

export async function authStore(t: TestContext, dataDir: string, project: string, content: string, name = 'mcp-auth.json') {
  const directory = join(dataDir, 'projects', project);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), content);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, name);
}

// One store whose every open takes `ms`, so each re-read of the stores outlasts the
// native callbacks around it. `opens` counts the reads, and `next` resolves when one begins.
export async function slowStore(t: TestContext, ms: number) {
  const store = await authStore(t, authDataDir(), 'a-slow-project',
    JSON.stringify({ server: { tokens: { access_token: 'test-value-0000-slow-store-token' } } }));
  const opener = fs.open;
  const waiting: (() => void)[] = [];
  let opens = 0;
  const mock = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    if (path === store) {
      opens++;
      for (const resolve of waiting.splice(0)) resolve();
      await delay(ms);
    }
    return Reflect.apply(opener, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return { get opens() { return opens; }, next: () => new Promise<void>((resolve) => { waiting.push(resolve); }) };
}

// Native text arrives as an MCP tool result and the assistant text after it; `during`
// runs inside Cursor's send, before either is produced.
export async function publishPastStore(text: string, during?: () => Promise<void>) {
  const reported: string[] = [];
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(text) });
  const scripted = during ? { ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
    const agent = await sdk.Agent.create(options);
    return { ...agent, async send(message: string | SDKUserMessage, sent?: SendOptions) {
      await during();
      return agent.send(message, sent);
    } };
  } } } : sdk;
  const { registry, instance } = await open({ settingSources: [], sdk: async () => scripted, onDiagnostic(entry) { reported.push(entry.reasonCode); } });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(rows.findLast((entry) => entry.type === 'turn.completed')?.payload.outcome, 'completed');
    return {
      rows,
      text: rows.flatMap((entry) => entry.type === 'content.delta' ? [entry.payload.delta] : []).join(''),
      warnings: rows.flatMap((entry) => entry.type === 'runtime.warning' ? [entry.payload.code] : []),
      reported,
    };
  } finally { await registry.dispose(); }
}
