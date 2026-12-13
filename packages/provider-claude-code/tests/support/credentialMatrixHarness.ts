import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { CLAUDE_CODE_REMOTE_DIRECTORY } from '../../src/node/ambientClaude.js';
import { echoing, writeFiles } from './ambientTurns.js';
import type { CredentialMatrixScenario as Scenario } from './credentialSources.js';
import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './harness.js';

export const loopback = 'http://127.0.0.1:9';
export const server = (key: string, value: string) => ({ type: 'http', url: loopback, headers: { [key]: value } });
export const httpHooks = (key: string, value: string) => ({ PostToolUse: [{ hooks: [{ ...server(key, value), allowedEnvVars: ['MATRIX_VALUE'] }] }] });

function fixture(values: readonly string[], scenario: Scenario): ClaudeCodeSdkFixture {
  const base = echoing(values[0]!, scenario.settings, scenario.effective);
  const message = (entry: ClaudeCodeSdkFixture['events'][number]) =>
    entry.message as { type?: string; event?: { type?: string; delta?: { type?: string }; content_block?: { type?: string } } } | undefined;
  const begin = base.events.findIndex((entry) => message(entry)?.event?.content_block?.type === 'text');
  const delta = base.events.find((entry) => message(entry)?.event?.delta?.type === 'text_delta')!;
  const end = base.events.findIndex((entry, index) => index > begin && message(entry)?.event?.type === 'content_block_stop');
  const start = base.events[begin]!;
  const stop = base.events[end]!;
  const block = (entry: typeof start, index: number, frame: number, fields = {}) => ({ ...entry, message: { ...entry.message as object,
    uuid: `00000000-0000-4000-8000-${String(200000 + index * 3 + frame)}`.padEnd(36, '0'),
    event: { ...message(entry)?.event, index, ...fields } } });
  return { ...base, events: [
    ...base.events.slice(0, begin),
    ...values.flatMap((text, index) => [block(start, index, 0), block(delta, index, 1, { delta: { type: 'text_delta', text } }), block(stop, index, 2)]),
    ...base.events.slice(end + 1).filter((entry) => !scenario.skipSettingsReport || entry.action !== 'getSettings').map((entry) => entry.action === 'mcpServerStatus' ? { ...entry, result: scenario.servers ?? [] } : entry),
  ] };
}

export async function publish(t: TestContext, values: readonly string[], setup: (home: string) => Scenario): Promise<string[]> {
  const home = await temporaryDirectory(t);
  const scenario = setup(home);
  await writeFiles(home, scenario.homeFiles ?? {});
  if (scenario.remoteTokenFile) {
    const open = fs.promises.open;
    const native = join(CLAUDE_CODE_REMOTE_DIRECTORY, '.oauth_token');
    const local = join(home, scenario.remoteTokenFile);
    const mock = t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => open(args[0] === native ? local : args[0], args[1], args[2]));
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  }
  const { instance, directory } = await openTestInstance(t, [fixture(values, scenario)], {
    ...scenario.options, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...scenario.env },
  });
  await writeFiles(directory, scenario.projectFiles ?? {});
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  const streams = new Map<string, string>();
  for (const event of turn.events) {
    if (event.type === 'item.started' && event.payload.itemKind === 'assistant_message') {
      streams.set(event.payload.itemId, '');
    } else if (event.type === 'content.delta' && event.payload.streamKind === 'assistant_text') {
      const id = event.payload.itemId;
      assert.ok(streams.has(id), `Assistant text arrived before item ${id} started`);
      streams.set(id, streams.get(id)! + event.payload.delta);
    }
  }
  assert.ok(streams.size >= values.length, `Expected ${values.length} independent public assistant text items, got ${streams.size}`);
  return [...streams.values()].slice(0, values.length);
}

export const json = (value: unknown, needle: string, spelling: string) =>
  JSON.stringify(value).replaceAll(JSON.stringify(needle).slice(1, -1), () => spelling);
export const escaped = (value: string) => JSON.stringify(value).slice(1, -1).replaceAll('/', '\\u002f').replaceAll('N', '\\u004e');
export const reported = (definition: unknown, scope = 'project', name = 'matrix', source = scope) => ({ name, scope, source, status: 'failed', config: definition });
export function plugin(definition: unknown, sent: unknown, sensitive: boolean): Scenario {
  return {
    homeFiles: { '.claude/plugins/cache/test/matrix/1/.claude-plugin/plugin.json': {
      name: 'matrix', userConfig: { credential: { type: 'string', title: 'Fixture value', sensitive } }, mcpServers: { matrix: definition },
    } },
    servers: [reported(sent, 'dynamic', 'plugin:matrix:matrix', 'plugin')],
  };
}

