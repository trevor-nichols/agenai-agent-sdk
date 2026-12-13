// ------------------------------------------------------------------------------------------------
//                refusedSelection.test.ts - A selection OpenCode refuses is a failed result, and the session stays usable (rounds 21 and 22 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeRefusedSelection } from '../src/node/sessionSettings.js';
import { OpenCodeTransportError } from '../src/node/transport/client.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn, until } from './support/harness.js';

type Session = Awaited<ReturnType<Awaited<ReturnType<typeof createOpenCodeHarness>>['createSession']>>;
type Result = Readonly<{ status: string; error?: Readonly<{ code: string; message: string }> }>;
type Catalog = Readonly<{ fields: readonly Readonly<{ key: string; currentValue?: string }>[] }>;

const configuration = (session: Session) => (session as unknown as { configuration: {
  applyConfigurationSelection(input: unknown): Promise<Result>; listConfiguration(): Catalog | Promise<Catalog> } }).configuration;
const select = (session: Session, key: string, optionId: string) => configuration(session).applyConfigurationSelection({ selection: {
  key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } } });
const review = { id: 'review', name: 'Review', mode: 'primary' };

test('a switch OpenCode 2.2.5 refuses before applying it (payload validation, authorization, a missing session) is a failed '
  + 'selection with OpenCode\'s status and error tag; the session keeps its configuration and its next turn runs', { timeout: 60_000 }, async () => {
  for (const [refusal, code, tag] of [[400, 'opencode_transport_invalid_request', 'InvalidRequestError'],
    [401, 'opencode_transport_unauthorized', 'UnauthorizedError'], [404, 'opencode_transport_not_found', 'SessionNotFoundError']] as const) {
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_refused_selection')], extraAgents: [review],
      rejectedAgents: ['review'], refusal });
    try {
      const session = await harness.createSession();
      const result = await select(session, 'agent', 'review');
      assert.equal(result.status, 'failed', String(refusal));
      assert.equal(result.error?.code, code);
      assert.equal(result.error?.message, `OpenCode refused the selected setting (HTTP ${refusal}, ${tag}); the session keeps its previous configuration.`);
      const events = await runOpenCodeTurn(session, openCodeTurn('Work', '1'));
      assert.equal(events.at(-1)?.type, 'turn.completed', String(refusal));
    } finally {
      await harness.dispose();
    }
  }
});

test('a switch OpenCode answered, whose read-back then fails, is no refusal: the selection completes as possibly applied, and the '
  + 'next turn says OpenCode did not confirm it', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_unconfirmed_selection')], extraAgents: [review],
    unreadAfterSwitches: 1 });
  try {
    const session = await harness.createSession();
    assert.deepEqual(await select(session, 'agent', 'review'), { status: 'completed' });
    const catalog = await configuration(session).listConfiguration();
    assert.equal(catalog.fields.find((field) => field.key === 'agent')?.currentValue, 'review');
    const events = await runOpenCodeTurn(session, openCodeTurn('Work', '1'));
    const warnings = events.flatMap((event) => (event.type === 'runtime.warning' ? [(event.payload as { code: string }).code] : []));
    assert.ok(warnings.includes('opencode_setting_unconfirmed'), JSON.stringify(warnings));
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});

test('a selection is the session\'s configuration only once OpenCode accepts it: while OpenCode has not answered a switch it then '
  + 'refuses, the catalog shows the agent before it, and after the refusal too', { timeout: 30_000 }, async () => {
  const held = { sent: false, release: () => undefined as void };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/agent')) {
      held.sent = true;
      await new Promise<void>((resolve) => { held.release = resolve; });
    }
    return globalThis.fetch(url, init);
  };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_refused_in_flight')], extraAgents: [review], rejectedAgents: ['review'] },
    { options: { fetch } });
  try {
    const session = await harness.createSession();
    const agent = async () => (await configuration(session).listConfiguration()).fields.find((field) => field.key === 'agent')?.currentValue;
    const before = await agent();
    const selecting = select(session, 'agent', 'review');
    // A failed assertion below leaves the selection to end with the harness, as canceled.
    selecting.catch(() => undefined);
    await until(() => held.sent, 'the switch sent');
    assert.equal(await agent(), before, 'not the configuration while OpenCode has not answered');
    held.release();
    assert.equal((await selecting).status, 'failed');
    assert.equal(await agent(), before);
  } finally {
    held.release();
    await harness.dispose();
  }
});

test('an HTTP refusal the settings writer did not receive for its own write, a session read\'s before or after it, is no refused selection', () => {
  for (const status of [400, 404, 503]) {
    assert.equal(openCodeRefusedSelection(new OpenCodeTransportError('invalid_request', 'session.get', { status, sourceTag: 'InvalidRequestError' })), undefined);
  }
});
