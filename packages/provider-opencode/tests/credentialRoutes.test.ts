// ------------------------------------------------------------------------------------------------
//                credentialRoutes.test.ts - Ordinary values whose names look like secrets change nothing (D32, checklist item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { assertSameReplay, readOutputs, type ReplayRecord } from './support/differential.js';
import { answerRequest, type DriveRecord } from './support/drives.js';
import { createOpenCodeHarness, openCodeTurn } from './support/harness.js';
import { publishedView } from './support/publishedView.js';

/** The values Grok's name pattern protected (MS008), and longer ones a name pattern would select the same way. */
const ORDINARY_ENVIRONMENTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'the values that altered Grok\'s text and refused its ids': {
    PASSWORD_MIN_LENGTH: '8', GCM_CREDENTIAL_STORE: 'cache', ACCESS_TOKEN_EXPIRE_MINUTES: '30', TMUX_PREFIX_KEY: 'C-a',
  },
  'longer ordinary values, a keybinding and a non-credential {env:NAME}': {
    GCM_CREDENTIAL_STORE: 'secretservice', PASSWORD_STORE_DIR: '/home/dev/.password-store', TMUX_PREFIX_KEY: 'ctrl+space',
    ACCESS_TOKEN_AUDIENCE: 'https://api.example.com', CORP_BASE_URL: 'https://llm.corp.example/v1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { corp: { settings: { baseURL: '{env:CORP_BASE_URL}' } } } }),
  },
};

/** A turn whose session ids, text, subagent, approval and question carry every value, as OpenCode would echo them. */
function turnCarrying(sessionID: string, values: readonly string[]): readonly OpenCodeRecordedEvent[] {
  const words = values.join(' ');
  const id = values.join('').replace(/[^A-Za-z0-9]/gu, '_');
  const message = { sessionID, assistantMessageID: `msg_${id}`, ordinal: 0 };
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: `msg_prompt_${id}`, sessionID, item: { type: 'user' } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: `msg_prompt_${id}` } } },
    { event: { type: 'session.created', data: { sessionID: `ses_child_${id}`, parentID: sessionID, title: `Check ${words}` } } },
    { event: { type: 'session.execution.started', data: { sessionID: `ses_child_${id}` } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID: `ses_child_${id}` } } },
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: `Settings: ${words}.` } } },
    { event: { type: 'session.text.ended', data: { ...message, text: `Settings: ${words}.` } } },
    { event: { type: 'permission.asked', data: { id: `per_${id}`, sessionID, action: 'read', resources: values.map((value) => `/etc/${value}`), save: [] } } },
    { gate: `permission:per_${id}`, event: { type: 'permission.replied', data: { requestID: `per_${id}`, sessionID, reply: 'once' } } },
    { event: { type: 'form.created', data: { form: { id: `frm_${id}`, sessionID, title: `Which of ${words}?`, metadata: { kind: 'mcp-elicitation' },
      fields: [{ key: 'choice', type: 'string', title: 'Value', options: values.map((value) => ({ value, label: value })) }] } } } },
    { gate: `form:frm_${id}`, event: { type: 'form.replied', data: { requestID: `frm_${id}`, sessionID, answer: { choice: values[0] } } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
  ];
}

async function replay(env: Readonly<Record<string, string>>, values: readonly string[]): Promise<ReplayRecord> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-ordinary-')));
  const sessionID = `ses_${values.join('_').replace(/[^A-Za-z0-9_]/gu, '_')}`;
  const harness = await createOpenCodeHarness({ events: [turnCarrying(sessionID, values)], rootSessionId: sessionID },
    { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...env } } });
  try {
    const session = await harness.createSession();
    const record: DriveRecord = { outputs: [], results: [] };
    const execution = session.startTurn(openCodeTurn(`Use ${values.join(' ')}`));
    for await (const output of execution.outputs) {
      record.outputs.push(output);
      if (output.kind === 'event' && output.event.type === 'request.opened') {
        record.results.push((await execution.resolveRequest({ resolution: answerRequest(output.event.payload.request) })).status);
      }
    }
    const { events: _events, ...view } = await publishedView(session, record.outputs);
    return { public: { binding: session.binding, outputs: readOutputs(record.outputs), results: record.results, view,
      readiness: await harness.checkReadiness(), catalog: await harness.instance.configuration!.listConfiguration() },
    writes: harness.requests().filter((entry) => entry.kind === 'request' && entry.method !== 'GET').map(({ method, path, body }) => ({ method, path, body })),
    roots: [harness.root, home] };
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

for (const [name, env] of Object.entries(ORDINARY_ENVIRONMENTS)) {
  test(`${name}, in the environment OpenCode receives, change nothing the instance publishes or writes`, { timeout: 60_000 }, async () => {
    const values = Object.entries(env).filter(([key]) => key !== 'OPENCODE_CONFIG_CONTENT').map(([, value]) => value);
    const configured = await replay(env, values);
    assert.deepEqual(configured.public.results, ['delivered', 'delivered'], 'the approval and the question reached the application and OpenCode');
    assertSameReplay(name, { credential: configured, ordinary: await replay({}, values) });
  });
}
