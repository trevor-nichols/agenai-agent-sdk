// ------------------------------------------------------------------------------------------------
//                variantHeldModel.test.ts - Under the model sentinel the variant field follows the live session's model (EP-20261205-001 A2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import { openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn, until } from './support/harness.js';
import { direct, fetchGate, LIMITS, writes } from './support/lifecycleScene.js';
import { catalog, ended, modelWrites, pair, select, SOL, TERRA, turns } from './support/variantScene.js';

const holding = (model: Readonly<Record<string, string>>) => ({ [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, model } });
const flat = (from: AgentConfigurationCatalog) => {
  const field = from.fields.find(({ key }) => key === 'variant');
  return field?.fieldKind === 'single_select' ? field.options.map(({ optionId }) => optionId) : [];
};
const SOL_MENU = ['high', 'low', 'max', 'medium', 'opencode-default', 'xhigh'];
const TERRA_MENU = ['high', 'low', 'max', 'medium', 'none', 'opencode-default', 'xhigh'];

// Spec: "Variant options under the model sentinel". Peer: another client's model write (injected order).
test('each listing under the model sentinel reads the live session: a model another client sets between two listings changes the variant '
  + 'menu, and a variant only that model lists is admitted and written to it', { timeout: 30_000 }, async (t) => {
  const harness = await createOpenCodeAttachHarness({ sessions: holding(pair(SOL, 'default')), events: [turns(1, 'peer')], resolveVariants: true });
  t.after(harness.dispose);
  const session = await harness.resumeSession();
  const first = flat(await catalog(session));
  const peer = await fetch(new URL(`/api/session/${OPENCODE_TEST_SESSION}/model`, harness.server().url), { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: pair(TERRA, 'default') }) });
  assert.equal(peer.status, 204, 'another client switched the model');
  const second = flat(await catalog(session));
  const selected = await select(session, 'variant', 'none');
  const events = await runOpenCodeTurn(session, openCodeTurn('On the other client\'s model', '1'));
  assert.deepEqual({ first, second, status: selected.status, writes: modelWrites(harness.requests), ended: ended(events) },
    { first: SOL_MENU, second: TERRA_MENU, status: 'completed', writes: [pair(TERRA, 'default'), pair(TERRA, 'none')], ended: 'completed' });
});

// Spec row: concrete variant selection with the model sentinel (the selected-field exception). Peer: another client's switch, injected between reads.
test('a variant the runtime admitted from the live session, whose model another client switches before the selection\'s write reads it, '
  + 'fails with opencode_variant_not_offered: the selection unchanged and nothing written', { timeout: 30_000 }, async (t) => {
  let armed = false;
  const peer = async () => {
    const answer = await globalThis.fetch(new URL(`/api/session/${OPENCODE_TEST_SESSION}/model`, harness.server().url), { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: pair(SOL, 'default') }) });
    assert.equal(answer.status, 204, 'another client switched the model');
  };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const answer = await globalThis.fetch(url, init);
    if (armed && (init?.method ?? 'GET') === 'GET' && new URL(String(url)).pathname === `/api/session/${OPENCODE_TEST_SESSION}`) {
      armed = false;
      await peer();
    }
    return answer;
  };
  const harness = await createOpenCodeAttachHarness({ sessions: holding(pair(TERRA, 'default')), events: [turns(1, 'between')], resolveVariants: true },
    { options: { fetch } });
  t.after(harness.dispose);
  const session = await harness.resumeSession();
  armed = true;
  const selected = await select(session, 'variant', 'none').catch((error: Error) => ({ status: `threw ${error.message}`, error: undefined }));
  const variant = (await catalog(session)).fields.find(({ key }) => key === 'variant')?.currentValue;
  assert.deepEqual({ status: selected.status, code: selected.error?.code, variant, writes: modelWrites(harness.requests) },
    { status: 'failed', code: 'opencode_variant_not_offered', variant: 'opencode-default', writes: [pair(SOL, 'default')] });
});

