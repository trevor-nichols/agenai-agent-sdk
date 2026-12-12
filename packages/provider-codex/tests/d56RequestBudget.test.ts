import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, parseAgentItemId, parseAgentRequestFieldId, parseAgentRequestId,
  parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_REQUEST_CONTEXT_BYTES_LIMIT } from '@agen-ai/agent-runtime';

import { codexGuardedValue, codexLiteralText, createCodexDisplay, withCodexDisplay, withCodexPromptEdits } from '../src/node/displayText.js';
import { codexCommandPreview, requestPrompt } from '../src/node/mapperRequestPrompts.js';
import { codexRecord, type CodexJsonObject } from '../src/node/protocol.js';
import { boundCodexRequestDisplay, codexRequestDisplayBudget, renderCodexRequest } from '../src/node/requestDisplay.js';
import { d56Reference } from './support/d56Reference.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { turnCompleted } from './support/subagentTurn.js';

const KEY = 'abcdefghijklmnopqrstuvwxyz012345';
const ENDED = KEY.slice(0, -1);
const METHOD = 'item/commandExecution/requestApproval';
const RPC_ID = 'bounded-request';
const APPROVAL_SLOTS = ['prompt', 'subject.title', 'subject.description', 'options[0].label',
  'options[0].description', 'options[0].consequence.explanation'] as const;
const ELICITATION_SLOTS = ['prompt', 'fields[0].label', 'fields[0].description', 'fields[0].options[0].label',
  'fields[0].options[0].description', 'fields[1].confirmLabel'] as const;
const CONTEXT = {
  sessionId: parseAgentSessionId('budget-session'), turnId: parseAgentTurnId('budget-turn'),
  providerThreadId: AT.threadId, occurredAt: '2026-11-21T00:00:00.000Z', workingDirectory: '/workspace',
};
const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function approvalDraft<T>(target: string, value: T, short: T, filler: T) {
  const at = (slot: string, fallback: T) => target === slot ? value : fallback;
  return {
    requestKind: 'approval' as const, requestId: parseAgentRequestId('budget-request'), prompt: at('prompt', short),
    subject: { kind: 'command' as const, itemId: parseAgentItemId('budget-item'), title: at('subject.title', short), description: at('subject.description', short) },
    options: Array.from({ length: 12 }, (_, index) => ({
      optionId: parseAgentApprovalOptionId(`option-${index}`),
      label: at(`options[${index}].label`, short), description: at(`options[${index}].description`, short),
      decision: 'approved' as const,
      consequence: { kind: 'provider_managed_remembrance' as const, duration: { kind: 'unknown' as const }, applicability: { kind: 'unknown' as const },
        explanation: at(`options[${index}].consequence.explanation`, index === 0 ? short : filler) },
    })),
  };
}

function elicitationDraft<T>(target: string, value: T, short: T, filler: T) {
  const at = (slot: string, fallback: T) => target === slot ? value : fallback;
  return {
    requestKind: 'elicitation' as const, requestId: parseAgentRequestId('budget-request'), prompt: at('prompt', short),
    fields: [
      { fieldId: parseAgentRequestFieldId('choice-field'), kind: 'single_select' as const, required: true, sensitivity: 'ordinary' as const,
        label: at('fields[0].label', short), description: at('fields[0].description', short), allowOther: false,
        options: Array.from({ length: 12 }, (_, index) => ({ value: `choice-${index}`, label: at(`fields[0].options[${index}].label`, short),
          description: at(`fields[0].options[${index}].description`, index === 0 ? short : filler) })) },
      { fieldId: parseAgentRequestFieldId('confirmation-field'), kind: 'confirmation' as const, required: false,
        sensitivity: 'ordinary' as const, label: short, confirmLabel: at('fields[1].confirmLabel', short) },
    ],
  };
}

