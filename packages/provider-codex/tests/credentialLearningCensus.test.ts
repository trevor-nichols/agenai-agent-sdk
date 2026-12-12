import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { credentialSetWrites, learnedValueCasts, learningCalls, referenceParsing, sourceCaptureCalls, spellingCalls, storeValueReturns } from './support/credentialLearning.js';

// Each reader's key, the data behind it, and the spelling input at the handoff. The independent public
// matrix in credentialSourceMatrix.test.ts gives those keys their item 6 meaning.
import { publishedMessages } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const LEARNING = [
  "credentialSites.ts features: sink.variable(board.bearer_token_env_var)",
  "credentialSites.ts features: sink.variable(name)",
  "credentialSites.ts forwarded: learnCodexHeader(name)",
  "credentialSites.ts headerMap: learnCodexHeader(header)",
  "credentialSites.ts learnCodexConfigurationCredentials: learnCodexRedactedEntry({ key, ...(name === undefined ? {} : { name }), value: shown, raw: [] })",
  "credentialSites.ts learnCodexConfigurationCredentials: sink.variable(provider.env_key)",
  "credentialSites.ts learnCodexHeader: codexHeaderSecrets(name)",
  "credentialSites.ts learnCodexHeader: sink.learn(learned)",
  "credentialSites.ts learnCodexHeader: sink.substitutions(variable)",
  "credentialSites.ts learnCodexOAuthClient: sink.learn(admitted)",
  "credentialSites.ts learnCodexOAuthClient: sink.learn(codexReadScalar(codexNativeText('oauthBasic', basic)))",
  "credentialSites.ts learnCodexPluginCredentials.floored.learn: sink.learn(codexFloored(values, CODEX_INFERRED_CREDENTIAL_LENGTH))",
  "credentialSites.ts learnCodexPluginCredentials.floored.variable: sink.variable(name)",
  "credentialSites.ts learnCodexPluginCredentials.literals: learnCodexHeader(name)",
  "credentialSites.ts learnCodexPluginCredentials: into.learn(codexReadScalar(codexStoreSpelling('pluginClientSecret', clientSecret, spelling(oauth, 'client_secret'))))",
  "credentialSites.ts learnCodexRedactedEntry: learnCodexHeader(name)",
  "credentialSites.ts learnCodexRedactedEntry: sink.learn(codexReadScalar(codexPercentComponent('catalogPassword', source, url.password)))",
  "credentialSites.ts learnCodexRedactedEntry: sink.learn(codexReadScalar(codexPercentComponent('catalogQuery', source, part)))",
  "credentialSites.ts learnCodexRedactedEntry: sink.learn(codexReadScalar(source))",
  "credentialSites.ts learnServerEnvironment: sink.variable(server.bearer_token_env_var)",
  "credentialSites.ts proxyVariables: sink.variable(record(header).secret_env_var)",
  "credentialSites.ts proxyVariables: sink.variable(record(record(replacement).secret).env_var)",
  "credentialSites.ts proxyVariables: sink.variable(record(sigv4[key]).env_var)",
  "environmentsToml.ts parseCodexEnvironmentsToml: codexHeaderSecrets(name)",
  "environmentsToml.ts parseCodexEnvironmentsToml: documented.push(codexStoredValue(codexQuotedText('environmentsBearer', entry.auth_bearer_token, authored === undefined ? [] : [authored.raw], authored?.syntax)))",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: codexHeaderSecrets(name)"
];

