// ------------------------------------------------------------------------------------------------
//                credentialIdentifiers.test.ts - Ids that differ only in a credential are OpenCode's own, verbatim, each routed (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentProviderConversationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { openCodeRecordingPath } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeResumableSession,
  openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const FIRST = 'sk_first_fake_credential_000000000001';
const SECOND = 'sk_second_fake_credential_00000000002';

test('two OpenCode logins whose ids differ only in a credential are listed by OpenCode\'s own ids, and each starts its own integration\'s login',
  { timeout: 30_000 }, async () => {
    const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
    const corp = (secret: string) => ({ id: `corp_${secret}`, name: 'Corp', connections: [], methods: [{ type: 'oauth', id: 'browser', label: 'Corp browser' }] });
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-alias-')));
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), OPENAI_API_KEY: FIRST,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { corp: { settings: { apiKey: SECOND } } } }) };
    const harness = await createOpenCodeHarness({ events: ['native-turn'], credentialValue: FIRST,
      integrations: { ...recorded, data: [...recorded.data, corp(FIRST), corp(SECOND)] },
      oauth: { [`corp_${SECOND}:browser`]: { url: 'https://auth.corp.example/authorize', instructions: 'Sign in' } } },
    { driverConfiguration: { credentials: 'harness-login', env }, options: { limits: { loginPollIntervalMs: 20 } } });
    try {
      const port = harness.instance.adapter.authentication;
      assert.ok(port.kind === 'supported');
      const listed = (await port.listMethods!()).filter((method) => method.methodId.startsWith('corp_')).map((method) => method.methodId);
      assert.deepEqual(listed, [`corp_${FIRST}:browser`, `corp_${SECOND}:browser`]);
      const statuses: string[] = [];
      for await (const output of port.start({ attemptId: 'login:second', flow: 'browser', methodId: listed[1]! })) {
        if (output.kind !== 'authentication') continue;
        statuses.push(output.progress.status);
        if (output.progress.status === 'awaiting_user') await port.cancel({ attemptId: 'login:second' });
      }
      assert.deepEqual(statuses.slice(0, 1), ['awaiting_user']);
      assert.deepEqual(harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'POST' && String(entry.path).endsWith('/connect/oauth'))
        .map((entry) => entry.path), [`/api/integration/corp_${SECOND}/connect/oauth`]);
    } finally {
      await harness.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

test('two turns whose prompt ids differ only in a credential publish OpenCode\'s own anchors, and a branch through the first forks OpenCode\'s first turn',
  { timeout: 30_000 }, async () => {
    const turns = [...openCodeSyntheticTurn([], `msg_${FIRST}`), ...openCodeSyntheticTurn([], `msg_${SECOND}`)];
    const harness = await createOpenCodeHarness({ events: [turns], credentialValue: FIRST, sessions: openCodeResumableSession(),
      messages: { [OPENCODE_TEST_SESSION]: [{ id: `msg_${FIRST}`, type: 'user' }, { id: `msg_${SECOND}`, type: 'user' }] }, forkSessionId: 'ses_forked00000001' },
    { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: FIRST, OPENCODE_API_KEY: SECOND } } } });
    try {
      const session = await harness.createSession();
      const anchors: string[] = [];
      for (const turn of ['1', '2']) {
        const end = (await collectOpenCodeTurn(session, openCodeTurn('Work', turn))).events.at(-1);
        anchors.push(String(end?.providerRefs?.historyAnchor));
      }
      assert.deepEqual(anchors, [`msg_${FIRST}`, `msg_${SECOND}`]);
      const branching = harness.instance.adapter.branching;
      assert.ok(branching.kind === 'through_turn');
      const branched = await branching.branchSession({ sessionId: parseAgentSessionId('opencode-branch-1'),
        workingDirectory: harness.workspace, configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined,
        source: { sessionId: OPENCODE_TEST_SESSION_ID, binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) },
          throughTurn: { turnId: parseAgentTurnId('1'), historyAnchor: parseAgentProviderHistoryAnchor(anchors[0]!) } } });
      await branched.close({ reason: 'idle' });
      const forks = harness.requests().filter((entry) => entry.kind === 'request' && String(entry.path).endsWith('/fork'));
      assert.deepEqual(forks.map((entry) => [entry.path, entry.body?.before]), [[`/api/session/${OPENCODE_TEST_SESSION}/fork`, `msg_${SECOND}`]],
        'the fork copies OpenCode\'s first turn, up to the prompt after it');
    } finally {
      await harness.dispose();
    }
  });