function checkBudgetCuts(kind: 'approval' | 'elicitation', slots: readonly string[]) {
  let cases = 0;
  const make = kind === 'approval' ? approvalDraft : elicitationDraft;
  const limit = 90;
  for (const pad of ['漢', '\u0001']) for (const short of [KEY.slice(0, 8), KEY.slice(0, 9), KEY.slice(4, 12), KEY.slice(4, 13)]) {
    const protectedValues = [KEY, short];
    withCodexDisplay(createCodexDisplay(undefined, protectedValues), () => {
      for (const slot of slots) for (const cut of [15, 16, 17, 31]) {
        const prefix = kind === 'approval' && slot === 'prompt' ? 'Approve command: ' : '';
        const stem = KEY.slice(0, cut);
        const full = (text: string) => d56Reference([{ value: 0, text }], protectedValues).stream;
        const ordinaryTwin = full(stem + 'Z').slice(0, -1);
        const leading = pad.repeat(limit - ordinaryTwin.length - prefix.length);
        for (const twin of [false, true]) {
          const raw = leading + (twin ? ordinaryTwin : stem) + 'Z' + pad.repeat(200);
          const source = prefix ? requestPrompt(METHOD, { command: raw }, CONTEXT, codexCommandPreview({ command: raw }))
            : codexGuardedValue(raw);
          const expected = make(slot, (prefix + full(raw)).slice(0, limit), 'short', pad.repeat(limit));
          const draft = make(slot, source, codexLiteralText('short'), codexGuardedValue(pad.repeat(300)));
          const budget = byteSize(expected);
          assert.ok(codexRequestDisplayBudget(CONTEXT, undefined)(expected));
          assert.ok(byteSize(renderCodexRequest(draft)) > budget);
          const marks = new Set<string>();
          const fitted = withCodexPromptEdits(marks, () => boundCodexRequestDisplay(draft, (candidate) => byteSize(candidate) <= budget));
          assert.equal(fitted.omitted, 0);
          assert.deepEqual(renderCodexRequest(fitted.request), expected, JSON.stringify({ kind, slot, pad, short, cut, twin }));
          assert.ok(marks.has(slot), slot);
          cases++;
        }
      }
    });
  }
  return cases;
}

test('the event-budget fitter cuts a settled composed command prompt', () => {
  assert.equal(checkBudgetCuts('approval', ['prompt']), 64);
});

test('nested and short values settle across every request display field with multibyte and escaped padding', () => {
  assert.equal(checkBudgetCuts('approval', APPROVAL_SLOTS.slice(1)) + checkBudgetCuts('elicitation', ELICITATION_SLOTS), 704);
});

function approval(params: CodexJsonObject) {
  return {
    ...scriptedTurn([], false),
    approval: { id: RPC_ID, method: METHOD, params: { ...AT, itemId: 'bounded-command', command: 'ls', ...params } },
    afterApproval: [turnCompleted(AT.threadId, AT.turnId)],
  };
}

function requestContext(published: readonly unknown[]) {
  return published.map((output) => codexRecord(codexRecord(output).requestContext)).find((value) => value.data !== undefined);
}

test('an exec-policy explanation cut opens approval with a canonical maximal prefix', async () => {
  const prefix = 'Codex adds an exec-policy rule that allows commands starting with: ';
  const leading = 'x'.repeat(1_000 - prefix.length - 10);
  const cases: readonly (readonly [string, readonly string[]])[] = [['tv0000', ['tv0000']], ['ab0000', ['tv0000']], ['tv0000', []]];
  for (const [suffix, protectedValues] of cases) {
    const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: [leading, suffix] } };
    await withPlantingInstance({ extraSecretValues: protectedValues, harnessLogin: true,
      turnsByPrompt: { bounded: approval({ availableDecisions: ['accept', amendment] }) },
    }, async (codex) => {
      const run = await playTurn(codex, 'bounded', (request) => {
        assert.ok(request.requestKind === 'approval');
        return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[1]!.optionId };
      });
      assert.equal(run.failure, undefined);
      const request = run.requests[0];
      assert.ok(request?.requestKind === 'approval');
      const consequence = request.options[1]?.consequence;
      assert.ok(consequence?.kind === 'provider_managed_remembrance');
      assert.equal(consequence.explanation, prefix + leading + (protectedValues.includes(suffix) ? '' : ` ${suffix}`));
      assert.equal(run.events.at(-1)?.type, 'turn.completed');
      const replies = codex.processes.flatMap(({ sentMessages }) => sentMessages)
        .filter((message) => 'result' in message && message.id === RPC_ID);
      assert.deepEqual(replies, [{ id: RPC_ID, result: { decision: amendment } }]);
    });
  }
});

test('an oversized approval cuts each settled explanation', async () => {
  for (const short of [KEY.slice(0, 8), KEY.slice(0, 9), KEY.slice(4, 12), KEY.slice(4, 13)]) {
    const availableDecisions = Array.from({ length: 16 }, (_, index) => ({
      [`customDecision${index}`]: '漢'.repeat(207 + 37 * index) + ENDED + 'Z' + '漢'.repeat(600),
    }));
    await withPlantingInstance({ extraSecretValues: [KEY, short], harnessLogin: true,
      turnsByPrompt: { oversized: approval({ reason: '漢'.repeat(3000), availableDecisions }) },
    }, async (codex) => {
      const run = await playTurn(codex, 'oversized');
      assert.equal(run.failure, undefined);
      const request = run.requests[0];
      assert.ok(request?.requestKind === 'approval');
      assert.deepEqual(request.options.map(({ optionId }) => optionId), availableDecisions.map((_, index) => `customDecision${index}`));
      assert.ok(request.options.every(({ consequence }) => consequence.kind === 'provider_managed_remembrance'));
      const explanations = request.options.map(({ consequence }) =>
        consequence.kind === 'provider_managed_remembrance' ? consequence.explanation : '');
      for (const [index, explanation] of explanations.entries()) {
        const whole = 'Codex applies its own decision; the provider does not know whether Codex remembers it: ' +
          d56Reference([{ value: 0, text: JSON.stringify(availableDecisions[index]) }], [KEY, short]).stream;
        assert.ok(whole.startsWith(explanation), short);
      }
      const opened = run.events.findIndex(({ type }) => type === 'request.opened');
      const marked = run.events.findIndex((event) =>
        event.type === 'runtime.warning' && event.payload.code === 'codex_request_display_changed');
      assert.ok(marked >= 0 && marked < opened);
    });
  }
});

