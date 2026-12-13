// ------------------------------------------------------------------------------------------------
//                credentialSources.test.ts - Every route a credential reaches OpenCode by is replaced; identities become aliases (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import test from 'node:test';

import type { AgentAuthenticationProgress } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { openCodeRecordingPath } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration,
  openCodeResumableSession, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { assertNoCredential, PLANTED, plantingFetch } from './support/planting.js';

import { applicationEnvironment } from './support/credentialApplicationEnvironment.js';

const sessionID = OPENCODE_TEST_SESSION;

test('an integration id and a login URL OpenCode lists with a credential: the ids are OpenCode\'s own, verbatim, its text replaced, and the login starts',
  { timeout: 30_000 }, async () => {
    const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
    const corp = { id: `corp_${PLANTED}`, name: 'Corp', connections: [{ type: 'env', name: 'CORP_TOKEN' }],
      methods: [{ type: 'oauth', id: 'browser', label: 'Corp browser' }] };
    const { home, env } = applicationEnvironment({ OPENAI_API_KEY: PLANTED });
    const harness = await createOpenCodeHarness({ events: ['native-turn'], credentialValue: PLANTED,
      integrations: { ...recorded, data: [...recorded.data, corp] },
      oauth: { [`corp_${PLANTED}:browser`]: { url: `https://auth.corp.example/authorize?state=${PLANTED}`, instructions: `Code ${PLANTED}` } } },
    { driverConfiguration: { credentials: 'harness-login', env }, options: { limits: { loginPollIntervalMs: 20 } } });
    try {
      await harness.instance.configuration!.listConfiguration();
      const readiness = await harness.checkReadiness();
      const authentication = (readiness.diagnostics?.data as { authentication?: { connections?: { integrationId?: string }[]; loginMethodIds?: string[] } })
        .authentication;
      assert.ok(authentication?.connections?.some((connection) => connection.integrationId === `corp_${PLANTED}`), 'readiness names the integration verbatim');
      assert.ok(authentication?.loginMethodIds?.includes(`corp_${PLANTED}:browser`));
      const port = harness.instance.adapter.authentication;
      assert.ok(port.kind === 'supported');
      const methods = await port.listMethods!();
      assertNoCredential('login method labels', methods.map((method) => method.label));
      assert.ok(methods.some((method) => method.methodId === `corp_${PLANTED}:browser`), 'the login is offered under OpenCode\'s own id');
      const progress: AgentAuthenticationProgress[] = [];
      for await (const output of port.start({ attemptId: 'login:url', flow: 'browser', methodId: `corp_${PLANTED}:browser` })) {
        if (output.kind !== 'authentication') continue;
        progress.push(output.progress);
        if (output.progress.status === 'awaiting_user') await port.cancel({ attemptId: 'login:url' });
      }
      const waiting = progress.find((entry) => entry.status === 'awaiting_user');
      assert.equal(waiting?.interaction?.kind === 'browser' ? waiting.interaction.url : undefined, 'https://auth.corp.example/authorize?state=[REDACTED]');
      assertNoCredential('login progress', progress.map(({ providerLoginId: _id, ...text }) => text));
      assert.ok(harness.requests().some((entry) => entry.method === 'POST' && entry.path === `/api/integration/corp_${PLANTED}/connect/oauth`),
        'OpenCode received its own integration id');
    } finally {
      await harness.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

test('a session id that carries a credential is bound verbatim, never refused or altered', { timeout: 30_000 },
  async () => {
    const harness = await createOpenCodeHarness({ events: ['native-turn'], rootSessionId: `ses_${PLANTED}`, credentialValue: PLANTED },
      { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } } });
    const bindings: unknown[] = [];
    try {
      const session = await harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
        configuration: openCodeSelectedConfiguration(), onBindingCreated: (binding) => { bindings.push(binding); } });
      assert.deepEqual(bindings, [{ conversationId: `ses_${PLANTED}` }]);
      assert.equal(session.binding.conversationId, `ses_${PLANTED}`);
      await session.close({ reason: 'idle' });
    } finally {
      await harness.dispose();
    }
  });

test('session metadata reaches the application\'s marker as OpenCode holds it, the identifiers the marker wrote verbatim, and the session resumes',
  { timeout: 30_000 }, async () => {
  const checked: unknown[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], sessions: openCodeResumableSession({ owner: PLANTED }), credentialValue: PLANTED },
    { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } },
      options: { sessionMarker: { write: () => ({}), check: (metadata) => { checked.push(metadata); } } } });
  try {
    const session = await harness.resumeSession();
    assert.deepEqual(checked, [{ owner: PLANTED }]);
    assert.equal(session.binding.conversationId, OPENCODE_TEST_SESSION);
  } finally {
    await harness.dispose();
  }
});

