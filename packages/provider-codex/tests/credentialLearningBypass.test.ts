import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { learnedValueCasts, learningCalls, sourceCaptureCalls, spellingCalls } from './support/credentialLearning.js';

const BYPASS = `import { codexNativeText, codexSpellingForms } from './credentialSpellings.js';
import { codexReadScalar, type CodexLearnedValue } from './credentialValues.js';

export function feedRaw(entry: { readonly raw: readonly string[] }, learn: (values: readonly CodexLearnedValue[]) => void): void {
  for (const form of entry.raw) learn(codexReadScalar(codexNativeText('libraryVariable', form)));
}

export function registerSpelling() {
  const source = codexNativeText('libraryVariable', 'test-value-0000');
  return codexSpellingForms(source, source.text, 0, source.text);
}

export function forged(learn: (values: readonly CodexLearnedValue[]) => void): void {
  learn([{ text: 'test-value-0000' } as unknown as CodexLearnedValue]);
}
`;

test('the census sees a structural learning callback, an undeclared source reader, direct spelling derivation and a forged brand', (t) => {
  const source = mkdtempSync(join(tmpdir(), 'codex-learning-bypass-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL('../src/node/', import.meta.url)), source, { recursive: true });
  writeFileSync(join(source, 'bypass.ts'), BYPASS);

  assert.equal(learningCalls(source).filter((call) => call.startsWith('bypass.ts')).length, 2);
  assert.equal(sourceCaptureCalls(source).filter((call) => call.startsWith('bypass.ts')).length, 2);
  assert.deepEqual(spellingCalls(source).filter((call) => call.startsWith('bypass.ts')), ['bypass.ts registerSpelling: codexSpellingForms']);
  assert.equal(learnedValueCasts(source).filter((call) => call.startsWith('bypass.ts')).length, 1);
});
