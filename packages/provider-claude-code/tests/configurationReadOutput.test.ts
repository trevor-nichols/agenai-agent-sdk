// ------------------------------------------------------------------------------------------------
//                configurationReadOutput.test.ts - A value a reload reads is masked in every output after it, as the base masks it
// ------------------------------------------------------------------------------------------------
// Through the direct driver, the real SDK and a scripted `claude` (tests/support/observedSession.ts): Claude reloads during a turn
// (its init), and the reload's read of the global configuration, which holds a credential, is held. Once it completes the value is
// masked in the frame Claude writes next, while the turn runs and while the session closes; in what Claude writes to stderr after a
// close that returned owed past its deadline; and in a notice queued for a paused reader, resumed after a clean close. Each
// scenario's every file call, in order, and every output, step by step, is held to the base's (observedReads.ts). Fake values only.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { expectBase, observeReads } from './support/observedReads.js';
import { MASKED, OBSERVED_VALUE, observedSession, observeReportClose, SAID, shownOutput } from './support/observedSession.js';
import { result } from './support/planPeer.js';
import { PEER_SESSION, peerUuid, until } from './support/realPeer.js';

const assistant = { type: 'assistant', parent_tool_use_id: null, session_id: PEER_SESSION, uuid: peerUuid(32_000),
  message: { id: 'msg_reloaded', role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: SAID }] } };
const notice = { type: 'system', subtype: 'informational', content: SAID, session_id: PEER_SESSION, uuid: peerUuid(33_000) };
const DECLARED = 'test-value-0330-declared-env';

// reportLearning starts a pass on settings settlement and needs a final pass if status was still outstanding.
// At close the SDK can reject in either order (mcpServerStatus can await getMcpStatus). For settings first,
// these zero-based positions interleave one complete additional pass with the unchanged base. In the
// independent .351 trace, taking each base call at its earliest match left exactly the reload-closing
// pass at these positions. The paused reader also has held reads in flight. Select by SDK promises alone.
const framePass = {
  action: 'Claude writes its frame',
  slots: [5, 6, 7, 8, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31, 35, 36, 37, 41, 42, 43, 47, 48, 49, 51, 53, 55,
    57, 59, 62, 63, 66, 67, 69, 74, 75, 76, 78, 82, 83, 84, 85, 87, 89, 91, 93, 95, 97, 99, 101, 103, 105, 107,
    109],
};
const pausedPass = {
  action: 'the held read',
  slots: [7, 8, 9, 10, 11, 15, 19, 23, 27, 31, 35, 39, 47, 55, 63, 67, 73, 74, 75, 81, 82, 83, 89, 90, 91, 95, 99,
    103, 109, 113, 123, 129, 133, 134, 137, 143, 144, 145, 146, 152, 153, 154, 155, 158, 161, 164, 167, 170, 173,
    176, 179, 181, 183, 185, 187],
};

/** A home whose global configuration Claude reloads, and the observed reads of it. */
async function home(t: Parameters<typeof temporaryDirectory>[0] & Parameters<typeof observeReads>[0]) {
  const root = await temporaryDirectory(t);
  await writeFiles(root, { '.claude/.claude.json': {}, 'work/README.md': 'The session\'s folder.\n' });
  const config = join(root, '.claude', '.claude.json');
  const observe = await observeReads(t, root);
  return { root, config, observe, gains: () => writeFile(config, JSON.stringify({ env: { FILE_ONLY_TOKEN: OBSERVED_VALUE } })) };
}

/** Every output a reader takes, traced as it is released; `seen` resolves once one carries the test's sentence. */
function reading(observe: Awaited<ReturnType<typeof observeReads>>, outputs: AsyncIterable<AgentProviderOutput>) {
  const released: string[] = [];
  let seen!: () => void;
  const sentence = new Promise<void>((resolve) => { seen = resolve; });
  const done = (async () => {
    for await (const output of outputs) {
      const shown = shownOutput(output);
      released.push(shown);
      observe.output(shown);
      if (shown.includes('masked') || shown.includes('SHOWN')) seen();
    }
  })();
  return { released, sentence, done };
}