const CAPTURE = [
  "ambientCredentials.ts authValues: codexJsonValues('authStore', codexAuthSecrets(file), literals)",
  "ambientCredentials.ts readCodexAmbientCredentials.auth: readCodexJsonFile(store.path, signal, literals)",
  "ambientCredentials.ts readCodexAmbientCredentials: codexJsonValues('oauthStore', codexOAuthSecrets(await readStore('.credentials.json', () => readCodexJsonFile(store.path, signal, literals))), literals)",
  "ambientCredentials.ts readCodexAmbientCredentials: codexNativeText('otlpPrivateKey', value)",
  "ambientCredentials.ts readCodexAmbientCredentials: configured.push(...google.configured)",
  "ambientCredentials.ts readCodexAmbientCredentials: configured.push(...parsedEnvironments?.inferred ?? [])",
  "ambientCredentials.ts readCodexAmbientCredentials: documented.push(...parsedEnvironments?.documented ?? [])",
  "ambientCredentials.ts readCodexAmbientCredentials: readCodexJsonFile(store.path, signal, literals)",
  "ambientCredentials.ts readCodexAmbientCredentials: schemes.push(...google.schemes)",
  "ambientCredentials.ts readCodexAmbientCredentials: schemes.push(...parsedEnvironments?.schemes ?? [])",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...authValues(auth, literals))",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...await readStore('AZURE_FEDERATED_TOKEN_FILE', () => readCodexCredentialStore(store, signal)) ?? [])",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...await readStore('OPENAI_IDENTITY_TOKEN_FILE', () => readCodexCredentialStore(store, signal)) ?? [])",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...await readStore('secrets/gateway_oauth.json', () => readCodexCredentialStore(gateway, signal)) ?? [])",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...chain?.values ?? [])",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...codexJsonValues('oauthStore', codexOAuthSecrets(await readStore('.credentials.json', () => readCodexJsonFile(store.path, signal, literals))), literals))",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...codexPemFileKeys(text).map((value) => codexStoredValue(codexNativeText('otlpPrivateKey', value))))",
  "ambientCredentials.ts readCodexAmbientCredentials: values.push(...google.values)",
  "ambientCredentials.ts readCodexAmbientCredentials: { path: codexStorePath(federated, env, cwd), kind: 'text', key: 'azureFederatedToken' }",
  "ambientCredentials.ts readCodexAmbientCredentials: { path: codexStorePath(identityFile, env, cwd), kind: 'text', key: 'openaiIdentityToken' }",
  "ambientCredentials.ts readCodexCredentialStore: codexJsonValues('gatewayStore', codexGatewaySecrets(file), literals)",
  "ambientCredentials.ts readCodexCredentialStore: codexJsonValues('oauthStore', codexOAuthSecrets(file), literals)",
  "ambientCredentials.ts readCodexCredentialStore: codexNativeText(store.key, text)",
  "ambientCredentials.ts readCodexCredentialStore: readCodexJsonFile(store.path, signal, literals)",
  "awsProfiles.ts cachedTokens: ['awsLoginCache', codexStorePath(env.AWS_LOGIN_CACHE_DIRECTORY?.trim() || '~/.aws/login/cache', env, cwd), (file) => [ ...codexStoreString(file, 'accessToken'), ...codexClassifiedSecrets(file, 'aws login cache'), ]]",
  "awsProfiles.ts cachedTokens: ['awsSsoCache', codexStorePath('~/.aws/sso/cache', env, cwd), (file) => codexClassifiedSecrets(file, 'aws sso cache')]",
  "awsProfiles.ts cachedTokens: codexJsonValues(key, fields(record(file)), literals)",
  "awsProfiles.ts cachedTokens: readCodexJsonFile(join(directory, name), signal, literals)",
  "awsProfiles.ts cachedTokens: values.push(...codexJsonValues(key, fields(record(file)), literals))",
  "awsProfiles.ts readCodexAwsCredentials.tokenFile: codexNativeText('awsTokenFile', token)",
  "awsProfiles.ts readCodexAwsCredentials.tokenFile: values.push(codexStoredValue(codexNativeText('awsTokenFile', token)))",
  "awsProfiles.ts readCodexAwsCredentials: codexNativeText('awsProfile', value)",
  "awsProfiles.ts readCodexAwsCredentials: values.push(...caches.values)",
  "awsProfiles.ts readCodexAwsCredentials: values.push(codexStoredValue(codexNativeText('awsProfile', value)))",
  "credentialSites.ts forwarded: sink.environment('forwardedVariable', name)",
  "credentialSites.ts headerMap: sink.environment(key, variable)",
  "credentialSites.ts learnCodexConfigurationCredentials: headerMap('modelEnvironmentHeader', provider.env_http_headers, sink)",
  "credentialSites.ts learnCodexOAuthClient: codexNativeText('oauthBasic', basic)",
  "credentialSites.ts learnCodexOAuthClient: codexQuotedText(key, secret, [])",
  "credentialSites.ts learnCodexPluginCredentials.literals: codexStoreSpelling(key, value, spelling(fields, name))",
  "credentialSites.ts learnCodexPluginCredentials.spelling: codexFieldSpelling(servers.literals, owner, name)",
  "credentialSites.ts learnCodexPluginCredentials: codexStoreSpelling('pluginClientSecret', clientSecret, spelling(oauth, 'client_secret'))",
  "credentialSites.ts learnCodexRedactedEntry: codexPercentComponent('catalogPassword', source, url.password)",
  "credentialSites.ts learnCodexRedactedEntry: codexPercentComponent('catalogQuery', source, part)",
  "credentialSites.ts learnCodexRedactedEntry: codexQuotedText(key, value, entry.raw, entry.syntax)",
  "credentialSites.ts learnServerEnvironment: headerMap('mcpEnvironmentHeader', server.env_http_headers, sink)",
  "credentials.ts createCodexCredentialSet.environment: codexCredentialEnvironment(key, text, dotenvAssignments.get(name)?.source)",
  "credentials.ts createCodexCredentialSet.keys.decrypted: codexNativeText('decryptedKey', form)",
  "credentials.ts createCodexCredentialSet.learnVariables.learned: codexPercentComponent('proxyPassword', source, password)",
  "credentials.ts createCodexCredentialSet.learnVariables: codexNativeText('proxyBasic', basic)",
  "credentials.ts createCodexCredentialSet.learnVariables: codexPercentComponent('otlpList', source, { start, end: start + raw.text.length })",
  "credentials.ts createCodexCredentialSet.learnVariables: namedVariable('libraryVariable', name)",
  "credentials.ts createCodexCredentialSet.learnVariables: namedVariable('nativeVariable', name)",
  "credentials.ts createCodexCredentialSet.sink.variable: namedVariable('designatedVariable', name, floor)",
  "credentials.ts createCodexCredentialSet.substitutions: codexCredentialEnvironment('dotenvConstituent', part.source.text, part.source)",
  "credentials.ts createCodexCredentialSet.substitutions: codexPercentComponent('dotenvPercentConstituent', part.source, source.literal ? { ...part.span, literal: true } : part.span)",
  "credentials.ts createCodexCredentialSet: codexNativeText('application', form)",
  "credentials.ts createCodexCredentialSet: codexNativeText('application', value)",
  "dotenv.ts parseCodexDotenv.source: codexCredentialEnvironment('dotenvConstituent', inherited, undefined)",
  "dotenv.ts parseCodexDotenv: codexDotenvText('dotenvAssignment', '', line, [])",
  "dotenv.ts parseValue: codexDotenvText('dotenvAssignment', output, input, offsets)",
  "environmentsToml.ts parseCodexEnvironmentsToml: codexPercentComponent('environmentsPassword', input, password)",
  "environmentsToml.ts parseCodexEnvironmentsToml: codexQuotedText('environmentsBearer', entry.auth_bearer_token, authored === undefined ? [] : [authored.raw], authored?.syntax)",
  "environmentsToml.ts parseCodexEnvironmentsToml: codexQuotedText('environmentsMap', value, authored === undefined ? [] : [authored.raw], authored?.syntax)",
  "environmentsToml.ts parseCodexEnvironmentsToml: codexQuotedText('environmentsUrl', entry.url, authored === undefined ? [] : [authored.raw], authored?.syntax)",
  "environmentsToml.ts parseCodexEnvironmentsToml: documented.push(codexStoredValue(codexQuotedText('environmentsBearer', entry.auth_bearer_token, authored === undefined ? [] : [authored.raw], authored?.syntax)))",
  "environmentsToml.ts parseCodexEnvironmentsToml: inferred.push(...secrets.values)",
  "environmentsToml.ts parseCodexEnvironmentsToml: inferred.push(codexStoredValue(codexPercentComponent('environmentsPassword', input, password)))",
  "environmentsToml.ts parseCodexEnvironmentsToml: schemes.push(...secrets.schemes)",
  "googleCredentials.ts readCodexGoogleCredentials.certificateKey: readCodexPythonJsonFile(certificatePath(location), signal)",
  "googleCredentials.ts readCodexGoogleCredentials.json: readCodexPythonJsonFile(at(path), signal, literals)",
  "googleCredentials.ts readCodexGoogleCredentials.learnKey: codexNativeText('googlePrivateKey', value)",
  "googleCredentials.ts readCodexGoogleCredentials.learnKey: values.push(...keys.map((value) => codexStoredValue(codexNativeText('googlePrivateKey', value))))",
  "googleCredentials.ts readCodexGoogleCredentials.learnProperties: codexNativeText('gcloudProxy', password)",
  "googleCredentials.ts readCodexGoogleCredentials.learnProperties: values.push(codexStoredValue(codexNativeText('gcloudProxy', password)))",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: codexFieldSpelling(literals, source.headers, name)",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: codexGoogleSubjectText(subject)",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: codexStoreSpelling('googleHeader', value, codexFieldSpelling(literals, source.headers, name))",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: headerText.push(...headers.values)",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: readCodexPythonJsonFile(at(source.path), signal, subjectLiterals)",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: schemes.push(...headers.schemes)",
  "googleCredentials.ts readCodexGoogleCredentials.learnSource: values.push(codexStoredValue(codexPythonFormSpelling(codexGoogleSubjectText(subject))))",
  "googleCredentials.ts readCodexGoogleCredentials.learnSubject: codexJsonValues(key, [...strings, ...converted.sent], literals, () => true)",
  "googleCredentials.ts readCodexGoogleCredentials.learnSubject: codexJsonValues(key, converted.written, literals)",
  "googleCredentials.ts readCodexGoogleCredentials.learnSubject: values.push(...codexJsonValues(key, [...strings, ...converted.sent], literals, () => true), ...codexJsonValues(key, converted.written, literals))",
  "googleCredentials.ts readCodexGoogleCredentials: codexJsonValues('googleAccount', [...codexGoogleSecrets(file), ...accounts.flatMap(({ sent }) => sent)], literals, googleFormField)",
  "googleCredentials.ts readCodexGoogleCredentials: codexJsonValues('googleAccount', accounts.flatMap(({ written, basic }) => [...written, ...basic]), literals)",
  "googleCredentials.ts readCodexGoogleCredentials: codexNativeText('gcloudAccessToken', token)",
  "googleCredentials.ts readCodexGoogleCredentials: readCodexPythonJsonFile(join(env.HOME ?? '', '.secureConnect', 'context_aware_metadata.json'), signal)",
  "googleCredentials.ts readCodexGoogleCredentials: values.push(...codexJsonValues('googleAccount', [...codexGoogleSecrets(file), ...accounts.flatMap(({ sent }) => sent)], literals, googleFormField), ...codexJsonValues('googleAccount', accounts.flatMap(({ written, basic }) => [...written, ...basic]), literals))",
  "googleCredentials.ts readCodexGoogleCredentials: values.push(codexStoredValue(codexNativeText('gcloudAccessToken', token)))",
  "pluginServers.ts readCodexJsonFile: codexParseStoreJson(text, literals)",
  "pluginServers.ts readCodexPythonJsonFile: parsePythonJson(text, literals)",
  "pythonJson.ts parsePythonJson: codexParseStoreJson(translated, literals, (owner, name, value, raw) => { if (/[eE.]/u.test(raw)) { const fields = floats.get(owner) ?? new Set<string>(); fields.add(name); floats.set(owner, fields); } return raw === nan ? NaN : value; })",
  "redactedSites.ts codexLiteralCredentialSites.board: scalar('messageBoardBearer', [...path, ...feature], value)",
  "redactedSites.ts codexLiteralCredentialSites.map: sites.push({ key, path: [...path, name], name, shown })",
  "redactedSites.ts codexLiteralCredentialSites.scalar: sites.push({ key, path, shown })",
  "redactedSites.ts codexLiteralCredentialSites: map('mcpLiteral', [...path, 'http_headers'], server.http_headers)",
  "redactedSites.ts codexLiteralCredentialSites: map('processEnvironment', ['shell_environment_policy', 'set'], record(config.shell_environment_policy).set)",
  "redactedSites.ts codexLiteralCredentialSites: map('processEnvironment', [...path, 'env'], server.env)",
  "redactedSites.ts codexLiteralCredentialSites: scalar('enterpriseClientSecret', ['mcp_enterprise_managed_auth', 'idp', 'client_secret'], record(record(config.mcp_enterprise_managed_auth).idp).client_secret)",
  "redactedSites.ts codexLiteralCredentialSites: scalar('mcpClientSecret', [...path, 'oauth', 'client_secret'], record(server.oauth).client_secret)",
  "redactedSites.ts codexLiteralCredentialSites: scalar('modelBearer', ['model_providers', id, 'experimental_bearer_token'], provider.experimental_bearer_token)",
  "redactedSites.ts codexRedactedSites: sites.push(...codexOAuthUrlSites(gateway, ['model_providers', id, 'gateway_oauth']))",
  "redactedSites.ts codexRedactedSites: sites.push({ key, path: ['model_providers', id, map, name], name, shown })",
  "redactedSites.ts codexRedactedSites: sites.push({ key: 'catalogUrl', path: ['model_providers', id, 'model_catalog_url'], shown: provider.model_catalog_url })",
  "redactedSites.ts codexRedactedSites: sites.push({ key: 'redactedArgument', path: ['model_providers', id, ...at, 'args', String(index)], shown })",
  "redactedSites.ts codexRedactedSites: sites.push({ key: 'redactedMap', path: ['otel', kind, variant, 'headers', name], name, masked: true, shown })",
  "storeFields.ts codexIdentityClaimValues: codexJsonValues('identityClaims', codexClassifiedSecrets(claims, 'AgentIdentityJwtClaims'), literals)",
  "storeFields.ts codexIdentityClaimValues: codexParseStoreJson(payload, literals)",
  "storeFields.ts codexJsonValues: codexFieldSpelling(literals, value.owner, value.name)",
  "storeFields.ts codexJsonValues: codexStoreSpelling(key, value.text, codexFieldSpelling(literals, value.owner, value.name))",
  "storeFields.ts codexParseStoreJson: codexRecordStoreLiteral(literals, this, name, raw)",
  "storeFields.ts codexStoreSpelling: codexQuotedText(key, text, forms ?? [text])"
];

