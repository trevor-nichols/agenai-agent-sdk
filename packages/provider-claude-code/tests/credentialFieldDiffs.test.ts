// ------------------------------------------------------------------------------------------------
//                credentialFieldDiffs.test.ts - A file tool's proposal and diff, each native string its own view (D56, checklist 6)
// ------------------------------------------------------------------------------------------------
// A file tool's content, old text and structuredPatch lines reach its proposal and diff between provider text; with the
// key's prefix ending each string at every length, and its suffix starting each string at every point, each published copy
// is exactly what the oracle computes for that native string on its own; the ordinary twin is untouched.

import assert from 'node:assert/strict';
import test from 'node:test';

import { expectedValue } from './support/credentialOracle.js';
import { files, fileStreams, PLANTS, run, VALUES } from './support/credentialFieldPlants.js';
import { CREDENTIAL, ORDINARY } from './support/routes.js';

test('a file tool\'s proposal and diff: each embedded native string is a value of its own, between provider text', { timeout: 600_000 }, async (t) => {
  for (const { shape, around } of PLANTS) {
    for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
      // The Write's content has no final newline: in the stream, the provider's newline and marker follow the value.
      const [content, old] = [around(value, 'export ANTHROPIC_API_KEY='), around(value, 'API_KEY=')];
      const streams = fileStreams(await run(t, files(content, old)));
      const shown = (native: string) => protectedRun ? expectedValue(VALUES, native) : native;
      const lines = [`+${shown(content)}\n\\ No newline at end of file\n`, `-${shown(old)}\n`, `${shown(`-${old}`)}\n`];
      for (const line of lines) assert.ok(streams.some((stream) => stream.includes(line)), `${shape}: no file stream holds ${JSON.stringify(line)}: ${JSON.stringify(streams)}`);
    }
  }
});
