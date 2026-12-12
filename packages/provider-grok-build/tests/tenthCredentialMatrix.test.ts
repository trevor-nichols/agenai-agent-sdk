// ------------------------------------------------------------------------------------------------
//                tenthCredentialMatrix.test.ts - Credential planting through the public Grok driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { corpusFixtures } from './support/nativeCorpus.js';
import { replayPublicGrokRecording } from './support/publicRecording.js';
import { policies, privateKey, safe } from './support/credentialAssertions.js';

test('every chunk split is protected before callback input and publication through the public driver', async () => {
  const { createGrokBuildAdapterHarness, grokBuildTurnCommand } = await import('./support/grokBuildAdapterTestHarness.js');
  for (const policy of policies) {
    const callback: string[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: {
        credentials: { apiKey: privateKey },
        ...(policy === 'default' ? {} : { displayPolicy(text, context) {
          if (context.kind === 'display' && context.field === 'delta') callback.push(text);
          return policy === 'non-idempotent' && context.kind === 'display' ? `[${text}]` : text;
        } }),
      },
      script: { async onPrompt(turn) {
        const sessionId = (turn.prompt.params as { sessionId: string }).sessionId;
        for (const kind of ['agent_message_chunk', 'agent_thought_chunk']) {
          for (let index = 1; index < privateKey.length; index += 1) {
            for (const part of [`start ${privateKey.slice(0, index)}`, `${privateKey.slice(index)} end\n`]) {
              turn.notify('session/update', { sessionId, update: { sessionUpdate: kind, content: { type: 'text', text: part } } });
            }
          }
        }
        return { stopReason: 'end_turn' };
      } },
    });
    try {
      const turn = (await harness.createSession()).startTurn(grokBuildTurnCommand());
      const output = await Array.fromAsync(turn.outputs);
      const deltas = output.flatMap((entry) => entry.kind === 'event' && entry.event.type === 'content.delta' ? [entry.event.payload.delta] : []);
      safe([callback.join(''), deltas.join('')], policy);
      assert.equal(deltas.join('').split('[REDACTED]').length - 1, (privateKey.length - 1) * 2);
      assert.ok(deltas.join('').includes('start '));
      assert.ok(deltas.join('').includes(' end'));
    } finally { await harness.cleanup(); }
  }
});

test('recorded command output redacts every credential split across native content blocks', async () => {
  const { fixture } = corpusFixtures().find(({ file }) => file.endsWith('/native-turn.json'))!;
  assert.ok(fixture.turn);
  for (const policy of policies) {
    const callback: string[] = [];
    const steps = fixture.turn.map((step) => {
      if (!('notify' in step)) return step;
      const wire = step.notify.params as { update?: { content?: { type?: string; content?: { text?: string } }[] } };
      const contents = wire.update?.content;
      if (!Array.isArray(contents) || !contents.some((entry) => entry.content?.text === 'hello.txt\nnotes.txt\n')) return step;
      const replacement = Array.from({ length: privateKey.length - 1 }, (_, offset) =>
        [`start ${privateKey.slice(0, offset + 1)}`, `${privateKey.slice(offset + 1)} end\n`]).flat();
      return { notify: { ...step.notify, params: { ...wire, update: { ...wire.update,
        content: replacement.map((text) => ({ type: 'content', content: { type: 'text', text } })),
      } } } };
    });
    const result = await replayPublicGrokRecording({ ...fixture, turn: steps }, { provider: {
      credentialEnvKeys: ['MODEL_AUTH'], env: { PATH: '/usr/bin:/bin', MODEL_AUTH: privateKey },
      ...(policy === 'default' ? {} : { displayPolicy(value, input) {
        if (input.kind === 'display' && input.field === 'tool.output') callback.push(value);
        return policy === 'non-idempotent' && input.kind === 'display' ? `[${value}]` : value;
      } }),
    } });
    assert.deepEqual(result.failures, []);
    const transcript = result.output.flatMap((entry) => entry.kind === 'event' && entry.event.type === 'content.delta'
      && entry.event.payload.streamKind === 'command_output' ? [entry.event.payload.delta] : []).join('');
    safe([transcript, callback.join('')], policy);
    assert.equal(transcript.split('[REDACTED]').length - 1, privateKey.length - 1);
    assert.ok(transcript.includes('start ') && transcript.includes(' end'));
  }
});