const RETURNS = [
  "ambientCredentials.ts authValues: [ ...codexJsonValues('authStore', codexAuthSecrets(file), literals), ...codexIdentityClaimValues(file), ]",
  "ambientCredentials.ts readCodexAmbientCredentials: { values, configured, documented, schemes, untraced: [...untraced], stores, environment, ...(remotePlugins ? { remotePlugins } : {}) }",
  "ambientCredentials.ts readCodexCredentialStore.whole: read.values",
  "ambientCredentials.ts readCodexCredentialStore: [...values, ...documented]",
  "ambientCredentials.ts readCodexCredentialStore: authValues(file, literals)",
  "ambientCredentials.ts readCodexCredentialStore: codexJsonValues('gatewayStore', codexGatewaySecrets(file), literals)",
  "ambientCredentials.ts readCodexCredentialStore: codexJsonValues('oauthStore', codexOAuthSecrets(file), literals)",
  "ambientCredentials.ts readCodexCredentialStore: text === undefined ? [] : [codexStoredValue(codexNativeText(store.key, text))]",
  "ambientCredentials.ts readCodexCredentialStore: whole(await readCodexAwsCredentials(store.env, store.cwd, signal))",
  "ambientCredentials.ts readCodexCredentialStore: whole({ values: [...read.values, ...read.configured], unread: read.unread })",
  "ambientCredentials.ts readCodexStoreCredentials: { values: [], configured: parsed.inferred, documented: parsed.documented, schemes: parsed.schemes }",
  "ambientCredentials.ts readCodexStoreCredentials: { values: await readCodexCredentialStore(store, signal), configured: [], documented: [], schemes: [] }",
  "ambientCredentials.ts readCodexStoreCredentials: { values: read.values, configured: read.configured, documented: [], schemes: read.schemes }",
  "awsProfiles.ts cachedTokens: { values, unread }",
  "awsProfiles.ts readCodexAwsCredentials: { values, dynamic, unread: unread || caches.unread }",
  "environmentsToml.ts parseCodexEnvironmentsToml: { documented, inferred, schemes, unread: false }",
  "environmentsToml.ts parseCodexEnvironmentsToml: { documented, inferred, schemes, unread: true }",
  "environmentsToml.ts parseCodexEnvironmentsToml: { documented, inferred, schemes, unread: true }",
  "googleCredentials.ts readCodexGoogleCredentials: { values, configured: headerText, schemes, unread, secureConnect }"
];

