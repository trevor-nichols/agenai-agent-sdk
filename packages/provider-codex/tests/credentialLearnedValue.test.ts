// ------------------------------------------------------------------------------------------------
//                credentialLearnedValue.test.ts - Only credentialValues.ts makes what the credential set learns: the typecheck is the census - Dependencies: credentialValues, credentialSites
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { codexNativeText } from '../src/node/credentialSpellings.js';
import type { CodexCredentialSet } from '../src/node/credentials.js';
import type { CodexCredentialSink } from '../src/node/credentialSites.js';
import { codexStoreSpelling } from '../src/node/storeFields.js';
import { codexReadScalar, type CodexLearnedValue } from '../src/node/credentialValues.js';

/** Never called: each line states what the typecheck refuses, so a learning path that skips item 6's rules does not compile. */
function refusedByTheTypecheck(sink: CodexCredentialSink, store: CodexCredentialSet): void {
  // @ts-expect-error a store reader must carry source and spelling evidence, even on the partial-results path
  store.learnStored(['test-value-0000-decoded-only']);
  // @ts-expect-error an encoded source must enter through its file reader
  codexNativeText('awsSsoCache', 'test-value-0000-dropped-written-form');
  // @ts-expect-error raw configured text is no learned value: it reaches the set only through credentialValues.ts
  sink.learn(['${GITHUB_TOKEN:-test-value-0000-raw-default}']);
  // @ts-expect-error a value shaped by hand is none either: only the value module brands one
  sink.learn([{ text: 'test-value-0000-hand-made', minimum: 1, declared: false }]);
  // @ts-expect-error the sink takes no raw value under any of its former names
  sink.value('test-value-0000-raw-field');
  // @ts-expect-error nor one read from the environment as it is
  sink.environmentValue('${GITHUB_TOKEN}');
}

test("a configured value reaches the set only as credentialValues.ts reads it: reference syntax alone teaches nothing, a default's literal is learned alone beside the value", () => {
  assert.equal(typeof refusedByTheTypecheck, 'function');
  const codexConfigured = (value: string) => codexReadScalar(codexStoreSpelling('modelBearer', value, undefined));
  const text = (values: readonly CodexLearnedValue[]) => values.map((value) => value.text);
  assert.deepEqual([text(codexConfigured('${GITHUB_TOKEN}')), text(codexConfigured('${env.GITHUB_TOKEN}')),
    text(codexConfigured('${GITHUB_TOKEN:-test-value-0000-exec-fallback-token}'))],
  [[], [], ['test-value-0000-exec-fallback-token', '${GITHUB_TOKEN:-test-value-0000-exec-fallback-token}']]);
});
