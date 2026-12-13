// ------------------------------------------------------------------------------------------------
//                unattributedInteractions.test.ts - Native requests retain origin before discovery
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentRequestResolution } from '@agen-ai/agent-protocol';
import { createGrokBuildAdapterHarness, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

for (const kind of ['question', 'plan'] as const) {
  test(`Grok keeps an unattributed native ${kind} answerable on its original session`, async (t) => {
    const child = 'native-session-not-yet-in-graph';
    let native: import('@agen-ai/provider-grok-build/testing').GrokBuildPeerMessage | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      async onPrompt(turn) {
        native = kind === 'question'
          ? await turn.request('_x.ai/ask_user_question', { sessionId: child, questions: [
            { question: 'Choose a color', options: [{ label: 'Red' }, { label: 'Blue' }] },
          ] })
          : await turn.request('_x.ai/exit_plan_mode', { sessionId: child, planContent: '- Read the existing file.\n' });
        return { stopReason: 'end_turn' };
      },
    } });
    t.after(harness.cleanup);
    const execution = (await harness.createSession()).startTurn(grokBuildTurnCommand());
    let seen = false;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (output.event.type === 'turn.plan.proposed') assert.equal(output.event.providerRefs?.conversationId, child);
      if (output.event.type !== 'request.opened') continue;
      assert.equal(output.event.providerRefs?.conversationId, child);
      const { request } = output.event.payload;
      let resolution: AgentRequestResolution;
      if (kind === 'question') {
        assert.equal(request.requestKind, 'elicitation');
        const field = request.fields[0]!;
        assert.equal(field.kind, 'single_select');
        assert.deepEqual(field.options.map(({ label }) => label), ['Red', 'Blue']);
        resolution = { requestId: request.requestId, requestKind: 'elicitation', disposition: 'answered',
          answers: [{ fieldId: field.fieldId, kind: 'single_select', value: field.options[1]!.value }] };
      } else {
        assert.equal(request.requestKind, 'approval');
        resolution = { requestId: request.requestId, requestKind: 'approval', disposition: 'selected',
          optionId: request.options.find(({ optionId }) => optionId === 'approve')!.optionId };
      }
      seen = true;
      assert.equal((await execution.resolveRequest({ resolution })).status, 'delivered');
    }
    assert.ok(seen);
    assert.deepEqual(native?.result, kind === 'question' ? { outcome: 'accepted', answers: { 'Choose a color': ['Blue'] } }
      : { outcome: 'approved' });
  });
}
