// ------------------------------------------------------------------------------------------------
//                startCallbacks.test.ts - Start callbacks failing through the registry: reported once, OpenCode's work recorded and returned
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, openCodeTurn, until } from './support/harness.js';
import { outcome, RECORDED } from './support/lifecycleScene.js';

const FAILED = 'opencode_application_callback_failed';

test('through the registry a failing start callback is reported once and OpenCode\'s selection and turn still complete', { timeout: 20_000 }, async () => {
  const codes: string[] = [];
  const failures = () => codes.filter((code) => code === FAILED).length;
  const harness = await createOpenCodeHarness(RECORDED, { options: { onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); } } });
  try {
    const session = await harness.resumeSession();
    const configuration = (session as unknown as { configuration: { applyConfigurationSelection(input: unknown): Promise<{ status: string }> } }).configuration;
    const selected = await configuration.applyConfigurationSelection({
      onProviderExecutionStarted() { throw new Error('The application could not show the selection starting.'); },
      selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } },
    }).then(({ status }) => status, (error: Error) => error.name);
    await until(() => failures() === 1, 'the selection callback failure');
    const turn = outcome(await collectOpenCodeTurn(session, { ...openCodeTurn('Hello', 'start-callback'),
      onProviderExecutionStarted: () => Promise.reject(new Error('The application could not show the turn starting.')) as never }));
    await until(() => failures() === 2, 'the turn callback failure');
    assert.deepEqual({ selected, turn, failures: failures() }, { selected: 'completed', turn: 'completed', failures: 2 });
  } finally {
    await harness.dispose();
  }
});
