// ------------------------------------------------------------------------------------------------
//                credentialFields.test.ts - Every published native string is a view of its own (D56, checklist 6)
// ------------------------------------------------------------------------------------------------
// D56 view (a) covers every native string the provider publishes, not only streams: a Bash call's command
// reaches the tool item's summary, Claude's suggested rule reaches the permission prompt's option text, and
// a file tool's content, old text and structuredPatch lines reach its proposal and diff, each between
// provider text. With the key's prefix ending each string at every length, and its suffix starting each
// string at every point, each published copy is exactly what the oracle computes for that native string
// on its own; the ordinary twin is untouched.
// The proposal and diff case is in tests/credentialFieldDiffs.test.ts, so the runner parallelises the two.

import assert from 'node:assert/strict';
import test from 'node:test';

import { expectedValue } from './support/credentialOracle.js';
import { bash, fields, PLANTS, run, VALUES } from './support/credentialFieldPlants.js';
import { CREDENTIAL, ORDINARY } from './support/routes.js';

test('a command summary and a prompt\'s rule text: every published field holding a native string is the oracle\'s view of it', { timeout: 600_000 }, async (t) => {
  for (const { shape, around } of PLANTS) {
    for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
      const [command, rule] = [around(value, 'echo field-check '), around(value, 'field-rule ')];
      const published = fields(await run(t, bash(command, rule)));
      for (const [native, marker] of [[command, 'field-check'], [rule, 'field-rule']] as const) {
        const holding = published.filter((field) => field.includes(marker));
        const expected = protectedRun ? expectedValue(VALUES, native) : native;
        assert.ok(holding.length > 0, `${native}: published nowhere`);
        for (const field of holding) assert.ok(field.includes(expected), `${shape}: ${JSON.stringify(field).slice(0, 160)} lacks ${expected}`);
      }
    }
  }
});
