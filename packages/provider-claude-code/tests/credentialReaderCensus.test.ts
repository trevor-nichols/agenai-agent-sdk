// ------------------------------------------------------------------------------------------------
//                credentialReaderCensus.test.ts - Every credential reader names its source, field and spelling (checklist 6)
// ------------------------------------------------------------------------------------------------
// The census of tests/support/readerCensus.ts over the provider's source, against the independent native input contract
// (tests/support/credentialSourceContract.ts), and the edits each check must catch.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeCodeSecureStores } from '../src/node/configurationReads.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { CLAUDE_CODE_SUBSTITUTION_ORIGINS } from '../src/node/credentialSources.js';
import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { expectedCredentialDerivations, expectedCredentialReaders, expectedSubstitutionOrigins } from './support/credentialSourceContract.js';
import { censusReaders, readerProgram } from './support/readerCensus.js';

test('census: production credential readers supply the expected source key, selected field and origin', () => {
  const { root, program } = readerProgram();
  const { actualReaders, derivations, failures } = censusReaders(program, root);
  assert.deepEqual(CLAUDE_CODE_SUBSTITUTION_ORIGINS, expectedSubstitutionOrigins);
  assert.deepEqual(failures, []);
  assert.deepEqual(actualReaders, expectedCredentialReaders);
  assert.deepEqual(derivations, expectedCredentialDerivations);
});

test('census: the report-only path cannot claim a file source or omit its own JSON derivation', () => {
  const { root, program } = readerProgram({
    'configuredCredentials.ts': (source) => source
      .replace("readEnvironment('settings.report.env', settings)", "readEnvironment('settings.env', settings)")
      .replace('const forms = claudeCodeJsonCredentialForms(values);', 'const forms = values;'),
  });
  const { actualReaders, derivations, failures } = censusReaders(program, root);
  assert.deepEqual(failures, []);
  assert.notDeepEqual(actualReaders['configuredCredentials.ts'], expectedCredentialReaders['configuredCredentials.ts']);
  assert.deepEqual(derivations['configuredCredentials.ts'], ['claudeCodeJsonCredentialForms(values)']);
  assert.notDeepEqual(derivations['configuredCredentials.ts'], expectedCredentialDerivations['configuredCredentials.ts']);
});

test('the report-only reader learns the reported value and its JSON spelling independently of the launch environment', async () => {
  const reported = 'test-reported-"quoted"-0000';
  const launch = 'test-launch-0000';
  const context = { env: { API_TOKEN: launch }, stores: new ClaudeCodeSecureStores(true) };
  const published: string[] = [];
  const learned = await claudeCodeReportedCredentials({ settingsEnv: { API_TOKEN: reported } }, context,
    values => published.push(...values.map(claudeCodeLearnedText)));
  assert.deepEqual(published, learned.map(claudeCodeLearnedText));
  assert.ok(published.includes(reported));
  assert.ok(published.includes(JSON.stringify(reported).slice(1, -1)));
  assert.ok(!published.includes(launch));
  assert.deepEqual(await claudeCodeReportedCredentials({}, context), []);
});

test('census: swapping the raw report and configured connection keys changes the reader contract', () => {
  const { root, program } = readerProgram({
    'serverSecrets.ts': (source) => source.replace(/(claudeCodeCredentialEntry\()'(mcp\.(?:connection|report)\.header)'/gu,
      (_match, head: string, key: string) => `${head}'${key === 'mcp.connection.header' ? 'mcp.report.header' : 'mcp.connection.header'}'`),
  });
  const { actualReaders, failures } = censusReaders(program, root);
  assert.deepEqual(failures, ['serverSecrets.ts calls claudeCodeCredentialEntry without field provenance']);
  assert.notDeepEqual(actualReaders, expectedCredentialReaders);
  assert.deepEqual(actualReaders['serverSecrets.ts']?.filter((entry) => entry.startsWith('claudeCodeCredentialEntry:')).slice(0, 2), [
    "claudeCodeCredentialEntry: 'mcp.report.header'", "claudeCodeCredentialEntry: 'mcp.connection.header'",
  ]);
});

test('census: a reader cannot drop written forms, call a classifier or register another spelling', () => {
  const { root, program } = readerProgram({
    'ambientGoogle.ts': (source) => source
      .replace("{ written: credentialFieldSpelling(settings, 'url') }", '{}')
      .replace('{ written: credentialFieldSpelling(headerFields, name) }', '{ written: undefined }')
      .replace('(value) => [Buffer.from(', "(value) => ['test-value-0000', Buffer.from(")
      + "\nimport { claudeCodeStoredValueSecrets as classify } from './credentialVariables.js'; classify('test-value-0000');",
    'ambientMtls.ts': (source) => source
      + "\nimport { claudeCodeLearnedForms as register } from './credentialVariables.js'; register([], () => ['test-value-0000']);",
  });
  const { derivations, failures } = censusReaders(program, root);
  assert.deepEqual(failures.sort(), [
    'ambientGoogle.ts calls claudeCodeCredentialEntry without field provenance',
    'ambientGoogle.ts calls claudeCodeUrlSecrets without field provenance',
    'ambientGoogle.ts calls internal classifier claudeCodeStoredValueSecrets',
  ]);
  assert.notDeepEqual(derivations['ambientGoogle.ts'], expectedCredentialDerivations['ambientGoogle.ts']);
  assert.deepEqual(derivations['ambientMtls.ts'], ["register([], () => ['test-value-0000'])"]);
  assert.equal(expectedCredentialDerivations['ambientMtls.ts'], undefined);
});

test('census: a valid source key cannot hide selection of a public sibling or loss of a key field spelling', () => {
  const { program, root } = readerProgram({
    'ambientAws.ts': (source) => source.replace("ambientJsonSecrets('aws.sso.accessToken', token, 'accessToken')",
      "ambientJsonSecrets('aws.sso.accessToken', token, 'region')"),
    'ambientGoogle.ts': (source) => source.replace(", credentialFieldSpelling(json, 'private_key')", ''),
    'ambientGoogleShapes.ts': (source) => source.replace("credentialFieldSpelling(input, 'key')", "credentialFieldSpelling(input, 'passphrase')"),
  });
  const { actualReaders, failures } = censusReaders(program, root);
  assert.deepEqual(actualReaders, expectedCredentialReaders);
  assert.deepEqual(failures.sort(), [
    "ambientAws.ts selects the wrong JSON field for 'aws.sso.accessToken'",
    "ambientGoogle.ts does not bind the selected key field and its spelling for 'google.privateKey'",
    "ambientGoogleShapes.ts does not bind the selected key field and its spelling for 'google.privateKey'",
  ]);
});

test('census: written aliases must belong to the same selected URL and header fields', () => {
  const { program, root } = readerProgram({
    'ambientGoogle.ts': (source) => source
      .replace("credentialFieldSpelling(settings, 'url')", "credentialFieldSpelling(settings, 'format')")
      .replace('credentialFieldSpelling(headerFields, name)', "credentialFieldSpelling(headerFields, 'Authorization')"),
  });
  const { failures } = censusReaders(program, root);
  assert.deepEqual(failures.sort(), [
    "ambientGoogle.ts calls claudeCodeCredentialEntry with another field's spelling",
    "ambientGoogle.ts calls claudeCodeUrlSecrets with another field's spelling",
  ]);
});
