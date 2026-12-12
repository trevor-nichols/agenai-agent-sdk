// ------------------------------------------------------------------------------------------------
//                d56Surfaces.ts - Register whole native-cut cases for one ingress bound
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { type CursorSdkFixtureRow } from '../../src/testing/index.js';
import { atCut, exits } from './cutReplay.js';
import { nativeCopy, partitions, profiles, profileServers, profileTokens, reference, referenceField, variants,
  type Piece } from './d56Oracle.js';
import { compatibility } from './recordings.js';
import { leaf, visit } from './wire.js';
import { root, ended, shellStart, stdout, shellFinal, childText, childFinal, marker, stderr } from './d56Rows.js';

type Surface = 'shell' | 'root' | 'child steps' | 'Task snapshots';
const surfaces = ['shell', 'root', 'child steps', 'Task snapshots'] as const;
const profileCounts = {
  shell: [804, 1_668, 1_380, 1_956, 1_668, 1_956, 3_108],
  root: [720, 2_970, 2_040, 4_080, 2_970, 4_080, 10_320],
  'child steps': [888, 3_498, 2_424, 4_776, 3_498, 4_776, 11_928],
  'Task snapshots': [768, 2_748, 1_944, 3_696, 2_748, 3_696, 8_928],
};
type Observation = { row: CursorSdkFixtureRow; piece?: Piece };

function program(surface: Surface, chunks: string[][], extension: string | undefined) {
  const observations: Observation[] = [];
  if (surface === 'shell') observations.push({ row: shellStart });
  const values: string[] = [];
  chunks.forEach((parts, value) => {
    if (value && surface === 'root') observations.push({ row: ended });
    if (value && surface === 'child steps') observations.push({ row: marker(value) });
    for (const text of parts) {
      if (!text) continue;
      values[value] = (values[value] ?? '') + text;
      let row: CursorSdkFixtureRow;
      if (surface === 'shell') row = value === 0 ? stdout(text) : stderr(text);
      else if (surface === 'root') row = root(text);
      else if (surface === 'child steps') row = childText(text);
      else {
        const done = childFinal(...values);
        assert(done.source === 'delta' && done.payload.type === 'tool-call-completed');
        row = { source: 'delta', payload: { ...done.payload, type: 'partial-tool-call' } };
      }
      observations.push({ row, piece: { value, text } });
    }
  });
  const value = values.length - 1;
  if (surface === 'root') {
    return { observations, finalText: extension === undefined ? undefined : values[value]! + extension,
      tail: extension ? { value, text: extension } : undefined };
  }
  if (extension !== undefined) {
    values[value] += extension;
    const row = surface === 'shell' ? shellFinal(values[0]!, values[1]) : childFinal(...values);
    observations.push({ row, ...(extension ? { piece: { value, text: extension } } : {}) });
  }
  return { observations, finalText: undefined, tail: undefined };
}

function fields(output: Awaited<ReturnType<typeof atCut>>) {
  const ids = new Map<string, number>();
  function normalize(value: unknown, field = ''): unknown {
    if (typeof value === 'string' && ['itemId', 'collaborationId', 'rootCollaborationId', 'parentCollaborationId'].includes(field)) {
      if (!ids.has(value)) ids.set(value, ids.size);
      return ids.get(value);
    }
    if (Array.isArray(value)) return value.map((entry) => normalize(entry, field));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      .filter(([name]) => !['occurredAt', 'createdAt', 'updatedAt', 'terminalAt'].includes(name))
      .map(([name, entry]) => [name, normalize(entry, name)]));
    return value;
  }
  // Credential holds may split content and postpone item closure. Compare
  // every other field by subject and phase, and progress separately below.
  const facts = output.flatMap((event) => {
    if (event.type === 'content.delta') return [];
    if (event.type !== 'collaboration.updated') return [normalize(event)];
    const { progress: _progress, ...node } = event.payload.node;
    return [normalize({ ...event, payload: { ...event.payload, node } })];
  });
  return [...new Set(facts.map((fact) => JSON.stringify(fact)))].sort();
}

