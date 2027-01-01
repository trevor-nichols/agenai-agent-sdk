// ------------------------------------------------------------------------------------------------
//                surface.test.ts - The native ingress shape graph against the installed SDK's declarations
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import './support/isolatedHome.mjs';
import { recordings } from './support/recordings.js';
import { cursorIngressShapes, mergeIngressShapes } from '../scripts/native-shapes.js';
import { projectCursorNativeShape } from '../src/node/nativeShape.js';
import { cursorNativeShapes } from '../src/node/nativeShapeData.js';

test('native ingress shape graph matches the installed SDK’s nested declarations', (t) => {
  const graph = cursorIngressShapes();
  // The recorded graph merges every recorded release; the installed release adds nothing to it.
  assert.deepEqual(mergeIngressShapes(cursorNativeShapes), cursorNativeShapes);
  assert.deepEqual(mergeIngressShapes(cursorNativeShapes, graph), cursorNativeShapes);
  assert.deepEqual(Object.keys(graph.roots), ['delta', 'stream', 'connection', 'runResult']);
  const properties = graph.nodes.flatMap((shape) => shape.kind === 'object' ? Object.keys(shape.fields) : []);
  assert(properties.includes('callId') && properties.includes('modelCallId') && properties.includes('run_id'));
  t.diagnostic(`${graph.nodes.length} shape nodes, ${properties.length} field declarations across four native ingress roots`);

  for (const recording of recordings) {
    const paths = new Set<string>();
    const add = (path: string) => paths.add(path);
    for (const row of recording.rows) {
      if (row.source === 'delta') {
        const envelope = { ...row.callbackFields, update: row.payload };
        assert.deepEqual(projectCursorNativeShape('delta', envelope, add), envelope);
      }
      if (row.source === 'message') assert.deepEqual(projectCursorNativeShape('stream', row.payload, add), row.payload);
    }
    assert.deepEqual(projectCursorNativeShape('runResult', recording.result, add), recording.result);
    assert.equal(paths.size, 0, `${recording.origin}: ${[...paths].join(', ')}`);
  }
  assert.equal(recordings.length, 10);
});

test('the merged result shape preserves nested structured output and still detects unrelated fields', () => {
  const paths: string[] = [];
  const structuredOutput = { items: [null, { value: 'fixture' }] };
  const result = projectCursorNativeShape('runResult', { structuredOutput, extra: 'unrecognized' }, path => paths.push(path));
  assert.deepEqual(result, { structuredOutput });
  assert.deepEqual(paths, ['runResult.extra']);
});
