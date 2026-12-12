// ------------------------------------------------------------------------------------------------
//                grokBuildLifecycle.live.test.ts - Native Grok close, resume and trusted workspaces
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession } from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';

import { apiKey as key, binaryPath, skipLiveRoute } from './settings.js';

for (const trust of [false, true]) {
  test(trust ? 'installed Grok persists native folder trust after a display transformation'
    : 'installed Grok closes natively and resumes the same conversation', {
    skip: skipLiveRoute('api-key'),
    timeout: 100_000,
  }, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ms008-grok-lifecycle-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'workspace');
    const homePath = join(root, 'home');
    await Promise.all([mkdir(cwd), mkdir(homePath)]);
    if (trust) await writeFile(join(cwd, 'AGENTS.md'), 'This workspace contains only smoke-test data.\n');
    const driver = createGrokBuildProviderDriver({
      binaryPath, credentials: { apiKey: key! }, homePath,
      catalogWorkingDirectory: cwd,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir(), ...(trust ? { GROK_FOLDER_TRUST: '1' } : {}) },
      ...(trust ? { displayPolicy: (text, input) => input.kind === 'display' && text === cwd ? 'workspace' : text } : {}),
    });
    const instanceId = parseAgentInstanceId('grok-live-lifecycle');
    const registry = await createAgentProviderRegistry({ drivers: [driver],
      definitions: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }] });
    let session: AgentProviderSession | undefined;
    try {
      const { adapter } = registry.requireInstance(instanceId);
      const context = {
        sessionId: parseAgentSessionId('grok-live-lifecycle-session'),
        workingDirectory: cwd,
        configuration: { kind: 'selected' as const, revision: parseAgentConfigurationRevisionId('live'),
          catalogRevision: 1, selections: [] },
      };
      const decision = Promise.withResolvers<void>();
      session = await adapter.createSession({ ...context, onBindingCreated() {},
        ...(trust ? { interactions: { async onRequest(interaction) {
          try {
            const { request } = interaction;
            assert.equal(request.kind, 'decision');
            assert.equal(request.target.path, cwd);
            assert.ok(request.description?.includes('Workspace: workspace'));
            assert.deepEqual(request.choices.map(({ choiceId }) => choiceId), ['trust', 'reject']);
            assert.equal((await interaction.respond({ kind: 'decision', choiceId: request.choices[0].choiceId })).status, 'delivered');
            decision.resolve();
          } catch (error) { decision.reject(error); }
        } } } : {}),
      });
      if (trust) {
        await Promise.race([decision.promise, delay(10_000, null, { ref: false }).then(() => {
          throw new Error('Grok did not request native folder trust.');
        })]);
        let persisted = false;
        for (let attempt = 0; attempt < 20 && !persisted; attempt += 1) {
          const store = await readFile(join(homePath, 'trusted_folders.toml'), 'utf8').catch(() => '');
          persisted = store.includes(cwd);
          if (!persisted) await delay(250);
        }
        assert.ok(persisted, 'Grok did not persist trust for the original native workspace.');
        await session.close({ reason: 'idle' });
        return;
      }
      const binding = session.binding;
      const run = async (opened: AgentProviderSession, id: string, text: string) => {
        const events = await Array.fromAsync(opened.startTurn({ turnId: parseAgentTurnId(id), interactionMode: 'default',
          parts: [{ type: 'text', text }] }).outputs);
        assert.ok(events.some((entry) => entry.kind === 'event' && entry.event.type === 'turn.completed'
          && entry.event.payload.outcome === 'completed'), 'The native turn did not complete.');
        return events.flatMap((entry) => entry.kind === 'event' && entry.event.type === 'content.delta'
          && entry.event.payload.streamKind === 'assistant_text' ? [entry.event.payload.delta] : []).join('');
      };
      await run(session, 'grok-close-first', 'Remember the exact text MS008_NATIVE_RESUME_MARKER. Reply only OK. Do not use tools.');
      await session.close({ reason: 'idle' });
      assert.equal(adapter.resumption.kind, 'supported');
      session = await adapter.resumption.resumeSession({ ...context, binding });
      assert.deepEqual(session.binding, binding);
      const response = await run(session, 'grok-close-resumed', 'Print only the exact text I asked you to remember. Do not use tools.');
      assert.ok(response.includes('MS008_NATIVE_RESUME_MARKER'), 'Grok did not resume the saved conversation.');
      await session.close({ reason: 'idle' });
    } catch (error) {
      const safe = error instanceof assert.AssertionError && error.operator === '==' && !error.message.includes(key ?? '\0')
        ? error.message : undefined;
      throw new Error(safe ?? 'Native Grok lifecycle smoke failed.');
    } finally {
      try { await session?.close({ reason: 'idle' }); }
      finally { await registry.dispose(); }
    }
  });
}
