// ------------------------------------------------------------------------------------------------
//                ownerRestore.test.ts - Close puts back only what the provider owns, by OpenCode's answers, and says what it could not (lifecycle census)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, openCodeSelectedConfiguration, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';
import { LIMITS, RECORDED, selection, SERVERS, SESSION_PATH, writes } from './support/lifecycleScene.js';
import { request, wireFates } from './support/wireFates.js';

const TERRA = openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]);
const LUNA = { providerID: 'openai', id: 'gpt-6.1-luna', variant: 'default' };
const agents = (harness: Parameters<typeof writes>[0]) => writes(harness, /\/agent$/u).map((entry) => entry.body.agent);
const models = (harness: Parameters<typeof writes>[0]) => writes(harness, /\/model$/u).map((entry) => entry.body.model.id);

async function scene(create: (typeof SERVERS)[number][1], scenario: unknown = RECORDED) {
  const fates = wireFates();
  const diagnostics: string[] = [];
  const harness = await create(scenario as never, { options: { limits: LIMITS, fetch: fates.fetch, onDiagnostic: (item) => diagnostics.push(item.reasonCode) } });
  return { fates, diagnostics, harness };
}

for (const [kind, create] of SERVERS) {
  test(`a restore OpenCode ignored, on a ${kind} server, is reported not restored; one whose read-back fails, unconfirmed`, { timeout: 20_000 }, async () => {
    for (const fault of ['ignored', 'unread'] as const) {
      const { fates, diagnostics, harness } = await scene(create);
      try {
        const session = await harness.resumeSession();
        assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
        if (fault === 'ignored') fates.on(request('POST', '/agent', 'agent', 'build'), { kind: 'ignored' });
        else fates.on(({ method, path }) => method === 'GET' && path === SESSION_PATH && agents(harness).includes('build'), { kind: 'status', status: 500 }, 5);
        await session.close({ reason: 'idle' });
        assert.ok(diagnostics.includes(fault === 'ignored' ? 'opencode_settings_not_restored' : 'opencode_setting_unconfirmed'), `${fault}: ${diagnostics.join(',')}`);
      } finally {
        await harness.dispose();
      }
    }
  });

  test(`a switch OpenCode applied but answered 503, on a ${kind} server, is held as the provider's: the selection completes and close puts it back`,
    { timeout: 15_000 }, async () => {
    const { fates, harness } = await scene(create);
    try {
      const session = await harness.resumeSession();
      fates.on(request('POST', '/agent', 'agent', 'triage'), { kind: 'status', status: 503 });
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      await session.close({ reason: 'idle' });
      assert.deepEqual(agents(harness), ['triage', 'build']);
    } finally {
      await harness.dispose();
    }
  });

  test(`a restore OpenCode refuses, on a ${kind} server, leaves the other setting's restore to go on`, { timeout: 15_000 }, async () => {
    const { fates, diagnostics, harness } = await scene(create);
    try {
      const session = await harness.resumeSession(TERRA);
      assert.ok((await collectOpenCodeTurn(session, openCodeTurn('Owns the model'))).events.length > 0);
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      fates.on(request('POST', '/agent', 'agent', 'build'), { kind: 'status', status: 400, forward: false });
      await session.close({ reason: 'idle' });
      assert.deepEqual({ models: models(harness), notRestored: diagnostics.includes('opencode_settings_not_restored') },
        { models: ['gpt-6.1-terra', 'gpt-6.1-sol'], notRestored: true });
    } finally {
      await harness.dispose();
    }
  });

  test(`a session record OpenCode answers without the session, on a ${kind} server, is missing evidence: close reports the setting not restored`,
    { timeout: 15_000 }, async () => {
    const { fates, diagnostics, harness } = await scene(create);
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      fates.on(({ method, path }) => method === 'GET' && path === SESSION_PATH, { kind: 'rewrite', edit: () => ({}) }, 5);
      await session.close({ reason: 'idle' });
      assert.ok(diagnostics.includes('opencode_settings_not_restored'), diagnostics.join(','));
    } finally {
      await harness.dispose();
    }
  });

  test(`a setting found absent goes back, on a ${kind} server, to OpenCode's default as close reads it, not as it was`, { timeout: 15_000 }, async () => {
    const absent = { ...RECORDED, sessions: { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, model: RECORDED.sessions[OPENCODE_TEST_SESSION].model } },
      extraAgents: [...RECORDED.extraAgents, { id: 'review', name: 'Review', mode: 'primary' }] };
    const { fates, harness } = await scene(create, absent);
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      fates.on(request('GET', '/api/config'), { kind: 'rewrite',
        edit: (documents) => [...Array.isArray(documents) ? documents : [], { type: 'document', info: { default_agent: 'review' } }] }, 10);
      await session.close({ reason: 'idle' });
      assert.deepEqual(agents(harness), ['triage', 'review']);
    } finally {
      await harness.dispose();
    }
  });
}

/** Another client's write, straight to the attached OpenCode. */
async function peer(server: { url: string; password?: string }, setting: 'agent' | 'model', value: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json',
    ...(server.password ? { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString('base64')}` } : {}) };
  const answer = await globalThis.fetch(new URL(`${SESSION_PATH}/${setting}`, server.url), { method: 'POST', headers, body: JSON.stringify({ [setting]: value }) });
  assert.ok(answer.ok, `the peer's ${setting} write`);
}

test('a model another client sets while close puts the agent back stays theirs: close reads again before the model', { timeout: 15_000 }, async () => {
  const fates = wireFates();
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS, fetch: fates.fetch } });
  try {
    const session = await harness.resumeSession(TERRA);
    assert.ok((await collectOpenCodeTurn(session, openCodeTurn('Owns the model'))).events.length > 0);
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    fates.on(request('POST', '/agent', 'agent', 'build'), { kind: 'held' });
    const closing = session.close({ reason: 'idle' });
    await fates.arrived;
    await peer(harness.server(), 'model', LUNA);
    fates.release();
    await closing;
    assert.deepEqual(models(harness), ['gpt-6.1-terra', 'gpt-6.1-luna']);
  } finally {
    fates.release();
    await harness.dispose();
  }
});

test('a plan turn\'s end puts back only plan mode\'s agent: a model another client set during the turn stays', { timeout: 15_000 }, async () => {
  const fates = wireFates();
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS, fetch: fates.fetch } });
  try {
    const session = await harness.resumeSession(TERRA);
    fates.on(request('POST', '/prompt'), { kind: 'held' });
    const turn = collectOpenCodeTurn(session, openCodeTurn('Plan it', 'plan', 'plan'));
    await fates.arrived;
    await peer(harness.server(), 'model', LUNA);
    fates.release();
    await turn;
    assert.deepEqual({ agents: agents(harness), models: models(harness) }, { agents: ['plan', 'build'], models: ['gpt-6.1-terra', 'gpt-6.1-luna'] });
  } finally {
    fates.release();
    await harness.dispose();
  }
});
