import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_APPROVAL_LABEL_MAX_LENGTH, AGENT_ERROR_CONTEXT_MAX_LENGTH, AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';

import { boundCodexText, codexGuardedValue, createCodexDisplay, withCodexDisplay } from '../src/node/displayText.js';
import { codexRecord } from '../src/node/protocol.js';
import { d56Fit, d56Reference } from './support/d56Reference.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { turnCompleted } from './support/subagentTurn.js';
import { playTurn } from './support/plantedTurns.js';

const KEY = 'abcdefghijklmnopqrstuvwxyz012345';
const ENDED = KEY.slice(0, -1);

test('all display bounds cut the settled forms of nested and short values', () => {
  const limits = [150, AGENT_ERROR_CONTEXT_MAX_LENGTH, AGENT_APPROVAL_LABEL_MAX_LENGTH, 1_000,
    AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH, 8_000];
  const shapes = [{ canonical: true }, { canonical: false }, { canonical: false, trimEnd: true },
    { canonical: false, preserveEnds: true }] as const;
  let cases = 0;
  for (const offset of [0, 4]) for (const length of [8, 9]) {
    const protectedValues = [KEY, KEY.slice(offset, offset + length)];
    withCodexDisplay(createCodexDisplay(undefined, protectedValues), () => {
      for (const maxLength of limits) for (const shape of shapes) {
        const keepEnds = 'preserveEnds' in shape;
        const headLimit = keepEnds ? Math.ceil((maxLength - 1) / 2) : maxLength;
        for (const cut of [15, 16, 17, 31]) {
          const prefix = KEY.slice(0, cut);
          const twin = d56Reference([{ value: 0, text: prefix + 'Z' }], protectedValues).stream.slice(0, -1);
          const padding = 'p'.repeat(headLimit - twin.length);
          const continuation = `Z${'t'.repeat(maxLength)}${shape.canonical ? ' ' : ''}`;
          const native = codexGuardedValue(padding + prefix + continuation);
          const literal = codexGuardedValue(padding + twin + continuation);
          assert.equal(native.text, literal.text);
          const bound = { ...shape, maxLength };
          const expected = (head: string) => keepEnds ? `${head}…${'t'.repeat(maxLength - 1 - head.length)}` : head;
          assert.equal(boundCodexText(native, bound)?.text, expected(d56Fit(padding + prefix + continuation, headLimit, shape.canonical, protectedValues)!));
          assert.equal(boundCodexText(literal, bound)?.text, expected(d56Fit(padding + twin + continuation, headLimit, shape.canonical, protectedValues)!));
          cases += 2;
        }
      }
    });
  }
  assert.equal(cases, 896);
});

test('colliding approval evidence and previews bound their settled wording', async () => {
  const short = KEY.slice(0, 8);
  const literal = '[REDACTED]' + ENDED.slice(short.length);
  const padding = 'p'.repeat(8_000 - literal.length);
  const credential = padding + ENDED;
  const twin = padding + literal;
  const turn = (items: readonly string[]) => ({
    ...scriptedTurn([], false),
    approval: { id: 'colliding-approval', method: 'item/commandExecution/requestApproval', params: {
      ...AT, itemId: 'colliding-command', command: `run ${ENDED} `, cwd: `run ${literal} `,
      proposedExecpolicyAmendment: items.map((value) => value + 'Z tail'),
    } },
    afterApproval: [turnCompleted(AT.threadId, AT.turnId)],
  });
  await withPlantingInstance({ extraSecretValues: [KEY, short], harnessLogin: true,
    turnsByPrompt: { forward: turn([credential, twin]), reverse: turn([twin, credential]) },
  }, async (codex) => {
    for (const [prompt, cuts] of [['forward', [credential, twin]], ['reverse', [twin, credential]]] as const) {
      const run = await playTurn(codex, prompt);
      assert.equal(run.failure, undefined);
      const evidence = run.published.map((output) => codexRecord(codexRecord(codexRecord(output).evidence).data))
        .find((value) => Array.isArray(value.proposedExecpolicyAmendment));
      assert.deepEqual(evidence?.proposedExecpolicyAmendment,
        cuts.map((text) => d56Fit(text + 'Z tail', 8_000, false, [KEY, short])));
      assert.equal(run.requests[0]?.prompt, `Approve command: run ${literal}`);
    }
  });
});

