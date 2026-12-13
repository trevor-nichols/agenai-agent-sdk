import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { credentialCaseTest } from './credentialCaseLog.js';
import { cases, expectations, isPublicSourceRepresentative, sourceRowName, type CredentialSourceCase } from './credentialSourceCases.js';
import { credentialPlant, type Source } from './credentialSourceFixtures.js';
import { publish, publishFromGuard } from './credentialSourcePublication.js';
import { claimOracle } from './d56Oracle.js';

type Family = 'configuration' | 'environment' | 'stores' | 'npm' | 'aws' | 'google';
const test = credentialCaseTest('G-O2', { concurrency: false });

const environment = new Set<Source>(['application', 'providerEnvironment', 'documentedVariable', 'designatedVariable',
  'libraryVariable', 'settingsVariable', 'handoffVariable', 'libraryCredentialFile', 'hostCredential', 'hostEnvironment',
  'handoffToken', 'ptyHandoffEnvironment', 'otlpHeader', 'anthropicHeader', 'inheritedProxy', 'proxyBasic', 'serviceProxy', 'settingsProxy', 'handoffProxy']);
const stores = new Set<Source>(['serverPassword', 'savedAccountReport', 'savedAccountMetadata', 'mcpOAuthBasic', 'mcpOAuthForm',
  'openCodeAuth', 'openCodeAuthMetadata', 'servicePassword', 'serviceBasic', 'serviceEnvironment', 'serviceUnknownField',
  'claudeCredential', 'claudeGatewayRefresh', 'claudeDeviceKey', 'claudePrimaryApiKey', 'claudeMcpHeader', 'claudeMcpEnvironment',
  'claudeSettingsEnvironment', 'servicePtyTicket', 'tunnelCredential', 'ptyDaemonToken', 'machineIdentity', 'clusterToken']);

function family(source: Source): Family {
  if (source.startsWith('aws')) return 'aws';
  if (source.startsWith('google')) return 'google';
  if (source.startsWith('npm')) return 'npm';
  if (environment.has(source)) return 'environment';
  if (stores.has(source)) return 'stores';
  return 'configuration';
}

async function verify(row: CredentialSourceCase, replay: typeof publish) {
  const { source, plant, shape, texts } = row;
  const { claims } = expectations(source, shape, plant);
  const expected = texts.map((text) => claimOracle([text], claims));
  assert.deepEqual(await replay(source, plant, texts), expected, sourceRowName(row));
}

function publicRows(rows: readonly CredentialSourceCase[]) {
  for (const row of rows) test(sourceRowName(row), () => verify(row, publish));
}

export function registerDefaultSourceFamily(name: Family) {
  const familyRows = cases.filter((row) => family(row.source) === name);
  const rows = familyRows.filter(({ source }) => source !== 'clusterToken');
  describe(`public and guard credential source matrix / ${name}`, { concurrency: 4 }, () => {
    publicRows(rows.filter(isPublicSourceRepresentative));
    test(`readers and streams cover the remaining ${name} grid`, async () => {
      for (const row of rows.filter((entry) => !isPublicSourceRepresentative(entry))) await verify(row, publishFromGuard);
    });
  });
  if (name === 'stores') describe('fixed host path credential matrix', { concurrency: false }, () => {
    const fixed = familyRows.filter(({ source }) => source === 'clusterToken');
    publicRows(fixed.filter(isPublicSourceRepresentative));
    test('reader and stream cover the remaining fixed host path grid', async () => {
      for (const row of fixed.filter((entry) => !isPublicSourceRepresentative(entry))) await verify(row, publishFromGuard);
    });
  });
  if (name === 'environment') test('a fresh native part starting inside an opaque key keeps the text that follows it', async () => {
    const secret = 'test-value-0000-fresh-native-part';
    const actual = await publish('application', credentialPlant(secret, 'Authorization', false, 'decoded'),
      [secret.slice(4) + ' next line', 'ordinary next line']);
    assert.deepEqual(actual, ['[REDACTED] next line', 'ordinary next line']);
  });
}

export function registerExhaustiveSourceMatrix() {
  describe('table-generated public credential source matrix', { concurrency: 4 }, () => publicRows(cases.filter(({ source }) => source !== 'clusterToken')));
  describe('fixed host path credential matrix', { concurrency: false }, () => publicRows(cases.filter(({ source }) => source === 'clusterToken')));
}
