// ------------------------------------------------------------------------------------------------
//                fourthDisplayReview.test.ts - Raw approvals, prompt failures, and rebuilt catalogs
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import test from 'node:test';
import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done, select } from './support/grokBuildRequestTestSupport.js';

for (const mode of ['none', 'non-idempotent'] as const) {
  test(`Grok publishes exact synthetic titles and native option descriptions with ${mode} policy`, async (t) => {
    const calls: string[] = [];
    const title = 'Run this command\nwith explanation  ';
    const description = 'Native decision\nexplains the authority';
    const sessionId = GROK_BUILD_TEST_THREAD_ID;
    let nativeAnswer: unknown;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      ...(mode === 'non-idempotent' ? { provider: { displayPolicy(value, { kind }) {
        if (kind !== 'display' || !(value.startsWith('Run this command') || value.startsWith('Native decision'))) return value;
        calls.push(value);
        return value.replace('Run this command', 'Run this command!').replace('Native decision', 'Native decision!');
      } } } : {}),
      script: { async onPrompt(turn) {
        nativeAnswer = (await turn.request('session/request_permission', { sessionId,
          toolCall: { toolCallId: 'unseen-tool', title },
          options: [{ optionId: 'native-deny', name: 'Reject\nthis request', description, kind: 'reject_once' }],
        })).result;
        return done(turn);
      } },
    });
    t.after(harness.cleanup);
    const turn = await harness.startTurn(grokBuildTurnCommand());
    const observed: unknown[] = [];
    for await (const output of turn.outputs) {
      if (output.kind !== 'event') continue;
      const { event } = output;
      if (event.type === 'item.started') observed.push(event.payload.title);
      if (event.type === 'request.opened') {
        const request = event.payload.request;
        assert.equal(request.requestKind, 'approval');
        observed.push(request.options.map(({ label, description }) => [label, description]));
        assert.deepEqual(await turn.resolveRequest({ resolution: select(request, 'native-deny') }), { status: 'delivered' });
      }
    }
    assert.deepEqual(observed, [mode === 'none' ? title : title.replace('command', 'command!'),
      [['Reject\nthis request', mode === 'none' ? description : description.replace('decision', 'decision!')]]]);
    assert.deepEqual(calls, mode === 'none' ? [] : [title, description]);
    assert.deepEqual(nativeAnswer, { outcome: { outcome: 'selected', optionId: 'native-deny' } });
  });
}

for (const mode of ['none', 'identity', 'replace'] as const) {
  test(`Grok publishes its original multiline ACP prompt problem with ${mode} policy`, async (t) => {
    const text = 'Native prompt failure\nTry this exact alternative';
    const calls: string[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
      ...(mode !== 'none' ? { displayPolicy(value, { kind }) {
        if (kind === 'display' && value.startsWith('Native prompt failure')) {
          calls.push(value);
          return mode === 'replace' ? `${value}\nMapped advice` : value;
        }
        return value;
      } } : {}),
      processFactory(launch) {
        const child = harness.peer.processFactory(launch);
        const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
          const frame = JSON.parse(String(chunk)) as { jsonrpc: string; id: string; result?: { stopReason?: string } };
          callback(null, frame.result?.stopReason === 'end_turn'
            ? `${JSON.stringify({ jsonrpc: frame.jsonrpc, id: frame.id, error: { code: -32602, message: text } })}\n` : chunk);
        } }));
        return { ...child, stdout };
      },
    } });
    t.after(harness.cleanup);
    const turn = await harness.startTurn(grokBuildTurnCommand());
    const outputs = await Array.fromAsync(turn.outputs);
    const failure = outputs.find((output) => output.kind === 'event' && output.event.type === 'runtime.error');
    assert.ok(failure?.kind === 'event' && failure.event.type === 'runtime.error');
    assert.deepEqual([failure.event.payload.error.code, failure.event.payload.error.message],
      ['provider_invalid_request', mode === 'replace' ? `${text}\nMapped advice` : text]);
    assert.deepEqual(calls, mode === 'none' ? [] : [text]);
  });
}

for (const scope of ['workspace', 'session'] as const) {
  test(`Grok reuses raw skill text across ${scope} catalog revisions and qualified lookup`, async (t) => {
    let path = '';
    let reads = 0;
    const raw = 'Review the patch\nNative guide';
    const calls: string[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
      displayPolicy(value, { kind }) {
        if (kind === 'display' && value.startsWith('Review the patch')) {
          calls.push(value);
          return `${value}\nApproved projection`;
        }
        return value;
      },
    }, script: {
      get commands() { return [{ name: 'review', description: 'Distinct command description', input: null,
        _meta: { scope: 'local', path, bareName: 'review', qualifiedName: 'review', pluginName: null } }]; },
      onRequest({ method }) {
        if (method !== '_x.ai/skills/list') return undefined;
        reads += 1;
        return { result: { skills: [{ name: 'review', description: raw, path, scope: 'local', enabled: reads === 1,
          user_invocable: true, disable_model_invocation: true }] } };
      },
    } });
    t.after(harness.cleanup);
    path = join(harness.workspaceRoot, '.grok/skills/review/SKILL.md');
    const instance = await harness.instance;
    if (scope === 'session') {
      await harness.createSession();
      const turn = await harness.startTurn(grokBuildTurnCommand());
      await Array.fromAsync(turn.outputs);
    }
    const input = { environmentId: parseAgentEnvironmentId('review-skill'), signal: new AbortController().signal };
    const read = async () => {
      if (scope === 'workspace') {
        assert.equal(instance.environment.kind, 'read');
        return instance.environment.readEnvironment({ ...input, workingDirectory: harness.workspaceRoot,
          configuration: grokBuildSessionContext().configuration });
      }
      const session = await harness.createSession();
      assert.equal(session.environment.kind, 'read');
      return session.environment.readEnvironment(input);
    };
    const first = await read();
    const second = await read();
    assert.deepEqual([first.revision, second.revision], [1, 2]);
    for (const result of [first, second]) {
      assert.equal(result.content.kind, 'available');
      assert.equal(result.content.catalog.content[0]?.summary, `${raw}\nApproved projection`);
    }
    assert.deepEqual(calls, [raw]);
  });
}
