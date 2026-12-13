// ------------------------------------------------------------------------------------------------
//                grokBuildLive.live.test.ts - Opt-in real API-key and existing-login turns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId, type AgentEvent, type AgentTurnInputPart } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession } from '@agen-ai/agent-runtime';
import { GROK_BUILD_PROVIDER_KEY } from '@agen-ai/provider-grok-build';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';

import { apiKey, binaryPath, skipLiveRoute } from './settings.js';

const timeout = 300_000;
const requestTimeoutMs = 1_000;
const modes = ['api-key', 'harness-login'] as const;

async function runTurn(session: AgentProviderSession, parts: readonly AgentTurnInputPart[], rememberEdit = false) {
  const outputs: AgentEvent[] = [];
  const replies: Promise<void>[] = [];
  const turn = session.startTurn({
    turnId: parseAgentTurnId(randomUUID()),
    interactionMode: 'default',
    parts,
    deadlineAt: new Date(Date.now() + timeout - 5_000).toISOString(),
  });
  for await (const output of turn.outputs) {
    if (output.kind !== 'event') continue;
    outputs.push(output.event);
    if (output.event.type !== 'request.opened') continue;
    const { request } = output.event.payload;
    if (request.requestKind === 'approval') {
      const once = request.options.find((choice) => choice.optionId === 'allow-once');
      const remembered = rememberEdit
        ? request.options.find((choice) => choice.optionId === 'allow-edits-session')
        : undefined;
      const selected = remembered ?? once;
      const resolution = selected
        ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: selected.optionId } as const
        : { requestKind: 'approval', requestId: request.requestId, disposition: 'canceled' } as const;
      replies.push(turn.resolveRequest({ resolution }).then((result) => {
        assert.equal(result.status, 'delivered');
      }));
    } else {
      replies.push(turn.resolveRequest({ resolution: {
        requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled',
      } }).then((result) => { assert.equal(result.status, 'delivered'); }));
    }
    void replies.at(-1)?.catch(() => undefined);
  }
  await Promise.all(replies);
  assert.ok(outputs.some((event) => event.type === 'turn.completed' && event.payload.outcome === 'completed'), 'native turn did not complete');
  assert.ok(outputs.some((event) => event.type === 'usage.observed' && event.payload.view.population.descendants === 'included'), 'native usage was absent');
  assert.ok(!apiKey || !JSON.stringify(outputs).includes(apiKey), 'response transcript contains the configured key');
  return outputs;
}

