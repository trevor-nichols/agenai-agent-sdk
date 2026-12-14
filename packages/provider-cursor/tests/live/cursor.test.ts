// ------------------------------------------------------------------------------------------------
//                cursor.test.ts - Opt-in native Cursor qualification
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession } from '@agen-ai/agent-runtime';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';
import { CURSOR_PROVIDER_DESCRIPTION, CURSOR_PROVIDER_KEY } from '../../src/index.js';
import { createCursorProviderDriver, type CursorProviderOptions } from '../../src/node/index.js';
import { assertFixtureEnvironment, fixtureEnvironment, installFixtureEnvironment, protectFixtureHome } from '../support/fixtureEnvironment.mjs';
import { assertLiveDependentOptions } from '../support/liveDependentOptions.js';

const apiKeyVariables = CURSOR_PROVIDER_DESCRIPTION.authentication.apiKey;
// The wildcard live launcher must never add the general smoke's prompts or
// browser challenge to an attended, budgeted selection exercise.
const settings = readLiveSmokeSettings(CURSOR_PROVIDER_KEY, {
  apiKeyVariables, ...(process.env.AGEN_AI_CURSOR_SELECTION_PROOF === '1' ? { env: {} } : {}),
});
const ownerAttending = process.env.AGEN_AI_CURSOR_OWNER_ATTENDING === '1';
const instanceId = parseAgentInstanceId('cursor-live');
const definitions = [{ providerKey: CURSOR_PROVIDER_KEY, instanceId, driverConfiguration: {} }];
const apiKey = settings.enabled ? apiKeyVariables.map((name) => process.env[name]).find((value) => value?.trim()) : undefined;
// A fresh home makes Cursor fetch the account's marketplace plugins before the first model call.
const timeout = 900_000;

async function qualification(t: TestContext, credentials: CursorProviderOptions['credentials'], attended: boolean) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'agenai-cursor-live-')));
  const original = { ...process.env };
  let unprotect: (() => void) | undefined;
  try {
    const testHome = credentials === 'harness-login' && !attended ? process.env.AGEN_AI_CURSOR_LIVE_HOME : join(cwd, 'home');
    assert(testHome, 'Set AGEN_AI_CURSOR_LIVE_HOME to the isolated home with the owner’s Cursor SDK login.');
    const env = fixtureEnvironment(testHome, cwd);
    for (const name of Object.keys(process.env)) if (name.startsWith('CURSOR_') && name !== 'CURSOR_API_KEY') delete process.env[name];
    installFixtureEnvironment(env);
    assertFixtureEnvironment();
    unprotect = protectFixtureHome();
    await qualify(t, cwd, credentials, attended);
  } finally {
    unprotect?.();
    for (const name of Object.keys(process.env)) if (!Object.hasOwn(original, name)) delete process.env[name];
    Object.assign(process.env, original);
    await rm(cwd, { recursive: true, force: true });
  }
}

