// ------------------------------------------------------------------------------------------------
//                credentialReferenceMatrix.test.ts - Item 6's reference forms at every source of configured credential text, through the public driver - Dependencies: credentialReferenceSources
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { FORMS, published, SOURCES, UNSEEN, type Form } from './support/credentialReferenceSources.js';

const pieces = (forms: readonly Form[]) => [...forms.map((form) => form.value), ...forms.flatMap((form) => form.alone ? [form.alone] : [])];
const textOf = (forms: readonly Form[]) => `Values: ${pieces(forms).join(' | ')} .\n`;

const wrong: string[] = [];
let cases = 0;

for (const source of SOURCES) {
  test(`references at ${source.id}: reference syntax alone teaches nothing, a literal is judged whole, each literal a reference holds alone`, async (t) => {
    for (const secret of source.names === 'both' ? [true, false] : [true]) {
      const groups: readonly (readonly Form[])[] = source.scalar ? FORMS.map((form) => [form]) : [FORMS];
      for (const forms of groups) {
        const entries = forms.map((form) => source.name(form, FORMS.indexOf(form), secret));
        const { config, env } = await source.build(entries, t);
        for (const name of UNSEEN) assert.ok(!(name in env), `${name} must stay unset`);
        const shown = await published(config, env, textOf(forms));
        for (const form of forms) {
          const want = secret ? form.secret : form.ordinary;
          const wholeShown = shown.includes(`${form.value} |`) || shown.includes(`${form.value} .`);
          const aloneWant = form.alone === undefined ? undefined : secret || form.ordinary === 'hidden' ? 'hidden' : 'shown';
          const aloneShown = form.alone === undefined ? undefined : shown.includes(`| ${form.alone} `);
          cases += 1;
          if ((want === 'shown') !== wholeShown || (aloneWant !== undefined && (aloneWant === 'shown') !== aloneShown)) {
            wrong.push(`${source.id} ${secret ? 'secret' : 'ordinary'} ${form.id}: whole ${wholeShown ? 'shown' : 'hidden'} (want ${want})${
              aloneWant === undefined ? '' : `, alone ${aloneShown ? 'shown' : 'hidden'} (want ${aloneWant})`}`);
          }
        }
      }
    }
  });
}

test('every reference case at every source is right', () => {
  assert.equal(cases, SOURCES.reduce((sum, source) => sum + FORMS.length * (source.names === 'both' ? 2 : 1), 0));
  assert.deepEqual(wrong, []);
});
