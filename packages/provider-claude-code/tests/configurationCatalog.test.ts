// ------------------------------------------------------------------------------------------------
//                configurationCatalog.test.ts - Claude Code's full catalog before any session (D35, D34)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { loadClaudeCodeFixture, writeScriptedClaude, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession, temporaryDirectory } from './support/harness.js';

const config = loadClaudeCodeFixture('config');
const initialization = config.events.find((event) => event.kind === 'client_result' && event.action === 'initializationResult')!;
const recordedModels = (initialization.result as { models: Record<string, unknown>[] }).models;
const FORBIDDEN = ['allowedTools', 'disallowedTools', 'settingSources', 'strictMcpConfig', 'settings', 'plugins', 'hooks', 'agents',
  'persistSession', 'sandbox', 'skills', 'permissionPromptToolName', 'canUseTool', 'onElicitation'];

/** A short-lived query's recording: Claude's own initialization answer, with the models given. */
function discoveryFixture(models: readonly Record<string, unknown>[] = recordedModels,
  extra: ClaudeCodeSdkFixture['events'] = []): ClaudeCodeSdkFixture {
  return { scenario: 'discovery', events: [{ ...initialization, result: { ...(initialization.result as object), models } }, ...extra] };
}

type Catalog = { revision: number; fields: { key: string; currentValue: string; options: { optionId: string; label: string }[] }[] };
const field = (catalog: Catalog, key: string) => catalog.fields.find((entry) => entry.key === key)!;
const optionIds = (catalog: Catalog, key: string) => field(catalog, key).options.map((option) => option.optionId);

test('before any session the instance catalog lists Claude\'s own models and efforts from a closed short-lived query', async (t) => {
  const { instance, sdk, directory } = await openTestInstance(t, [discoveryFixture()]);
  const catalog = await instance.configuration!.listConfiguration() as unknown as Catalog;
  assert.deepEqual(optionIds(catalog, 'model').sort(), ['claude-default', ...recordedModels.map((model) => model.value as string)].sort());
  assert.deepEqual(optionIds(catalog, 'effort').sort(), ['claude-default', 'high', 'low', 'max', 'medium', 'xhigh']);
  assert.equal(field(catalog, 'model').options.find((option) => option.optionId === 'opus')?.label, 'Opus');
  const options = sdk.received.options[0]!;
  assert.equal(options.cwd, directory);
  assert.deepEqual(options.tools, { type: 'preset', preset: 'claude_code' });
  for (const key of FORBIDDEN) assert.equal(Object.hasOwn(options, key), false, key);
  assert.ok(sdk.received.controls.some((control) => control.action === 'close'), 'the discovery query was closed');
  await instance.configuration!.listConfiguration();
  assert.equal(sdk.received.options.length, 1, 'the list is cached per instance');
});

test('a session\'s own initialization refreshes the instance catalog', async (t) => {
  const { instance, directory } = await openTestInstance(t, [discoveryFixture(recordedModels.slice(0, 2)), 'config']);
  assert.equal(optionIds(await instance.configuration!.listConfiguration() as unknown as Catalog, 'model').length, 3);
  const { session } = await openTestSession(instance, directory);
  assert.equal(optionIds(await instance.configuration!.listConfiguration() as unknown as Catalog, 'model').length, 6);
  await session.close({ reason: 'shutdown' });
});

test('initialization without models asks supportedModels(), which in SDK 0.3.328 answers the same cached list', async (t) => {
  const supported = config.events.find((event) => event.kind === 'client_result' && event.action === 'supportedModels')!;
  const { instance, sdk } = await openTestInstance(t, [discoveryFixture([], [supported])]);
  const catalog = await instance.configuration!.listConfiguration() as unknown as Catalog;
  assert.deepEqual(optionIds(catalog, 'model'), ['claude-default']);
  assert.ok(sdk.received.controls.some((control) => control.action === 'supportedModels'));
});

test('a sign-out discovers the catalog again for the account Claude reports next', async (t) => {
  const directory = await temporaryDirectory(t);
  const claude = await writeScriptedClaude(join(directory, 'bin'), { home: join(directory, '.claude'), account: 'subscription' });
  const { instance, sdk } = await openTestInstance(t, [discoveryFixture(recordedModels.slice(0, 1)), discoveryFixture()], {
    credentials: 'harness-login', pathToClaudeCodeExecutable: claude.path, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') },
  });
  const before = await instance.configuration!.listConfiguration() as unknown as Catalog;
  assert.equal(optionIds(before, 'model').length, 2);
  const authentication = instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  if (authentication.kind !== 'supported') return;
  assert.equal((await authentication.signOut!()).status, 'completed');
  const after = await instance.configuration!.listConfiguration() as unknown as Catalog;
  assert.equal(optionIds(after, 'model').length, 6);
  assert.ok(after.revision > before.revision);
  assert.equal(sdk.received.options.length, 2);
});

test('a failed discovery fails the read with one content-free diagnostic', async (t) => {
  const { instance, diagnostics } = await openTestInstance(t, []);
  await assert.rejects(Promise.resolve(instance.configuration!.listConfiguration()));
  const failures = diagnostics.filter((entry) => (entry as { reasonCode: string }).reasonCode === 'claude_code_catalog_discovery_failed');
  assert.equal(failures.length, 1);
  assert.deepEqual(Object.keys(failures[0] as object).sort(), ['exitCode', 'harnessLogs', 'reasonCode', 'signal', 'stderrBytes']);
});