// EP D1 (no new candidate on an unknown menu). Peer: injected starting record with a model no catalog row describes.
test('a direct selection of a variant the live session\'s model has no listed menu for is not offered: a failed receipt, nothing written, '
  + 'the configuration unchanged', async (t) => {
  const harness = await createOpenCodeHarness({ sessions: holding({ providerID: 'openai', id: 'gpt-unlisted', variant: 'low' }),
    events: [turns(1, 'absent')] }, { native: true });
  t.after(harness.dispose);
  const session = await harness.resumeSession();
  const selected = await select(session, 'variant', 'high').catch((error: Error) => ({ status: `threw ${error.message}`, error: undefined }));
  const variant = (await catalog(session)).fields.find(({ key }) => key === 'variant')?.currentValue;
  assert.deepEqual({ status: selected.status, code: selected.error?.code, variant, writes: modelWrites(harness.requests) },
    { status: 'failed', code: 'opencode_variant_not_offered', variant: 'opencode-default', writes: [] });
});

// EP D7 (an admitted candidate passes an unknown write-time menu). Peer: injected model list change at the selection's read.
test('control: a variant admitted from the live model\'s listed menu is written as admitted when that model\'s row is gone from the write\'s '
  + 'read', async (t) => {
  const rows = (JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).models.data as { providerID: string; id: string }[])
    .filter(({ providerID, id }) => `${providerID}/${id}` !== TERRA);
  const harness = await createOpenCodeHarness({ sessions: holding(pair(TERRA, 'default')), events: [turns(1, 'admitted')], modelChanges: [{ models: rows }] });
  t.after(harness.dispose);
  const session = await harness.resumeSession();
  harness.armModelChange();
  const selected = await select(session, 'variant', 'none');
  const events = await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  assert.deepEqual({ status: selected.status, writes: modelWrites(harness.requests), ended: ended(events) },
    { status: 'completed', writes: [pair(TERRA, 'none')], ended: 'completed' });
});

// Spec: D11b (a selection the session's stop overtakes). Peer: the admission's read held by the client while the application closes.
test('a concrete variant whose admission read the session\'s close overtakes fails as that stop, with no setter written', { timeout: 30_000 },
  async () => {
    for (const kind of ['attached', 'spawned'] as const) {
      const gate = fetchGate((pathname, method) => pathname === `/api/session/${OPENCODE_TEST_SESSION}` && method === 'GET', { answerFirst: true });
      const harness = await direct(kind, { sessions: holding(pair(TERRA, 'default')), events: [turns(1, `closing-${kind}`)] } as never,
        { limits: LIMITS, fetch: gate.fetch });
      try {
        const session = await harness.resumeSession();
        gate.arm();
        const pending = select(session, 'variant', 'none');
        await gate.entered;
        const closing = session.close({ reason: 'idle' });
        gate.release();
        const result = await pending;
        await closing;
        assert.deepEqual({ kind, status: result.status, code: result.error?.code, setters: writes(harness, /\/(agent|model)$/u) },
          { kind, status: 'failed', code: 'opencode_provider_session_closed', setters: [] });
      } finally {
        gate.release();
        await harness.dispose();
      }
    }
  });

// EP D1 (the sentinel is exempt from membership). Peer: injected starting record.
test('selecting OpenCode default for the variant under the model sentinel takes no admission read: its job\'s read is the session\'s only one',
  async (t) => {
    const harness = await createOpenCodeHarness({ sessions: holding(pair(TERRA, 'high')), events: [turns(1, 'reset')] }, { native: true });
    t.after(harness.dispose);
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'variant', optionId: 'high' }]));
    const reads = () => harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'GET'
      && entry.path === `/api/session/${OPENCODE_TEST_SESSION}`).length;
    const before = reads();
    const selected = await select(session, 'variant', 'opencode-default');
    assert.deepEqual({ status: selected.status, reads: reads() - before, writes: modelWrites(harness.requests) }, { status: 'completed', reads: 1, writes: [] });
  });

test('a listing after the session\'s server exited starts no server and, its model unknown, offers only OpenCode default and the current '
  + 'variant', { timeout: 30_000 }, async (t) => {
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ sessions: holding(pair(TERRA, 'default')), events: [turns(1, 'lost')], exitWhenIdleMs: 50 },
    { options: { onDiagnostic: (row) => { diagnostics.push(row.reasonCode); } } });
  t.after(harness.dispose);
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'variant', optionId: 'high' }]));
  const running = flat(await catalog(session));
  await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  await until(() => diagnostics.includes('opencode_process_exited'), 'the server exited');
  const launches = () => harness.requests().filter((entry) => entry.kind === 'launch').length;
  const before = launches();
  const lost = flat(await catalog(session));
  assert.deepEqual({ running, lost, launched: launches() - before }, { running: TERRA_MENU, lost: ['high', 'opencode-default'], launched: 0 });
});