async function runApiKeyHostTurn(driver: ReturnType<typeof createGrokBuildProviderDriver>, cwd: string) {
  const instanceId = parseAgentInstanceId('grok-live-with-deadline');
  const host = await createAgentHost({ drivers: [driver], limits: { requestTimeoutMs },
    instances: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }],
  });
  const events: AgentEvent[] = [];
  let firstApprovalAt: number | undefined;
  try {
    const session = await host.openSession({ instanceId, cwd });
    const result = await session.run('First use your terminal tool to run `sleep 2; printf grok-d49`. Then write the single word hi to hello.txt using your edit or write tool, spawn one subagent to read hello.txt, wait for it, and reply DONE.', {
      onEvent(event) { events.push(event); },
      async onRequest(request) {
        if (request.requestKind !== 'approval') return null;
        const option = request.options.find(({ optionId }) => optionId === 'allow-once');
        if (!option) return null;
        firstApprovalAt ??= performance.now();
        return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
      },
    });
    assert.ok(result.outcome === 'completed', 'host turn did not complete');
    assert.ok(firstApprovalAt !== undefined && performance.now() - firstApprovalAt > requestTimeoutMs,
      'host turn did not outlast its approval deadline');
    assert.ok(events.some((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution'), 'native terminal action was absent');
    assert.ok(events.some((event) => event.type === 'usage.observed' && event.payload.view.population.descendants === 'included'), 'native usage was absent');
    assert.ok(!apiKey || !JSON.stringify(events).includes(apiKey), 'response transcript contains the configured key');
    await session.close();
    return events;
  } finally { await host.dispose(); }
}

async function removeOwnedLoginSessions(workspace: string) {
  const sessions = join(homedir(), '.grok', 'sessions');
  const rows = await readdir(sessions, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const row of rows) {
    // Grok's workspace directory contains the unique suffix of the temporary workspace path.
    if (row.isDirectory() && row.name.endsWith(basename(workspace))) {
      await rm(join(sessions, row.name), { recursive: true, force: true });
    }
  }
}

function safeFailure(error: unknown): never {
  const reason = error && typeof error === 'object' && 'reasonCode' in error && typeof error.reasonCode === 'string'
    && /^(?:grok_build|acp)_[a-z_]+$/u.test(error.reasonCode) ? error.reasonCode : undefined;
  if (error instanceof assert.AssertionError && error.operator === '==' && typeof error.message === 'string'
    && !error.message.includes(apiKey ?? '\0')) throw new Error(error.message);
  throw new Error(reason ?? 'Live Grok operation failed. Native output is omitted.');
}

for (const mode of modes) {
  test(`Grok Build live ${mode}`, { skip: skipLiveRoute(mode), timeout }, async (t) => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'ms008-grok-')));
    const homePath = mode === 'api-key' ? await mkdtemp(join(tmpdir(), 'ms008-grok-home-')) : undefined;
    const driver = createGrokBuildProviderDriver({
      binaryPath,
      credentials: mode === 'api-key' && apiKey ? { apiKey } : 'harness-login',
      homePath,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir() },
      catalogWorkingDirectory: workspace,
    });
    const instanceId = parseAgentInstanceId('grok-live');
    const registry = await createAgentProviderRegistry({
      drivers: [driver],
      definitions: [{ providerKey: GROK_BUILD_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
    });
    let session: AgentProviderSession | undefined;

    try {
      const instance = registry.requireInstance(instanceId);
      const readiness = await instance.checkReadiness();
      if (readiness.status === 'missing_executable') return t.skip('Grok executable is unavailable.');
      if (mode === 'harness-login' && readiness.status === 'missing_credentials') return t.skip('Grok reports no existing login.');
      assert.ok(readiness.status === 'ready', `readiness was ${readiness.status}`);
      assert.ok(readiness.version && /^\d+\.\d+\.\d+/u.test(readiness.version), 'version unavailable');
      const authentication = await instance.authenticationState?.read();
      assert.ok(authentication?.status === 'authenticated' && authentication.method, 'authentication method unavailable');
      t.diagnostic(authentication.method);
      await writeFile(join(workspace, 'notes.txt'), 'alpha\n');
      const openSession = () => instance.adapter.createSession({
        sessionId: parseAgentSessionId(randomUUID()), workingDirectory: workspace,
        configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('live'), catalogRevision: 1, selections: [] }, onBindingCreated() {},
      });
      let events: AgentEvent[];
      if (mode === 'api-key') events = await runApiKeyHostTurn(driver, workspace);
      else {
        session = await openSession();
        events = await runTurn(session, [{ type: 'text', text: 'Use your terminal tool to run printf grok-smoke (read-only). Spawn one general-purpose subagent to read notes.txt, wait for it, then reply DONE.' }]);
      }
      const approvals = events.filter((event) => event.type === 'request.opened' && event.payload.request.requestKind === 'approval').length;
      const subagents = new Set(events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.collaborationId] : [])).size;
      const itemKinds = [...new Set(events.flatMap((event) => event.type === 'item.completed' ? [event.payload.itemKind] : []))].sort();
      t.diagnostic(JSON.stringify({ version: readiness.version, approvals, subagents, itemKinds, outcome: 'completed',
        ...(mode === 'api-key' ? { requestTimeoutMs, hostTurnOutlastedDeadline: true } : {}),
      }));
      assert.ok(itemKinds.includes(mode === 'api-key' ? 'file_change' : 'command_execution'), 'native tool item was absent');
      assert.ok(approvals > 0, 'native approval was absent');
      assert.ok(subagents > 0, 'native subagent was absent');
      if (mode === 'api-key') {
        assert.ok((await readFile(join(workspace, 'hello.txt'), 'utf8')).trim() === 'hi', 'native edit result differed');
        session = await openSession();
        const swatch = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PQQkAMAzAwIqof2UTMxF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFj12qxUDxeFqrFAAAAABJRU5ErkJggg==', 'base64');
        const path = join(workspace, 'swatch.png');
        await writeFile(path, swatch);
        const image = await runTurn(session, [
          { type: 'text', text: 'What color is this image? Reply with one word.' },
          { type: 'image', source: { type: 'local_file', path, mediaType: 'image/png',
            byteSize: swatch.byteLength, widthPixels: 64, heightPixels: 64, sha256: createHash('sha256').update(swatch).digest('hex') } },
        ]);
        const reply = image.flatMap((event) =>
          event.type === 'content.delta' && event.payload.streamKind === 'assistant_text' ? [event.payload.delta] : []).join('');
        assert.ok(/\bred\b/iu.test(reply), 'native image answer was not red');
        t.diagnostic(JSON.stringify({ image: 'red', outcome: 'completed' }));
      }
    } catch (error) {
      safeFailure(error);
    } finally {
      try {
        try { await session?.close({}); }
        finally { await registry.dispose(); }
      } finally {
        if (homePath) await rm(homePath, { recursive: true, force: true });
        else await removeOwnedLoginSessions(workspace);
        await rm(workspace, { recursive: true, force: true });
      }
    }
  });
}
