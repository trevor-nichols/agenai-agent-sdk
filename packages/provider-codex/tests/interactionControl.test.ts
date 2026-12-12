// ------------------------------------------------------------------------------------------------
//                interactionControl.test.ts - Codex native configuration catalog and session selection - Dependencies: configurationCatalog, codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyCodexConfigurationSelection,
  codexSessionSelections,
  createCodexConfigurationCatalog,
} from '../src/node/configurationCatalog.js';
import { CODEX_OPERATION_CATALOG } from '../src/node/interactionCatalog.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

test('Without the installed Codex settings every field offers Codex default and no AgenAI model list', () => {
  const fields = createCodexConfigurationCatalog().fields;
  assert.deepEqual(fields.map((field) => [
    field.key,
    field.fieldKind === 'single_select' ? field.currentValue : null,
    field.fieldKind === 'single_select' ? field.options.map(({ optionId }) => optionId) : null,
  ]), [
    ['approval_policy', 'codex-default', ['codex-default', 'never', 'on-request']],
    ['approvals_reviewer', 'codex-default', ['auto_review', 'codex-default', 'user']],
    ['model', 'codex-default', ['codex-default']],
    ['permission_profile', 'codex-default', ['codex-default']],
    ['reasoning_effort', 'codex-default', ['codex-default']],
    ['sandbox_mode', 'codex-default', ['codex-default', 'danger-full-access', 'read-only', 'workspace-write']],
  ]);
  assert.deepEqual(CODEX_OPERATION_CATALOG.operations.map(({ operationId }) => operationId), ['compact-context']);
});

test('Codex native permission selections add to the session and reject values Codex does not accept', () => {
  const selected = applyCodexConfigurationSelection(codexTestConfiguration(), {
    key: 'sandbox_mode',
    expectedCatalogRevision: 1,
    expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'danger-full-access' },
  });
  assert.equal(
    createCodexConfigurationCatalog({ configuration: selected }).fields.find(({ key }) => key === 'sandbox_mode')?.currentValue,
    'danger-full-access',
  );
  for (const [key, optionId] of [['approval_policy', 'untrusted'], ['approval_policy', 'granular'],
    ['approvals_reviewer', 'guardian_subagent']] as const) {
    assert.throws(() => applyCodexConfigurationSelection(selected, {
      key, expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId },
    }), /not offered/u);
    assert.throws(() => codexSessionSelections(codexTestConfiguration('codex-native-value', { [key]: optionId })),
      /not a Codex value/u);
  }
  assert.throws(() => codexSessionSelections(codexTestConfiguration('codex-unknown', { notify: 'off' })),
    /unknown field/u);
});

test('Codex session configuration reports execution start before mutation', async (t) => {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-configuration-observer' } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const input = codexSessionInput(harness, { sessionId: 'codex-configuration-observer-session' });
  const session = await harness.adapter.createSession(input);
  let openAtExecutionStart: boolean | undefined;
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  assert.deepEqual(
    await session.configuration.applyConfigurationSelection({
      selection: {
        key: 'sandbox_mode',
        expectedCatalogRevision: 1,
        expectedFieldRevision: 1,
        value: { fieldKind: 'single_select', optionId: 'read-only' },
      },
      onProviderExecutionStarted: () => {
        openAtExecutionStart = !codex.killed();
      },
    }),
    { status: 'completed' },
  );
  assert.equal(openAtExecutionStart, true);
  // The selection waits for the next request that carries it: nothing restores the thread or stops Codex before.
  assert.equal(codex.killed(), false);
  assert.equal(codexSessionSelections(input.configuration).get('sandbox_mode'), undefined);
  const selected = await session.configuration.listConfiguration();
  assert.equal(selected.fields.find(({ key }) => key === 'sandbox_mode')?.currentValue, 'read-only');
  await session.close({ reason: 'other' });
});