const DERIVATION = [
  "credentialSpellings.ts codexSpellingForms.position: codexEscapedForm",
  "credentialSpellings.ts codexSpellingForms: codexEscapedForm",
  "credentialStderr.ts credentialBytes: measuredSpans.set",
  "credentialValues.ts codexValueSpellings: codexSpellingForms",
  "credentials.ts createCodexCredentialSet.add: codexValueSpellings",
  "credentials.ts createCodexCredentialSet.add: measuredSpans.set",
  "storeFields.ts codexParseStoreJson: codexEscapedForm"
];

test('credential readers submit the declared source, exact spelling evidence, and paired store results', () => {
  assert.deepEqual(sourceCaptureCalls(), CAPTURE);
  assert.deepEqual(storeValueReturns(), RETURNS);
  assert.deepEqual(learningCalls().sort(), LEARNING);
  assert.deepEqual(learnedValueCasts(), []);
});

test('credential registration and spelling derivation have one owner each', () => {
  assert.deepEqual(spellingCalls(), DERIVATION);
  assert.deepEqual(credentialSetWrites(), {
  "writers": [
    "createCodexCredentialSet.add"
  ],
  "takes": [
    "CodexLearnedValue"
  ],
  "producers": [
    "createCodexCredentialSet.keys.decrypted: codexReadScalar",
    "createCodexCredentialSet.learnStored: codexReadStored",
    "createCodexCredentialSet.learnVariables.learned: codexReadScalar",
    "createCodexCredentialSet.learnVariables: codexReadScalar",
    "createCodexCredentialSet.namedVariable: codexReadScalar",
    "createCodexCredentialSet.substitutions: codexReadStored",
    "createCodexCredentialSet: codexReadScalar"
  ]
});
  assert.deepEqual(referenceParsing(), ['pluginServers.ts: /\\$\\{PLUGIN_(?:ROOT|DATA)\\}/u']);
});