test('coincident credentials in native option IDs keep the approval within budget and all choices usable', async () => {
  const protectedValues = ['zzkey000', 'zzkey111', 'zzkey222', 'zzkey333'];
  const availableDecisions = [...protectedValues, ...Array.from({ length: 12 }, (_, index) => ({
    [`customDecision${index}`]: '漢'.repeat(1000),
  }))];
  await withPlantingInstance({ extraSecretValues: protectedValues, harnessLogin: true,
    turnsByPrompt: { budget: approval({ reason: '漢'.repeat(3000), availableDecisions }) },
  }, async (codex) => {
    const run = await playTurn(codex, 'budget', (request) => {
      assert.ok(request.requestKind === 'approval');
      return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId };
    });
    assert.equal(run.failure, undefined);
    const request = run.requests[0];
    assert.ok(request?.requestKind === 'approval');
    assert.equal(request.options.length, 16);
    assert.deepEqual(request.options.slice(0, protectedValues.length).map(({ optionId }) => optionId), protectedValues);
    const opened = run.events.findIndex(({ type }) => type === 'request.opened');
    assert.ok(opened > 0);
    assert.ok(run.events.slice(0, opened).some((event) => event.type === 'runtime.warning'
      && event.payload.code === 'codex_request_display_changed'));
    assert.equal(run.events.at(-1)?.type, 'turn.completed');
    const replies = codex.processes.flatMap(({ sentMessages }) => sentMessages)
      .filter((message) => 'result' in message && message.id === RPC_ID);
    assert.deepEqual(replies, [{ id: RPC_ID, result: { decision: protectedValues[0] } }]);
  });
});

test('credential growth in request context cannot suppress approval or change the native answer', async () => {
  const control = '\u0001';
  const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['run', control.repeat(580) + ENDED + 'Z' + control.repeat(1000)] } };
  const turn = (extra: number) => {
    const network = { applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'allow',
      host: 'example.com' + control.repeat(1000) + 'x'.repeat(extra) } } };
    return approval({ reason: control.repeat(4000), availableDecisions: ['accept', amendment, network, 'cancel'] });
  };
  const rawBytes = await withPlantingInstance({ withoutCredentials: true, harnessLogin: true, turnsByPrompt: { context: turn(0) } },
    async (codex) => {
      const run = await playTurn(codex, 'context');
      assert.equal(run.failure, undefined);
      const context = requestContext(run.published);
      assert.ok(typeof context?.dataBytes === 'number' && context.dataBytes > 16_000);
      return context.dataBytes;
    });
  await withPlantingInstance({ extraSecretValues: [KEY, KEY.slice(0, 8)], harnessLogin: true,
    turnsByPrompt: { context: turn(AGENT_PROVIDER_REQUEST_CONTEXT_BYTES_LIMIT - 1 - rawBytes) },
  }, async (codex) => {
    const run = await playTurn(codex, 'context', (request) => {
      assert.ok(request.requestKind === 'approval');
      return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[1]!.optionId };
    });
    assert.equal(run.failure, undefined);
    const request = run.requests[0];
    assert.ok(request?.requestKind === 'approval');
    assert.equal(request.options.length, 4);
    assert.equal(run.events.at(-1)?.type, 'turn.completed');
    const context = requestContext(run.published);
    assert.ok(typeof context?.dataBytes === 'number' && context.dataBytes <= AGENT_PROVIDER_REQUEST_CONTEXT_BYTES_LIMIT);
    assert.equal(context.truncated, false);
    assert.equal(JSON.stringify(context).includes(KEY.slice(0, 8)), false);
    const replies = codex.processes.flatMap(({ sentMessages }) => sentMessages)
      .filter((message) => 'result' in message && message.id === RPC_ID);
    assert.deepEqual(replies, [{ id: RPC_ID, result: { decision: amendment } }]);
  });
});