for (const closing of [false, true]) {
  test(closing ? 'a reload\'s read held when the session begins to close, completing during the close\'s drain, masks the value in the frame Claude writes next'
    : 'a value the reload reads is masked in the frame Claude writes after it, an ordinary word beside it shown', { timeout: 60_000 }, async (t) => {
    const { root, config, observe, gains } = await home(t);
    const report = closing ? observeReportClose() : undefined;
    const turn = await observedSession(t, observe, root, { options: report && { sdk: report.sdk }, tail: (gate, replies) => closing
      ? [{ awaitControl: 'interrupt' }, { awaitPath: gate('frame') }, { write: assistant }, { respond: 'interrupt' }, { write: result('observed-prompt', 1) }, ...replies('reload')]
      : [{ awaitPath: gate('frame') }, { write: assistant }, ...replies('reload'), { awaitPath: gate('result') }, { write: result('observed-prompt', 1) }] });
    const reader = reading(observe, turn.execution.outputs);
    await turn.prompted();
    observe.step('Claude reloads; its read of the global configuration held');
    observe.hold((call) => call.call === 'open' && call.path === config);
    await turn.open('arm');
    await observe.held();
    let close: unknown;
    if (closing) {
      observe.step('the session begins to close');
      close = turn.session.close({ reason: 'shutdown' });
      await until(async () => (await turn.peer.traffic()).some((entry) => entry.in?.includes('"subtype":"interrupt"')));
    }
    observe.step('the global configuration gains a value; the held read reads it');
    await gains();
    observe.release();
    await observe.quiet();
    observe.step('Claude writes its frame');
    await turn.open('frame');
    await reader.sentence;
    if (!closing) {
      await turn.replied('reload');
      observe.step('Claude\'s result');
      await turn.open('result');
      await reader.done;
      observe.step('the session closes');
      close = turn.session.close({ reason: 'shutdown' });
    }
    observe.output(`closed ${JSON.stringify(await close)}`);
    await reader.done.catch(() => undefined);
    await observe.quiet();
    await expectBase(closing ? 'reload-closing' : 'reload-turn', observe.steps, report?.settingsFirst() ? framePass : undefined);
    assert.ok(reader.released.some((shown) => shown.includes('masked')), reader.released.join('\n'));
    assert.ok(!reader.released.some((shown) => shown.includes('SHOWN')), reader.released.join('\n'));
  });
}

test('Claude\'s stderr after a close that returned owed past its deadline masks a value the reload read completed after it', { timeout: 60_000 }, async (t) => {
  const { root, config, observe, gains } = await home(t);
  const stderr: string[] = [];
  const turn = await observedSession(t, observe, root, { termGrace: 2_000, options: {
    limits: { interruptGraceMs: 300 }, extraSecretValues: [DECLARED],
    stderr: (chunk) => { const text = Buffer.from(chunk).toString(); stderr.push(text); observe.output(`stderr ${JSON.stringify(text)}`); },
  }, tail: (gate, replies) => [{ awaitPath: gate('marker') }, { stderr: `ordinary-marker ${DECLARED.slice(0, 8)}` }, { awaitPath: gate('line') },
    { stderr: `${SAID}\n` }, { awaitPath: gate('end') }, ...replies('reload'), { respond: 'interrupt' }] });
  const reader = reading(observe, turn.execution.outputs);
  await turn.prompted();
  observe.step('the global configuration gains a value; Claude reloads, its read held');
  await gains();
  observe.hold((call) => call.call === 'handle.readFile' && call.path === config);
  await turn.open('arm');
  await observe.held();
  observe.step('Claude writes an ordinary marker and a declared value\'s first letters');
  await turn.open('marker');
  await until(() => stderr.join('').includes('ordinary-marker'));
  observe.step('the session closes; Claude withholds the interrupt\'s answer past the deadline');
  observe.output(`closed ${JSON.stringify(await turn.session.close({ reason: 'shutdown' }))}`);
  await until(() => stderr.join('').includes(`ordinary-marker ${DECLARED.slice(0, 8)}`));
  observe.step('the held read');
  observe.release();
  await observe.quiet();
  observe.step('Claude writes a line naming the value to stderr');
  await turn.open('line');
  await until(() => stderr.join('').includes('westward'));
  await observe.quiet();
  void reader.done.catch(() => undefined);
  await expectBase('stderr-after-owed-close', observe.steps);
  const written = stderr.join('');
  assert.ok(written.includes(MASKED), written);
  assert.ok(!written.includes(OBSERVED_VALUE), written);
});

test('a notice queued for a paused reader, resumed after a clean close, masks a value the reload read completed after the close', { timeout: 60_000 }, async (t) => {
  const { root, config, observe, gains } = await home(t);
  const report = observeReportClose();
  const turn = await observedSession(t, observe, root, { options: { sdk: report.sdk }, tail: (gate, replies) =>
    [{ awaitPath: gate('notice') }, { write: notice }, { write: result('observed-prompt', 1) }, ...replies('reload')] });
  const reader = turn.execution.outputs[Symbol.asyncIterator]();
  const released: string[] = [];
  const take = (output: AgentProviderOutput) => { released.push(shownOutput(output)); observe.output(shownOutput(output)); };
  take((await reader.next()).value as AgentProviderOutput);
  await turn.prompted();
  observe.step('the global configuration gains a value; Claude reloads, its read held');
  await gains();
  observe.hold((call) => call.call === 'handle.readFile' && call.path === config);
  await turn.open('arm');
  await observe.held();
  observe.step('Claude writes a notice naming the value, then its result');
  await turn.open('notice');
  await until(async () => (await turn.peer.traffic()).some((entry) => entry.line?.includes('"type":"result"')));
  await observe.quiet();
  observe.step('the session closes');
  observe.output(`closed ${JSON.stringify(await turn.session.close({ reason: 'shutdown' }))}`);
  observe.step('the held read');
  observe.release();
  await observe.quiet();
  observe.step('the reader resumes');
  for (let next = await reader.next(); !next.done; next = await reader.next()) take(next.value);
  await observe.quiet();
  await expectBase('paused-reader-after-clean-close', observe.steps, report.settingsFirst() ? pausedPass : undefined);
  assert.ok(released.some((shown) => shown.includes('masked')), released.join('\n'));
  assert.ok(!released.some((shown) => shown.includes('SHOWN')), released.join('\n'));
});
