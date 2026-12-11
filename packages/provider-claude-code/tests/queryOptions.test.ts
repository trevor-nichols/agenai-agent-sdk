// ------------------------------------------------------------------------------------------------
//                queryOptions.test.ts - Claude Code receives its own tools, prompt and settings (B3)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentSessionId } from '@agen-ai/agent-protocol';

import { FAKE_API_KEY, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';

/** Options that would block, alias, restrict or replace Claude Code's native features (ADR-0079). */
const FORBIDDEN = [
  'allowedTools', 'disallowedTools', 'toolAliases', 'agents', 'settingSources', 'strictMcpConfig', 'managedSettings', 'settings',
  'permissionPrompts', 'plugins', 'hooks', 'additionalDirectories', 'agentProgressSummaries',
  'promptSuggestions', 'enableFileCheckpointing', 'sandbox', 'skills', 'permissionPromptToolName', 'permissionMode',
];

test('a harness-login session passes exactly the native options, and nothing that disables Claude Code', { timeout: 20_000 }, async (t) => {
  const { instance, directory, sdk, executable } = await openTestInstance(t, ['questions'], { credentials: 'harness-login' });
  const { session } = await openTestSession(instance, directory);
  await session.close({ reason: 'shutdown' });
  const options = sdk.received.options[0]!;
  assert.deepEqual(Object.keys(options).sort(), [
    'abortController', 'canUseTool', 'cwd', 'env', 'forwardSubagentText', 'includeHookEvents', 'includePartialMessages',
    'onElicitation', 'onUserDialog', 'pathToClaudeCodeExecutable', 'sessionId', 'spawnClaudeCodeProcess', 'stderr',
    'supportedDialogKinds', 'systemPrompt', 'tools',
  ]);
  assert.deepEqual(options.tools, { type: 'preset', preset: 'claude_code' });
  assert.deepEqual(options.systemPrompt, { type: 'preset', preset: 'claude_code' });
  assert.equal(options.forwardSubagentText, true);
  assert.equal(options.pathToClaudeCodeExecutable, executable);
  assert.equal(options.cwd, directory);
  for (const key of FORBIDDEN) assert.equal(Object.hasOwn(options, key), false, key);
  assert.deepEqual(options.env, ['CLAUDE_CONFIG_DIR', 'HOME', 'PATH']);
});

test('the API-key route adds only ANTHROPIC_API_KEY; selections and limits pass as Claude\'s own options', { timeout: 20_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, ['questions'], {
    credentials: { apiKey: FAKE_API_KEY }, configDir: '/tmp/claude-config-for-test', clientApp: 'agen-ai-test/1.0',
    executionLimits: { maxTurns: 3, maxBudgetUsd: 0.5 },
  });
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-options'), workingDirectory: directory,
    configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('claude-configuration-2'), catalogRevision: 1, selections: [
      { key: 'effort', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'claude-default' } },
      { key: 'permission_mode', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'bypassPermissions' } },
    ] },
    onBindingCreated: () => undefined,
  });
  await session.close({ reason: 'shutdown' });
  const options = sdk.received.options[0]!;
  // The selection is applied by Claude's own setter after startup; only its documented launch companion is passed.
  assert.equal(Object.hasOwn(options, 'permissionMode'), false);
  assert.equal(options.allowDangerouslySkipPermissions, true);
  assert.deepEqual(sdk.received.controls.filter((control) => control.action === 'setPermissionMode').map((control) => control.args[0]), ['bypassPermissions']);
  assert.equal(Object.hasOwn(options, 'model'), false);
  assert.equal(Object.hasOwn(options, 'effort'), false);
  assert.equal(options.maxTurns, 3);
  assert.equal(options.maxBudgetUsd, 0.5);
  assert.deepEqual(options.env, ['ANTHROPIC_API_KEY', 'CLAUDE_AGENT_SDK_CLIENT_APP', 'CLAUDE_CONFIG_DIR', 'HOME', 'PATH']);
  for (const name of options.env as string[]) {
    assert.equal(/^(ANTHROPIC_BASE_URL|DISABLE_)/u.test(name), false, name);
  }
});

test('the configuration catalog offers claude-default per field and Claude\'s own values', { timeout: 20_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, ['config', 'questions']);
  const { session } = await openTestSession(instance, directory);
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  const catalog = await session.configuration.listConfiguration();
  const fields = Object.fromEntries(catalog.fields.map((field) => [field.key, field]));
  for (const key of ['model', 'effort', 'permission_mode']) {
    assert.equal((fields[key] as { currentValue: string }).currentValue, 'claude-default', key);
  }
  const models = (fields.model as unknown as { options: { optionId: string }[] }).options.map((option) => option.optionId);
  assert.ok(models.includes('haiku') && models.includes('sonnet') && models.includes('claude-default'));
  const modes = (fields.permission_mode as unknown as { options: { optionId: string }[] }).options.map((option) => option.optionId);
  // Claude reports `default`, the mode its `manual` choice applies: one option, not two.
  assert.deepEqual(modes.sort(), ['acceptEdits', 'auto', 'bypassPermissions', 'claude-default', 'dontAsk', 'manual', 'plan'].sort());
  const result = await session.configuration.applyConfigurationSelection({ selection: {
    key: 'model', expectedCatalogRevision: catalog.revision, expectedFieldRevision: fields.model!.revision,
    value: { fieldKind: 'single_select', optionId: 'sonnet' },
  } });
  assert.equal(result.status, 'completed');
  assert.deepEqual(sdk.received.controls.find((control) => control.action === 'setModel')?.args, ['sonnet']);
  await session.close({ reason: 'shutdown' });
  void runTestTurn;
});
