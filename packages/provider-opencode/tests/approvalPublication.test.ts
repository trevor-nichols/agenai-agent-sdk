// ------------------------------------------------------------------------------------------------
//                approvalPublication.test.ts - What the application can see before answering an OpenCode approval
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeTurn, select } from './support/harness.js';

const values = readOpenCodeRecording('native-turn').map(({ event }) => event).filter((event) => event.type === 'permission.asked');
const code = 'opencode_permission_display_altered';
const nativeRefs = new Set(values.flatMap(({ data }) => [data.id, (data.source as { id: string }).id]));

for (const mode of ['rewrite only resources', 'rewrite all display', 'hide all display', 'refuse request references'] as const) {
  test(`every recorded approval makes its own scope changes visible before the application answers (${mode})`, async () => {
    const policy: ProviderDisplayPolicy = (value, { kind, field }) => {
      if (kind === 'identity') return mode === 'refuse request references' && nativeRefs.has(value) ? undefined : value;
      if (mode === 'rewrite only resources' && field !== 'permission.resource') return value;
      return mode === 'hide all display' ? undefined : `⟦${value}⟧`;
    };
    const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { options: { displayPolicy: policy } });
    try {
      const execution = (await harness.createSession()).startTurn(openCodeTurn('Inspect'));
      const seen: AgentProviderOutput[] = [];
      const replies = () => harness.requests().filter((entry) => /\/permission\/[^/]+\/reply$/u.test(entry.path ?? ''))
        .map((entry) => [entry.path.split('/').at(-2), entry.body.decision]);
      let approvals = 0;
      for await (const output of execution.outputs) {
        if (output.kind === 'event' && output.event.type === 'request.opened') {
          const { request } = output.event.payload;
          assert.equal(request.requestKind, 'approval');
          if (request.requestKind !== 'approval') assert.fail('expected an OpenCode approval');
          const ask = values[approvals++]!;
          const mark = seen.at(-1);
          assert.ok(mark?.kind === 'event' && mark.event.type === 'runtime.warning', `mark immediately before ${ask.data.id}`);
          assert.equal(mark.event.payload.code, code);
          assert.deepEqual(mark.event.providerRefs, output.event.providerRefs);
          // A policy that would refuse every reference is never asked about one: OpenCode's ids, verbatim, in every mode.
          assert.equal(mark.event.providerRefs?.requestId, ask.data.id);
          assert.equal(mark.event.providerRefs?.itemId, (ask.data.source as { id: string }).id);
          const parts = mode === 'rewrite only resources' ? ['resources[0]']
            : ['action', 'resources[0]', 'save[0]', ...(ask.data.action === 'edit' ? ['metadata.files[0].patch'] : [])];
          const hidden = mode === 'hide all display';
          assert.equal(mark.evidence?.category, 'provider_event');
          assert.deepEqual(mark.evidence?.data, { requestId: request.requestId, altered: hidden ? [] : parts, hidden: hidden ? parts : [],
            truncated: [], omitted: 0 });
          assert.equal(mark.event.payload.message, `OpenCode's permission request ${request.requestId} has display changes (${hidden ? 'hidden' : 'altered'}: ${parts.join(', ')}).`);
          assert.deepEqual(request.options.map((option) => option.optionId), ['once', 'always', 'reject']);
          assert.deepEqual(replies(), values.slice(0, approvals - 1).map(({ data }) => [data.id, 'always']));
          assert.equal((await execution.resolveRequest({ resolution: select(request, 'always') })).status, 'delivered');
        }
        seen.push(output);
      }
      assert.equal(approvals, 3);
      assert.deepEqual(replies(), values.map(({ data }) => [data.id, 'always']));
      const terminal = seen.at(-1);
      assert.ok(terminal?.kind === 'event' && terminal.event.type === 'turn.completed');
      assert.equal(terminal.event.payload.outcome, 'completed');
    } finally {
      await harness.dispose();
    }
  });
}