function assertGuardedFields(event: Awaited<ReturnType<typeof atCut>>[number], candidates: readonly string[], tokens: ReturnType<typeof profileTokens>,
  label: string) {
  if (event.type === 'content.delta') return;
  const value = event.type === 'collaboration.updated' ? { ...event.payload, node: { ...event.payload.node, progress: undefined } } : event.payload;
  for (const path of visit(value, (value, path) => typeof value === 'string' &&
    !String(path.at(-1)).endsWith('Id'))) {
    // Protocol IDs are generated or aliased, and the comparison below
    // checks their references. A random ID is not a native string view.
    const text = String(leaf(value, path));
    assert.equal(referenceField(text, candidates, tokens), text, label);
  }
  for (const path of visit(value, Array.isArray)) {
    const list = leaf(value, path);
    const parts = visit(list, (value, entry) => typeof value === 'string' &&
      (typeof entry.at(-1) === 'number' || ['text', 'delta', 'content', 'output', 'stdout', 'stderr'].includes(String(entry.at(-1)))))
      .map((entry, value) => ({ text: String(leaf(list, entry)), value }));
    assert.equal(reference(parts, candidates, tokens), parts.map(({ text }) => text).join(''), label);
  }
}

export function testD56Surfaces(smallBound: boolean) {
  for (const surface of surfaces) {
    test(`D56 ${surface} observes the full-text oracle at every native cut (${smallBound ? 8 : 'default'})`, async (t) => {
      const compared = new Set<string>();
      const coverage = new Set<string>();
      let count = 0;
      let planned = 0;
      for (const [profileIndex, profile] of profiles.entries()) {
        const started = count;
        const tokens = profileTokens(profile);
        // An entry profile's credential comes from its MCP entry, not from a declared value.
        const servers = profileServers(profile);
        const keys = servers ? [] : profile.candidates;
        const head = profile.subject.slice(0, -2);
        const layouts = [
          ...Array.from({ length: head.length + 1 }, (_, at) => [[head.slice(0, at), head.slice(at)]]),
          ...partitions(head, surface === 'shell' ? 2 : 3).slice(1).map((values) => values.map((text) => [text])),
        ];
        assert.equal(layouts.length, head.length + 1 + head.length - 1 +
          (surface === 'shell' ? 0 : (head.length - 1) * (head.length - 2) / 2));
        for (const chunks of layouts) for (const variant of variants) {
          const extension = nativeCopy(head, profile.subject, variant)?.slice(head.length);
          const { observations, finalText, tail } = program(surface, chunks, extension);
          planned += (observations.length + 1) * exits.length;
          for (let cut = 0; cut <= observations.length; cut++) for (const exit of exits) {
            const visible = observations.slice(0, cut);
            const finish = cut === observations.length && exit !== 'crash';
            const rows = visible.map(({ row }) => row);
            const pieces = visible.flatMap(({ piece }) => piece ?? []);
            if (tail && finish) pieces.push(tail);
            const expected = reference(pieces, profile.candidates, tokens);
            const setup = { smallBound, ...(finish && finalText !== undefined ? { finalText } : {}) };
            const plain = await atCut(compatibility, rows, exit, true, [], setup);
            const actual = await atCut(compatibility, rows, exit, true, keys, { ...setup, ...(servers ? { mcpServers: servers } : {}) });
            const label = JSON.stringify({ profile: profile.name, chunks, variant, cut, exit });
            assert.equal(plain.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''),
              pieces.map(({ text }) => text).join(''), label);
            let published = '';
            for (const event of actual) {
              if (event.type === 'content.delta') published += event.payload.delta;
              if (event.type === 'collaboration.updated') {
                const progress = published.trim();
                assert.equal(event.payload.node.progress, progress || undefined, label);
              }
              assertGuardedFields(event, profile.candidates, tokens, label);
            }
            assert.equal(published, expected, label);
            assert.deepEqual(fields(actual), fields(plain), label);
            assert(!compared.has(label));
            compared.add(label);
            coverage.add(JSON.stringify([profile.name, chunks.length, variant, exit]));
            count++;
          }
        }
        assert.equal(count - started, profileCounts[surface][profileIndex], profile.name);
      }
      assert.equal(count, planned);
      assert.equal(compared.size, count);
      assert.equal(coverage.size, profiles.length * (surface === 'shell' ? 2 : 3) * variants.length * exits.length);
      t.diagnostic(`${count} guarded and credential-free pairs`);
    });
  }
}