async function qualify(t: TestContext, cwd: string, credentials: CursorProviderOptions['credentials'], attended: boolean) {
  await mkdir(join(cwd, '.cursor', 'agents'), { recursive: true });
  await writeFile(join(cwd, '.cursor', 'agents', 'reviewer.md'),
    '---\nname: reviewer\ndescription: Verify the fixture color\n---\nRead smoke.txt and report its color.\n');
  const registry = await createAgentProviderRegistry({
    drivers: [createCursorProviderDriver({ credentials })], definitions,
  });
  const instance = registry.requireInstance(instanceId);
  try {
    const auth = instance.adapter.authentication;
    if (attended) {
      assert.equal(auth.kind, 'supported');
      if (auth.kind !== 'supported') throw new Error('Cursor browser login unavailable.');
      const before = await registry.checkReadiness(instanceId);
      assert.equal(before.status, 'missing_credentials', 'Use a throwaway HOME and unset Cursor API-key variables for attended login.');
      const signal = AbortSignal.timeout(timeout);
      const outputs = auth.start({ attemptId: 'cursor-live-login', flow: 'browser', signal });
      let completed = false;
      for await (const output of outputs) {
        if (output.kind !== 'authentication') continue;
        if (output.progress.status === 'awaiting_user') process.stdout.write(`${output.progress.verificationUrl}\n`);
        if (output.progress.status === 'completed') completed = true;
      }
      assert.equal(completed, true);
    }
    try {
      const readiness = await registry.checkReadiness(instanceId);
      const model = process.env.AGEN_AI_LIVE_SMOKE_MODEL ?? 'composer-2.5';
      const needsModel = readiness.reason?.code === 'cursor_model_required';
      if (needsModel) {
        const catalog = await instance.configuration?.listConfiguration();
        assertLiveDependentOptions(t, catalog, false);
        const field = catalog?.fields.find(({ key }) => key === 'model');
        assert(field?.fieldKind === 'single_select' && field.options.some(({ optionId }) => optionId === model));
      } else assert.equal(readiness.status, 'ready', readiness.reason?.code);
      if (!needsModel) assertLiveDependentOptions(t, await instance.configuration?.listConfiguration(), true);
      assert.equal(typeof readiness.version, 'string');
      const signedIn = await instance.authenticationState?.read();
      t.diagnostic(JSON.stringify({ authentication: signedIn?.method }));
      assert.equal(signedIn?.method, credentials === 'harness-login' ? 'harness_login' : 'api_key');
      const revisions = {
        kind: 'selected' as const, revision: parseAgentConfigurationRevisionId('selected:live'), catalogRevision: 1,
        selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select' as const,
          optionId: model } }],
      };
      const open = { sessionId: parseAgentSessionId('cursor-live-session'), workingDirectory: cwd, configuration: revisions };
      const session = await Promise.resolve(instance.adapter.createSession({ ...open, onBindingCreated() {} })).catch(() => {
        throw new Error('Cursor local agent creation failed. Check Cursor account entitlement.');
      });
      async function run(session: AgentProviderSession, name: string, prompt: string) {
        const execution = session.startTurn({
          turnId: parseAgentTurnId(name), interactionMode: 'default', parts: [{ type: 'text', text: prompt }],
          signal: AbortSignal.timeout(timeout),
        });
        const kinds = new Set<string>();
        let outcome: string | undefined;
        for await (const output of execution.outputs) {
          if (output.kind !== 'event') continue;
          const event = output.event;
          if (event.type === 'item.completed') kinds.add(event.payload.itemKind);
          if (event.type === 'collaboration.updated' || event.type === 'usage.observed' || event.type === 'request.opened') kinds.add(event.type);
          if (event.type === 'turn.completed') outcome = event.payload.outcome;
        }
        assert.equal(outcome, 'completed');
        assert.equal(kinds.has('request.opened'), false);
        return kinds;
      }
      let captured: Set<string>;
      try {
        captured = await run(session, 'cursor-live-first', 'Use a shell command to print cursor-smoke. Use the write tool to create smoke.txt containing green. Invoke the project reviewer subagent. Reply briefly.');
        for (const kind of ['command_execution', 'file_change', 'collaboration.updated', 'usage.observed']) assert.equal(captured.has(kind), true, kind);
        assert.equal((await readFile(join(cwd, 'smoke.txt'), 'utf8')).trim(), 'green');
      } finally { assert.ok(await session.close({ reason: 'other' }) === undefined, 'Cursor session cleanup completed.'); }
      if (instance.adapter.resumption.kind !== 'supported') throw new Error('Cursor session resume is unavailable.');
      const resumed = await instance.adapter.resumption.resumeSession({ ...open, sessionId: parseAgentSessionId('cursor-live-resumed'), binding: session.binding });
      try { await run(resumed, 'cursor-live-followup', 'Reply with the fixture color.'); }
      finally { assert.ok(await resumed.close({ reason: 'other' }) === undefined, 'Cursor resumed session cleanup completed.'); }
      process.stdout.write(`${JSON.stringify({ version: readiness.version, credentialSource: credentials === 'harness-login' ? 'stored_login' : 'api_key_option', observations: [...captured] })}\n`);
    } finally {
      if (attended && auth.kind === 'supported') {
        assert.equal((await auth.signOut?.())?.status, 'completed');
        assert.equal((await registry.checkReadiness(instanceId)).status, 'missing_credentials');
      }
    }
  } finally {
    assert.ok(await registry.dispose() === undefined, 'Cursor instance cleanup completed.');
  }
}

test('Cursor local run with explicit API key', {
  timeout, skip: !settings.enabled || !apiKey || settings.credentials === 'harness-login',
}, async (t) => {
  await qualification(t, { apiKey: apiKey! }, false);
});
test('Cursor local run with the owner’s stored login', {
  timeout, skip: !settings.enabled || !ownerAttending || !!apiKey || settings.credentials === 'api-key',
}, async (t) => {
  await qualification(t, 'harness-login', false);
});
test('Cursor owner-attended login and sign-out in an isolated home', {
  timeout, skip: !settings.enabled || !ownerAttending || settings.loginFlow !== 'browser' || !!apiKey || settings.credentials === 'api-key',
}, async (t) => {
  await qualification(t, 'harness-login', true);
});
