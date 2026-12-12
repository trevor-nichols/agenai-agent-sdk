// ------------------------------------------------------------------------------------------------
//                signInVariables.test.ts - Every variable OpenCode signs in with, from its binary and docs, is replaced (D32, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeBinaryVersion } from './support/binarySweep.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { streamedItems } from './support/publishedView.js';
import { credentialProviderVariables, installedOpenCode, SIGN_IN_EVIDENCE } from './support/signInVariables.js';

/**
 * What each variable OpenCode's credential providers declare or its providers page names holds. `credential`: replaced
 * when the environment OpenCode receives holds it, on every route. `library`: the bundled SDK's own, which OpenCode does
 * not document, replaced at the 8-character floor when a launched server's environment holds it (D59). `catalog`: listed
 * by OpenCode's own integration catalog, which each server is asked for. `configuration`: named by a provider's `env`
 * list in the configuration (the page's examples). Anything else says why it holds no credential.
 */
const DISPOSITIONS: Readonly<Record<string, string>> = {
  AWS_ACCESS_KEY_ID: 'credential', AWS_SECRET_ACCESS_KEY: 'credential', AWS_SESSION_TOKEN: 'library', AWS_CONTAINER_AUTHORIZATION_TOKEN: 'library',
  AWS_BEARER_TOKEN_BEDROCK: 'catalog', OPENROUTER_API_KEY: 'catalog', OLLAMA_API_KEY: 'catalog',
  ACME_API_KEY: 'configuration', COMPANY_GATEWAY_KEY: 'configuration',
  AWS_ACCOUNT_ID: 'an account number', AWS_CREDENTIAL_EXPIRATION: 'a time', AWS_CREDENTIAL_SCOPE: 'a credential scope name',
  AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: 'a path OpenCode reads the token from', AWS_CONTAINER_CREDENTIALS_FULL_URI: 'a URI',
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: 'a URI path', AWS_EC2_METADATA_DISABLED: 'a flag', AWS_WEB_IDENTITY_TOKEN_FILE: 'a path',
  AWS_ROLE_ARN: 'a role name', AWS_ROLE_SESSION_NAME: 'a session name', AWS_PROFILE: 'a profile name', AWS_REGION: 'a region',
  AWS_DEFAULT_REGION: 'a region', AZURE_RESOURCE_NAME: 'a resource name', AZURE_COGNITIVE_SERVICES_RESOURCE_NAME: 'a resource name',
  GOOGLE_APPLICATION_CREDENTIALS: 'a path OpenCode reads a service account from', GOOGLE_CLOUD_PROJECT: 'a project', GCLOUD_PROJECT: 'a project',
  GCP_PROJECT: 'a project', GOOGLE_VERTEX_PROJECT: 'a project', GOOGLE_CLOUD_LOCATION: 'a location', GOOGLE_VERTEX_LOCATION: 'a location',
  VERTEX_LOCATION: 'a location', TENANT_ID: 'a placeholder in an `az login` example', NAME_OR_ID: 'a placeholder in an `az account` example',
};

const recorded = () => [...Object.values(SIGN_IN_EVIDENCE.providers.names).flat(), ...SIGN_IN_EVIDENCE.documentation.names];
const undisposed = (names: readonly string[]) => [...new Set(names)].filter((name) => DISPOSITIONS[name] === undefined).sort();

test('every variable the recorded OpenCode\'s credential providers declare, or its providers page names, has a disposition', () => {
  assert.deepEqual(undisposed(recorded()), []);
  const catalog = new Set(SIGN_IN_EVIDENCE.integrationCatalog.names);
  assert.deepEqual(Object.keys(DISPOSITIONS).filter((name) => DISPOSITIONS[name] === 'catalog' && !catalog.has(name)), [],
    'a catalog disposition names a variable OpenCode\'s integration catalog lists');
  assert.deepEqual(Object.keys(DISPOSITIONS).filter((name) => !recorded().includes(name)), [], 'every disposition is for a recorded variable');
});

const binary = installedOpenCode();
test('the installed OpenCode declares no credential-provider variable without a disposition, and the recorded release declares what was recorded',
  { skip: binary === undefined && 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY (a copy outside the real home)', timeout: 60_000 }, () => {
    const extracted = credentialProviderVariables(readFileSync(binary!));
    assert.ok(Object.keys(extracted).some((label) => label.endsWith('fromEnv')), 'the extraction finds the bundled providers');
    assert.deepEqual(undisposed(Object.values(extracted).flat()), []);
    const version = openCodeBinaryVersion(readFileSync(binary!).toString('latin1'));
    if (version === SIGN_IN_EVIDENCE.opencode) assert.deepEqual(extracted, SIGN_IN_EVIDENCE.providers.names);
  });

test('each variable that holds a credential, inherited on OpenCode\'s own sign-in, is replaced when OpenCode echoes it', { timeout: 30_000 }, async () => {
  const names = Object.keys(DISPOSITIONS).filter((name) => DISPOSITIONS[name] === 'credential' || DISPOSITIONS[name] === 'library');
  const value = (name: string) => `test-value-0000-${name.toLowerCase()}-fake`;
  const echoed = names.map((name) => `${name}=${value(name)}`).join(' ');
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_signin0001', ordinal: 0 };
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-signin-')));
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: echoed } } },
    { event: { type: 'session.text.ended', data: { ...message, text: echoed } } },
  ])] }, { driverConfiguration: { credentials: 'harness-login',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...Object.fromEntries(names.map((name) => [name, value(name)])) } } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), [names.map((name) => `${name}=[REDACTED]`).join(' ')]);
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
