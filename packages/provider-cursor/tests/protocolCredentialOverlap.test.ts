// ------------------------------------------------------------------------------------------------
//                protocolCredentialOverlap.test.ts - Short credentials overlapping protocol tags
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseCursorRunSelection } from '../src/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, sessionInput, turn } from './support.js';
import { withCredentialRoute } from './support/credentialRoutes.js';
import { reference } from './support/d56Oracle.js';
import { recordings } from './support/recordings.js';

const tagFields = new Set(['category', 'code', 'effect', 'fieldKind', 'itemKind', 'kind', 'outcome', 'reason',
  'reasonCode', 'status', 'streamKind', 'type']);
const fixedIds = new Set(['providerKey', 'instanceId', 'sessionId', 'turnId', 'requestId', 'protocolVersion']);

function structure(value: unknown): readonly string[] {
  const entries = new Set<string>();
  function visit(value: unknown, field: string) {
    if (typeof value === 'string' && (tagFields.has(field) || fixedIds.has(field))) entries.add(`${field}=${value}`);
    else if (Array.isArray(value)) for (const entry of value) visit(entry, field);
    else if (value !== null && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) visit(entry, key);
    }
  }
  visit(value, '');
  return [...entries].sort();
}

function protectsSelection(index: number, secret: string) {
  const { id, requestId, model } = recordings[index]!.result;
  // A native field can end on a credential fragment. For example, "run-fixture"
  // ends in the first half of "read". Use the independent D56 field oracle.
  const parameters = model?.params?.flatMap(pair => [pair.id, pair.value]) ?? [];
  const fields = [id, requestId, model?.id, ...parameters];
  return fields.some(text => text !== undefined && reference([{ value: 0, text }], [secret]) !== text);
}

async function protocolReplay(ordered: boolean, secrets: readonly string[] = []) {
  const published: (readonly string[])[] = [];
  for (const [index, fixture] of recordings.entries()) {
    const diagnostic: { reasonCode: string }[] = [];
    const sdk = createScriptedCursorSdk({ ...fixture, agentId: '739-8301', rows: [...fixture.rows,
      // Exercise the public diagnostic boundary on each replay.
      { source: 'message', payload: { type: 'test_additive_message' } },
    ] }, { ordered });
    await withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = await collect(session.startTurn(turn).outputs);
      const last = events(output).at(-1);
      assert(last?.type === 'turn.completed');
      const outcome = fixture.result.status === 'error' ? 'failed' : fixture.result.status === 'cancelled' ? 'canceled' : 'completed';
      assert.equal(last.payload.outcome, outcome, fixture.origin);
      const terminal = output.find(entry => entry.kind === 'event' && entry.event.type === 'turn.completed');
      assert(terminal?.kind === 'event');
      const reason = secrets.some(secret => protectsSelection(index, secret)) ? 'protected' : 'missing_identity';
      assert.deepEqual(parseCursorRunSelection(terminal.evidence), { kind: 'unavailable', reason }, fixture.origin);
      published.push(structure([...output.filter((entry) => entry.kind !== 'event'
        || entry.event.type !== 'runtime.warning' || entry.event.payload.code !== 'cursor_optional_identifier_private'), ...diagnostic]));
    }, { extraSecretValues: secrets, onDiagnostic({ reasonCode }) { diagnostic.push({ reasonCode }); } });
  }
  return published;
}

test('short credentials overlapping protocol tags leave the validated observations and diagnostics intact', async (t) => {
  const source = new URL('../src/node/', import.meta.url);
  const nativeModules = (await readdir(source)).filter((name) => name.endsWith('.ts'));
  const contents = (await Promise.all(nativeModules.map((name) => readFile(new URL(name, source), 'utf8')))).join('\n');
  const codes = new Set([...contents.matchAll(/['"](cursor_[a-z][a-z_]+)['"]/gu)].map((match) => match[1]!));
  const authoredTags = [...contents.matchAll(/\b(\w+):\s*['"]([\w.:-]+)['"]/gu)]
    .flatMap((match) => tagFields.has(match[1]!) ? [match[2]!] : []);
  const direct = await protocolReplay(false);
  const ordered = await protocolReplay(true);
  const tags = new Set([...codes, ...authoredTags, ...[...direct, ...ordered].flat().flatMap((entry) => {
    const at = entry.indexOf('=');
    return tagFields.has(entry.slice(0, at)) ? [entry.slice(at + 1)] : [];
  })]);
  tags.add('protected');
  const probes = new Set<string>([
    'tool', 'call', 'shell', 'read', 'completed', 'cursor_', 'cursor', 'cursor:test', 'turn:cursor', 'session:cursor',
  ]);
  for (const tag of tags) {
    if (!/^[a-z\d_.:-]+$/iu.test(tag)) continue;
    for (const part of tag.split(/[_.:-]/u)) if (part.length >= 3) probes.add(part.slice(0, 10));
  }
  for (const tag of tags) assert([...probes].some((probe) => tag.includes(probe)), `tag has no collision probe: ${tag}`);
  assert([...direct, ...ordered].every((entries) => entries.includes('reasonCode=cursor_message_kind_unknown')));
  let cases = 0;
  for (const secret of probes) for (const [isOrdered, expected] of [[false, direct], [true, ordered]] as const) {
    // A collision inside a result identifier or model changes this one reason
    // on the legacy handles. A collision only in a protocol tag changes nothing.
    const baseline = expected.map((entries, index) => protectsSelection(index, secret)
      ? entries.map(tag => tag === 'reason=missing_identity' ? 'reason=protected' : tag).sort() : entries);
    assert.deepEqual(await protocolReplay(isOrdered, [secret]), baseline, JSON.stringify({ secret, isOrdered }));
    cases += recordings.length;
  }
  assert.equal(cases, probes.size * recordings.length * 2);
  t.diagnostic(`${codes.size} source codes, ${tags.size} distinct tags, ${probes.size} short credential probes, ${cases} recording replays`);
});
