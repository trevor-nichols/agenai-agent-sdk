// ------------------------------------------------------------------------------------------------
//                publicParityWorker.ts - Verify a recorded public parity matrix in an isolated heap
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { corpusCasePaths, type CorpusPath, leafAt, object, replaceCorpusValue } from './nativeCorpus.js';
import { approvals, captures, next, publicLeaves, publicEventSequences } from './parityAssertions.js';
import { FOLLOWUP, replayPublicGrokRecording } from './publicRecording.js';
import { recordedResponses, type RecordedResponse } from './replayWire.js';

const [file] = process.argv.slice(2);
const recording = captures.find((entry) => entry.file === file);
assert.ok(file && recording, 'Unknown parity recording.');
const { fixture } = recording;
assert.ok(!JSON.stringify(fixture).includes(next), 'The native recording already contains the mutation marker.');

function isWholeUnknownMessage(path: CorpusPath) {
  return path[0] === 'turn' && ((path.length === 4 && path.at(-1) === 'method')
    || (path.length === 6 && path[2] === 'notify' && path[4] === 'update' && path.at(-1) === 'sessionUpdate'));
}

const settings = { ...(file.endsWith('plan-mode.json') ? { interactionMode: 'plan' as const } : {}) };
const control = await replayPublicGrokRecording(fixture, settings);
assert.deepEqual(control.failures, []);
assert.deepEqual(approvals(control).filter((menu) => !menu.some(([id]) => id === 'approve')), control.nativeMenus);
let checked = 0;
let unknownMessages = 0;
let responseEnvelopes = 0;
const responses = recordedResponses(fixture);
const responseForPath = (path: CorpusPath) => responses.find(({ source }) => source.every((key, index) => key === path[index]));
const isTrustRequest = (path: CorpusPath) => path[0] === 'surface' && path[1] === 'trust';
const cases = [...corpusCasePaths(fixture, 'classifications'), ...corpusCasePaths(fixture, 'objects')]
  .filter((path) => responseForPath(path) || isTrustRequest(path)
    || (path[0] === 'turn' && ['notify', 'request'].includes(String(path[2])) && path.length > 3));
const failures: string[] = [];
const run = async (entry: { readonly path: CorpusPath } | { readonly envelope: RecordedResponse }) => {
  const path = 'path' in entry ? entry.path : undefined;
  const original = path && leafAt(fixture, path);
  const label = 'envelope' in entry ? `${entry.envelope.source.join('.')} envelope` : entry.path.join('.');
  try {
    const response = path && responseForPath(path);
    const result = 'envelope' in entry
      ? await replayPublicGrokRecording(fixture, { ...settings, responseEnvelope: { response: entry.envelope, value: next } })
      : await replayPublicGrokRecording(replaceCorpusValue(fixture, entry.path, next), {
        ...settings, sessionInfoFallback: fixture.sessionInfo?.at(-1), wireMarker: {
          value: next, response, path: response ? [response.member, ...entry.path.slice(response.source.length)]
            : isTrustRequest(entry.path) ? ['params', ...entry.path.slice(2)] : entry.path.slice(3),
        },
      });
    if (response?.requestMethod === '_x.ai/interject' && path?.at(-1) === 'status' && original === 'queued') {
      // Replacing the acknowledgement itself removes delivery evidence. Still exercise the case and the runtime fence.
      assert.deepEqual(result.failures.map((error) => object(error).code), ['session_unusable']);
      assert.equal(result.promptCount, 1, 'No follow-up prompt may reach Grok after uncertain steering');
      assert.ok(result.publicReads.some((read) => object(read).status === 'delivery_uncertain'));
      assert.deepEqual(result.reverse, control.reverse, 'native reverse replies changed');
      assert.deepEqual(result.effects, control.effects, 'native mutation writes changed');
      checked += 1;
      return;
    }
    if (result.failures.length) { failures.push(`${label}: ${String(result.failures[0])}`); return; }
    assert.ok(publicLeaves(result, undefined).has(FOLLOWUP), 'follow-up turn output missing');
    assert.equal(result.launches, control.launches, 'the same native connection must survive');
    if (path && isWholeUnknownMessage(path)) {
      const code = path.at(-1) === 'sessionUpdate' ? 'grok_build_acp_unknown_session_update'
        : path[2] === 'request' ? 'grok_build_acp_unknown_reverse_method' : 'grok_build_acp_unknown_session_notification';
      const reports = result.diagnostics.filter(({ reasonCode }) => reasonCode === code);
      assert.ok(reports.length > 0, 'the unfamiliar message kind was not diagnosed');
      assert.ok(!JSON.stringify(reports).includes(next), 'the diagnostic included a native discriminator');
      if (path[2] === 'request') assert.ok(result.reverse.some(({ error }) => object(error).code === -32601),
        'unfamiliar reverse method was not refused with method-not-found');
      unknownMessages += 1;
      return;
    }
    assert.deepEqual(approvals(result), approvals(control), 'the application must see the full menus');
    assert.deepEqual(result.reverse, control.reverse, 'native reverse replies changed');
    assert.deepEqual(result.effects, control.effects, 'native mutation writes changed');
    const stopReasonChanged = path?.at(-1) === 'stopReason' && path.at(-2) === 'response';
    const actual = publicLeaves(result, original, stopReasonChanged);
    const absent = [...publicLeaves(control, original, stopReasonChanged)].filter(([leaf, count]) => (actual.get(leaf) ?? 0) < count);
    assert.deepEqual(absent, [], 'known data was lost');
    const sequences = publicEventSequences(result);
    for (const [subject, sequence] of publicEventSequences(control)) {
      const events = sequences.get(subject);
      if (stopReasonChanged
        || (path?.at(-1) === 'status' && object(leafAt(fixture, path.slice(0, -1))).sessionUpdate === 'tool_call_update')) {
        // An unknown terminal status can add an interim update or an uncertainty observation.
        // The original event types still have to arrive in order on each subject.
        let matched = 0;
        for (const type of events ?? []) if (type === sequence[matched]) matched += 1;
        assert.equal(matched, sequence.length, `event sequence lost an event for ${subject}`);
      } else {
        assert.deepEqual(events, sequence, `event sequence changed for ${subject}`);
      }
    }
    const receipts = (reads: unknown[]) => reads.map((entry) => object(entry).status).filter(Boolean);
    assert.deepEqual(receipts(result.publicReads), receipts(control.publicReads), 'public operation receipt changed');
    checked += 1;
    if ('envelope' in entry) responseEnvelopes += 1;
  } catch (error) { failures.push(`${label}: ${String(error).slice(0, 900)}`); }
}
const mutations = [...cases.map((path) => ({ path })), ...responses.map((envelope) => ({ envelope }))];
for (let index = 0; index < mutations.length; index += 8) await Promise.all(mutations.slice(index, index + 8).map(run));
assert.deepEqual(failures.slice(0, 20), []);
process.stdout.write(`${checked} parity cases, ${unknownMessages} whole-message cases, ${failures.length} failures\n`);
process.stdout.write(`${responseEnvelopes} response-envelope cases\n`);