test('the census rejects an AWS cache that drops the exact spelling, its source key, or the paired result', (t) => {
  const source = mkdtempSync(join(tmpdir(), 'codex-learning-cache-census-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL('../src/node/', import.meta.url)), source, { recursive: true });
  const file = join(source, 'awsProfiles.ts');
  const text = readFileSync(file, 'utf8');

  const problems = [
    ['readCodexJsonFile(join(directory, name), signal, literals)', 'readCodexJsonFile(join(directory, name), signal)', sourceCaptureCalls, CAPTURE],
    ["['awsSsoCache', codexStorePath", "['awsLoginCache', codexStorePath", sourceCaptureCalls, CAPTURE],
    ['return { values, unread };', 'return { values: values.map((value) => value.text), unread };', storeValueReturns, RETURNS],
  ] as const;
  for (const [original, changed, census, expected] of problems) {
    assert.ok(text.includes(original), original);
    writeFileSync(file, text.replace(original, changed));
    const additions = census(source).filter((call) => !expected.includes(call));
    assert.equal(additions.length, 1, changed);
    assert.ok(additions[0]?.startsWith('awsProfiles.ts cachedTokens:'), additions.join('\n'));
  }
});

test('credential spelling census retains every selected occurrence and keeps an equal public field visible', async (t) => {
  const decoded = 'test-value-0000-pair';
  const access = String.raw`test\u002dvalue-0000-pair`;
  const refresh = String.raw`test-value-0000\u002dpair`;
  const publicField = String.raw`test\u002dvalue\u002d0000\u002dpair`;
  const home = await layers(t, { '.codex/auth.json': `{"tokens":{"access_token":"${access}","account_id":"${publicField}","refresh_token":"${refresh}"}}` });
  assert.deepEqual(await publishedMessages({}, { HOME: home, CODEX_HOME: join(home, '.codex') },
    [`Decoded ${decoded}.`, `First ${access}.`, `Second ${refresh}.`, `Example ${publicField}.`]),
  [`Decoded [REDACTED].`, `First [REDACTED].`, `Second [REDACTED].`, `Example ${publicField}.`]);
});
