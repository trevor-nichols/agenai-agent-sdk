// ------------------------------------------------------------------------------------------------
//                requestsWithdrawal.test.ts - Native withdrawal through the real SDK transport
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  parseAgentInstanceId, parseAgentTurnId, type AgentRequest, type AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { loadClaudeCodeFixture, writeScriptedClaudeCodeExecutable } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording, type PeerStep } from './support/cliPeer.js';
import { openTestSession, temporaryDirectory } from './support/harness.js';
import { readTraffic } from './support/realPeer.js';

type ReverseRequest = {
  readonly type: 'control_request';
  readonly request_id: string;
  readonly request: { readonly subtype: string; readonly tool_use_id?: string; readonly input?: unknown };
};

function reverseRequest(fixture: string, subtype: string): ReverseRequest {
  const { behavior } = peerFromRecording(loadClaudeCodeFixture(fixture));
  const frames = behavior.peer.steps.flatMap((step) => 'write' in step ? [step.write as ReverseRequest] : []);
  const frame = frames.find((entry) => entry.type === 'control_request' && entry.request.subtype === subtype);
  assert.ok(frame, `${fixture} records ${subtype}`);
  return frame;
}

function answer(request: AgentRequest, subtype: string): AgentRequestResolution {
  if (request.requestKind === 'approval') {
    const option = request.options.find((entry) => entry.optionId === 'allow-once');
    assert.ok(option);
    return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
  }
  const field = request.fields[0];
  assert.ok(field);
  if (subtype === 'elicitation') {
    assert.equal(field.kind, 'text');
    return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: [{ fieldId: field.fieldId, kind: 'text', value: 'Ada' }] };
  }
  assert.equal(field.kind, 'single_select');
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ fieldId: field.fieldId, kind: 'single_select', value: 'edit_prompt' }] };
}

for (const [fixture, subtype] of [['interrupt', 'can_use_tool'], ['mcp', 'elicitation'], ['user-dialog', 'request_user_dialog']] as const) {
  test(`native withdrawal writes no reply to real SDK stdin: ${subtype}`, { timeout: 30_000 }, async (t) => {
    const bash = reverseRequest('interrupt', 'can_use_tool');
    const prompt = reverseRequest(fixture, subtype);
    const nextId = '00000000-0000-4000-8000-000000000999';
    const { behavior: { peer } } = peerFromRecording(loadClaudeCodeFixture('interrupt'));
    const steps = peer.steps.flatMap<PeerStep>((step) => {
      if (!('write' in step)) return [step];
      const frame = step.write as { type: string; request_id?: string };
      if (frame.request_id !== bash.request_id) return [step];
      if (frame.type === 'control_request') return [{ write: { ...prompt, request_id: bash.request_id } }];
      assert.equal(frame.type, 'control_cancel_request');
      return [step, { write: { ...prompt, request_id: nextId } }, { awaitReply: nextId }];
    });
    const directory = await temporaryDirectory(t);
    const executable = await writeScriptedClaudeCodeExecutable(directory, { peer: { ...peer, steps } });
    const driver = createClaudeCodeProviderDriver({
      pathToClaudeCodeExecutable: executable.path,
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...executable.environment },
    });
    const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-withdrawal'), driverConfiguration: {} };
    const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
    t.after(() => registry.dispose());
    const { session } = await openTestSession(registry.requireInstance(definition.instanceId), directory);
    const turnId = parseAgentTurnId('turn-1');
    const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the recorded turn.' }] });
    assert.equal(session.interruption.kind, 'supported');
    const interrupt = session.interruption.interruptTurn;
    let interrupting: ReturnType<typeof interrupt> | undefined;
    let first: AgentRequest | undefined;
    let withdrew = false;
    let outcome: string | undefined;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      const { event } = output;
      if (event.type === 'request.opened') {
        if (!first) {
          first = event.payload.request;
          interrupting = interrupt({ turnId, reason: 'user_requested' });
        } else {
          assert.equal(withdrew, true);
          assert.deepEqual(await execution.resolveRequest({ resolution: answer(event.payload.request, subtype) }), { status: 'delivered' });
        }
      } else if (event.type === 'request.unavailable') {
        assert.ok(first);
        assert.equal(withdrew, false);
        assert.deepEqual(event.payload, { requestId: first.requestId, reason: 'withdrawn' });
        withdrew = true;
        await assert.rejects(Promise.resolve(execution.resolveRequest({ resolution: answer(first, subtype) })), /answerable request/u);
      } else if (event.type === 'turn.completed') {
        outcome = event.payload.outcome;
      }
    }
    await interrupting;
    assert.equal(outcome, 'canceled');
    assert.equal(withdrew, true);
    await session.close({ reason: 'shutdown' });

    const traffic = await readTraffic<{ in?: string; line?: string }>(executable.traffic);
    const withdrawnAt = traffic.findIndex((line) => line.line
      && JSON.parse(line.line).type === 'control_cancel_request' && JSON.parse(line.line).request_id === bash.request_id);
    assert.ok(withdrawnAt >= 0);
    const replies = traffic.slice(withdrawnAt + 1).flatMap((line) => {
      const frame = line.in ? JSON.parse(line.in) : undefined;
      return frame?.type === 'control_response' ? [frame.response] : [];
    });
    const expected = subtype === 'can_use_tool' ? { behavior: 'allow', updatedInput: prompt.request.input, toolUseID: prompt.request.tool_use_id }
      : subtype === 'elicitation' ? { action: 'accept', content: { name: 'Ada' } } : { behavior: 'completed', result: 'edit_prompt' };
    assert.deepEqual(replies, [{ subtype: 'success', request_id: nextId, response: expected }]);
  });
}