test('a thrown error keeps its codes and class name as written though declared secrets spell their words, and its cause\'s text is replaced',
  { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: ['native-turn'], sessions: openCodeResumableSession() },
      { options: { extraSecretValues: ['marker', 'session', 'Error', PLANTED],
        sessionMarker: { write: () => ({}), check: () => { throw new Error(`the marker names ${PLANTED}`); } } } });
    try {
      const error = await harness.resumeSession().then(() => undefined, (caught: unknown) => caught) as Error & { reasonCode?: string; cause?: Error };
      assert.equal(error?.reasonCode, 'opencode_session_marker_refused');
      assert.equal(error?.name, 'OpenCodeSessionRuntimeError');
      assert.equal(error?.cause?.message, 'the [REDACTED] names [REDACTED]');
    } finally {
      await harness.dispose();
    }
  });

test('a request and its session and call ids that carry a credential reach the application verbatim, its text replaced, and OpenCode gets the answer',
  { timeout: 30_000 }, async () => {
    const id = `per_${PLANTED}`;
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'permission.asked', data: { id, sessionID, action: 'external_directory', resources: [`/tmp/${PLANTED}/*`], save: [],
        source: { type: 'tool', id: `call_${PLANTED}`, messageID: 'msg_tool0001' } } } },
      { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID, reply: 'once' } } },
    ])], credentialValue: PLANTED }, { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } } });
    try {
      const prompts: string[] = [];
      const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => {
        prompts.push(request.prompt);
        return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never };
      });
      assert.deepEqual(prompts, ['OpenCode asks for permission to use external_directory: /tmp/[REDACTED]/*']);
      const opened = outputs.find((output) => output.kind === 'event' && output.event.type === 'request.opened');
      assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
      assert.deepEqual([opened.event.providerRefs?.requestId, opened.event.providerRefs?.itemId], [id, `call_${PLANTED}`]);
      assert.deepEqual(opened.evidence?.data, { sessionID, requestID: id });
      assertNoCredential('the request\'s text', [opened.event.payload.request.prompt]);
      const replies = harness.requests().filter((entry) => entry.kind === 'request' && String(entry.path).endsWith(`/permission/${id}/reply`));
      assert.deepEqual(replies.map((entry) => entry.body?.decision), ['once']);
    } finally {
      await harness.dispose();
    }
  });

test('an OAuth attempt id that carries a credential is published verbatim, the login goes on, and the cancel reaches OpenCode\'s attempt',
  { timeout: 30_000 }, async () => {
    const fetch = plantingFetch((path, body) => path.endsWith('/connect/oauth')
      ? { ...(body as object), data: { ...(body as { data: object }).data, attemptID: `con_${PLANTED}` } } : body);
    const harness = await createOpenCodeHarness({ events: ['native-turn'], credentialValue: PLANTED },
      { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } }, options: { fetch, limits: { loginPollIntervalMs: 20 } } });
    try {
      const port = harness.instance.adapter.authentication;
      assert.ok(port.kind === 'supported');
      const progress: AgentAuthenticationProgress[] = [];
      for await (const output of port.start({ attemptId: 'login:planted', flow: 'browser', methodId: 'openai:chatgpt-browser' })) {
        if (output.kind !== 'authentication') continue;
        progress.push(output.progress);
        if (output.progress.status === 'awaiting_user') await port.cancel({ attemptId: 'login:planted' });
      }
      assertNoCredential('login', progress.map(({ providerLoginId: _id, ...text }) => text));
      assert.equal(progress.find((entry) => entry.status === 'awaiting_user')?.providerLoginId, `con_${PLANTED}`);
      assert.ok(harness.requests().some((entry) => entry.method === 'DELETE' && String(entry.path).endsWith(`/connect/oauth/con_${PLANTED}`)));
    } finally {
      await harness.dispose();
    }
  });

test('an OAuth attempt id that is, as a whole, a protected value is left out of the progress, and the application is told why, content-free',
  { timeout: 30_000 }, async () => {
    const fetch = plantingFetch((path, body) => path.endsWith('/connect/oauth')
      ? { ...(body as object), data: { ...(body as { data: object }).data, attemptID: PLANTED } } : body);
    const diagnostics: OpenCodeDiagnostic[] = [];
    const harness = await createOpenCodeHarness({ events: ['native-turn'], credentialValue: PLANTED },
      { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } },
        options: { fetch, limits: { loginPollIntervalMs: 20 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
    try {
      const port = harness.instance.adapter.authentication;
      assert.ok(port.kind === 'supported');
      const progress: AgentAuthenticationProgress[] = [];
      for await (const output of port.start({ attemptId: 'login:withheld', flow: 'browser', methodId: 'openai:chatgpt-browser' })) {
        if (output.kind !== 'authentication') continue;
        progress.push(output.progress);
        if (output.progress.status === 'awaiting_user') await port.cancel({ attemptId: 'login:withheld' });
      }
      const waiting = progress.find((entry) => entry.status === 'awaiting_user');
      assert.ok(waiting && !('providerLoginId' in waiting));
      assert.deepEqual(diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_login_id_withheld'),
        [{ reasonCode: 'opencode_login_id_withheld', exitCode: null, signal: null, stderrBytes: 0 }]);
      assert.ok(!JSON.stringify(diagnostics).includes(PLANTED));
    } finally {
      await harness.dispose();
    }
  });