test('short credentials spanning final parts settle before both display budgets', async () => {
  const head = 'QWE';
  const continuation = 'RTYUI retained.';
  const padding = 'y'.repeat(AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT - Buffer.byteLength(`…${head}${continuation}${ENDED}Z`));
  const count = Array.from({ length: 1025 }, (_, index) => index === 0 ? 'x'.repeat(3997) + head
    : index === 1 ? continuation : index === 1022 ? 'y'.repeat(3968) + ENDED + 'Z' : 'Retained text.');
  const parts = { count, bytes: [head, continuation, padding + ENDED + 'Z'.padEnd(8, 'q')] };
  const turnsByPrompt = Object.fromEntries(Object.entries(parts).map(([prompt, summary]) => {
    const id = 'cross-part-boundary';
    return [prompt, scriptedTurn([
      piece('item/started', { item: { id, type: 'reasoning', summary: [], content: [] } }),
      ...summary.map((_, summaryIndex) => piece('item/reasoning/summaryTextDelta', { itemId: id, summaryIndex, delta: 'Draft.' })),
      piece('item/completed', { item: { id, type: 'reasoning', summary, content: [] } }),
    ])];
  }));
  await withPlantingInstance({ extraSecretValues: [KEY, head + 'RTYUI'], harnessLogin: true, turnsByPrompt }, async (codex) => {
    for (const prompt of ['count', 'bytes'] as const) {
      const run = await playTurn(codex, prompt);
      assert.equal(run.failure, undefined);
      const item = run.events.find((event) => event.type === 'item.completed');
      assert.ok(item?.type === 'item.completed');
      const entries = item.payload.finalContent ?? [];
      const text = entries.map((entry) => entry.text).join('');
      const whole = d56Reference(parts[prompt].map((text, value) => ({ text, value })), [KEY, head + 'RTYUI']).stream;
      assert.ok(text.endsWith('…') && whole.startsWith(text.slice(0, -1)), `${prompt}: ${JSON.stringify(text.slice(-40))}`);
      assert.ok(entries.length <= 1024 && Buffer.byteLength(text) <= AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT);
      assert.ok(text.includes('[REDACTED] retained.'));
      assert.equal(run.events.filter((event) => event.type === 'runtime.warning' &&
        event.payload.code === 'codex_item_final_content_truncated').length, 1);
    }
  });
});

test('a regenerated plan settles the failed attempt’s native value, including an unannounced retry', async () => {
  const itemId = 'turn-display-plan';
  const opened = piece('item/started', { item: { id: itemId, type: 'plan', text: '' } });
  const regenerated = 'Regenerated plan.';
  const restart = [opened, piece('item/plan/delta', { itemId, delta: regenerated }),
    piece('item/completed', { item: { id: itemId, type: 'plan', text: regenerated } })];
  const willRetry = piece('error', { willRetry: true, error: { message: 'Reconnecting...', codexErrorInfo: 'responseStreamDisconnected' } });
  const first = [opened, piece('item/plan/delta', { itemId, delta: `Plan ${ENDED}` })];
  const turnsByPrompt = { announced: scriptedTurn([...first, willRetry, ...restart]), quiet: scriptedTurn([...first, ...restart]) };
  for (const enabled of [false, true]) {
    await withPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: [KEY], harnessLogin: true, turnsByPrompt }, async (codex) => {
      for (const prompt of ['announced', 'quiet']) {
        const run = await playTurn(codex, prompt);
        assert.equal(run.failure, undefined);
        const streamed = run.events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'plan_text'
          ? [event.payload.delta] : []).join('');
        assert.equal(streamed, d56Reference([{ value: 0, text: `Plan ${ENDED}` }, { value: 1, text: regenerated }], enabled ? [KEY] : []).stream, prompt);
        const completed = run.events.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'plan');
        assert.ok(completed?.type === 'item.completed');
        assert.equal(completed.payload.finalContent?.map((entry) => entry.text).join(''), regenerated);
        assert.equal(run.events.at(-1)?.type, 'turn.completed');
      }
    });
  }
});

test('ending a retried plan’s native value keeps its item and text reconciliation positions', async () => {
  const itemId = 'turn-reconcile-plan';
  const start = (text: string) => piece('item/started', { item: { id: itemId, type: 'plan', text } });
  const delta = (text: string) => piece('item/plan/delta', { itemId, delta: text });
  const failed = `Plan ${ENDED}`;
  const regenerated = ' Regenerated';
  const suffix = ' and completed.';
  const completedPlan = piece('item/completed', { item: { id: itemId, type: 'plan', text: failed + regenerated + suffix } });
  const afterRetry = [start(''), delta(regenerated), start(failed), completedPlan];
  const warning = piece('error', { willRetry: true, error: { message: 'Reconnecting...', codexErrorInfo: 'responseStreamDisconnected' } });
  const turnsByPrompt = {
    announced: scriptedTurn([start(''), delta(failed), warning, ...afterRetry]),
    quiet: scriptedTurn([start(''), delta(failed), ...afterRetry]),
    continuing: scriptedTurn([start(''), delta(failed), start(failed + regenerated), completedPlan]),
  };
  await withPlantingInstance({ extraSecretValues: [KEY], harnessLogin: true, turnsByPrompt }, async (codex) => {
    for (const prompt of ['announced', 'quiet', 'continuing']) {
      const run = await playTurn(codex, prompt);
      assert.equal(run.failure, undefined);
      const items = run.events.filter((event) => event.providerRefs?.itemId === itemId);
      assert.equal(items.filter(({ type }) => type === 'item.started').length, 1);
      const completed = items.filter((event) => event.type === 'item.completed');
      assert.equal(completed.length, 1);
      assert.equal(completed[0]?.payload.status, 'completed');
      assert.equal(completed[0]?.payload.finalContent, undefined);
      const streamed = items.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      const nativeValue = prompt === 'continuing' ? 0 : 1;
      assert.equal(streamed, d56Reference([{ value: 0, text: failed }, { value: nativeValue, text: regenerated + suffix }], [KEY]).stream);
      assert.equal(run.events.at(-1)?.type, 'turn.completed');
    }
  });
});

