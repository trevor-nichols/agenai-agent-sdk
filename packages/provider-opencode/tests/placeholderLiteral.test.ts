// ------------------------------------------------------------------------------------------------
//                placeholderLiteral.test.ts - OpenCode's own `[REDACTED]` text is never a placeholder boundary (D56, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const CHILD = 'ses_placeholder_literal1';
/** A credential that ends with the placeholder's first character, written just before OpenCode's own literal `[REDACTED]`. */
const CREDENTIAL = 'Xk8#mQ2v9w[';

test('a bracket-edged credential beside OpenCode\'s literal placeholder is replaced, the literal\'s rest kept as OpenCode wrote it', { timeout: 30_000 },
  async () => {
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title: 'Login Xk8#mQ2v9w[REDACTED] done' } } },
      { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
    ])] }, { options: { extraSecretValues: [CREDENTIAL] } });
    try {
      const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Delegate'));
      const titles = new Set(events.flatMap((event) => (event.type === 'collaboration.updated' ? [event.payload.node.title] : [])));
      assert.deepEqual([...titles], ['Login [REDACTED]REDACTED] done']);
      assert.ok(events.every((event) => !JSON.stringify(event).includes(CREDENTIAL)));
    } finally {
      await harness.dispose();
    }
  });