test('command summaries settle the whole value before trimming and bounding', async () => {
  const padding = 'z'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH - ENDED.length);
  const values = [KEY, KEY.slice(0, 4)];
  const rows = [
    { raw: ` ${ENDED} `, end: ENDED },
    { raw: padding + ENDED + '!', end: padding + ENDED },
    { raw: `${ENDED}!`, end: `${ENDED}!` },
  ];
  const turn = scriptedTurn(rows.map(({ raw }, index) => piece('item/completed', { item: {
    id: `command-${index}`, type: 'commandExecution', command: raw, cwd: '/workspace', status: 'completed', exitCode: 0,
  } })));
  for (const enabled of [false, true]) {
    await withPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: values, harnessLogin: true, policy: true,
      turnsByPrompt: { bounded: turn } }, async (codex) => {
      const run = await playTurn(codex, 'bounded');
      assert.equal(run.failure, undefined);
      const completed = run.events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution'
        ? [event.payload.details?.commandSummary] : []);
      const expected = rows.map(({ raw }) => d56Fit(raw, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, true, enabled ? values : []));
      assert.deepEqual(completed, expected);
    });
  }
});

test('a truncated final command capture marks a cut in settled display text', async () => {
  const key = `${KEY}AB`;
  const near = key.slice(0, 30);
  const padding = 'x'.repeat(AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT - Buffer.byteLength(`……${near}`)) + '…';
  const item = { id: 'capture', type: 'commandExecution', command: 'printf capture' };
  const turn = scriptedTurn([
    piece('item/started', { item: { ...item, status: 'inProgress' } }),
    piece('item/commandExecution/outputDelta', { itemId: item.id, delta: 'draft' }),
    piece('item/completed', { item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: `${padding}${near}Z tail` } }),
  ]);
  await withPlantingInstance({ extraSecretValues: [key, key.slice(0, 4)], harnessLogin: true,
    turnsByPrompt: { capture: turn } }, async (codex) => {
    const run = await playTurn(codex, 'capture');
    assert.equal(run.failure, undefined);
    const terminal = run.events.find((event) => event.type === 'item.completed');
    assert.ok(terminal?.type === 'item.completed');
    const text = terminal.payload.finalContent?.map((entry) => entry.text).join('');
    const whole = d56Reference([{ value: 0, text: `${padding}${near}Z tail` }], [key, key.slice(0, 4)]).stream;
    assert.ok(text?.endsWith('…') && whole.startsWith(text.slice(0, -1)), `unexpected displayed tail ${JSON.stringify(text?.slice(-42))}`);
    assert.equal(Buffer.byteLength(text!), AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT);
    const warning = run.events.findIndex((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_item_final_content_truncated');
    assert.ok(warning >= 0 && warning < run.events.indexOf(terminal));
  });
});

test('final capture cuts use actual replacement spans rather than placeholder spelling', async () => {
  const key = 'hidden-final-credential';
  const padding = 'x'.repeat(AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT - Buffer.byteLength('…') - 4);
  for (const [tail, fitted] of [[key, ''], ['[REDACTED]', '[RED']] as const) {
    const item = { id: 'marker-unit', type: 'commandExecution', command: 'printf capture' };
    const turn = scriptedTurn([
      piece('item/started', { item: { ...item, status: 'inProgress' } }),
      piece('item/commandExecution/outputDelta', { itemId: item.id, delta: 'draft' }),
      piece('item/completed', { item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: padding + tail } }),
    ]);
    await withPlantingInstance({ extraSecretValues: [key], harnessLogin: true, turnsByPrompt: { capture: turn } }, async (codex) => {
      const run = await playTurn(codex, 'capture');
      assert.equal(run.failure, undefined);
      const terminal = run.events.find((event) => event.type === 'item.completed');
      assert.ok(terminal?.type === 'item.completed');
      const text = terminal.payload.finalContent?.map((chunk) => chunk.text).join('');
      assert.ok(text === padding + fitted + '…', String(text?.slice(-20)));
    });
  }
});
