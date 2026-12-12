import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { credentialCaseTest } from './support/credentialCaseLog.js';
import { credentialPlant, type Source } from './support/credentialSourceFixtures.js';
import { publish } from './support/credentialSourcePublication.js';

const test = credentialCaseTest('G-O2');

const fileEchoSources = [
  'googleTokenFile', 'googleField', 'googleJsonToken', 'googleHeader', 'googlePrivateKeyFile',
  'credentialSubstitution', 'inferredSubstitution', 'libraryCredentialFile', 'awsTokenFile', 'npmKeyFile', 'npmSubstitution',
  'savedAccountReport', 'savedAccountMetadata', 'openCodeAuth', 'openCodeAuthMetadata', 'awsCache', 'hostCredential',
  'hostEnvironment', 'handoffToken', 'ptyHandoffEnvironment', 'servicePassword', 'serviceEnvironment', 'serviceUnknownField',
  'servicePtyTicket', 'claudeCredential', 'claudePrimaryApiKey', 'claudeMcpHeader', 'claudeMcpEnvironment',
  'claudeSettingsEnvironment', 'tunnelCredential', 'ptyDaemonToken', 'clusterToken',
] as const satisfies readonly Source[];

describe('public file and store credential line endings', { concurrency: false }, () => {
  for (const source of fileEchoSources) {
    for (const [name, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']] as const) {
      test(`${source} / ${name} file echo`, async () => {
        const token = 'test-value-0000-' + source;
        const fileText = token + ending;
        const diverged = `Show ${token.slice(0, -3)}! today.`;
        const plant = credentialPlant(fileText, 'X-Api-Key', false, 'decoded');
        assert.deepEqual(await publish(source, plant, [
          `Show ${token} today.`,
          `Show ${fileText}today.`,
          `Show <${fileText}> today.`,
          diverged,
          `Show ${JSON.stringify(fileText).slice(1, -1)}today.`,
        ]), ['Show [REDACTED] today.', 'Show [REDACTED]today.', 'Show <[REDACTED]> today.', diverged, 'Show [REDACTED]today.']);
      });
    }
  }

  test('repeated final terminators have a one-terminator reading and a fully trimmed reading', async () => {
    const token = 'test-value-0000-final-line';
    const plant = credentialPlant(token + '\r\n\r\n', 'X-Api-Key', false, 'decoded');
    assert.deepEqual(await publish('googleTokenFile', plant, [
      `Show ${token}\r\n\r\ntoday.`,
      `Show ${token}\r\ntoday.`,
      `Show ${token} today.`,
    ]), ['Show [REDACTED]today.', 'Show [REDACTED]today.', 'Show [REDACTED] today.']);
  });

  test('the subject token without its newline keeps the exact value’s D56 cutoff', async () => {
    const token = 'test-value-0000-abcx';
    const trimmedHalf = 'test-value';
    const exactHalf = 'test-value-';
    const plant = credentialPlant(token + '\n', 'X-Api-Key', false, 'decoded');
    assert.deepEqual(await publish('googleTokenFile', plant, [
      `Show ${exactHalf}`, `Show ${trimmedHalf}`, `Show ${exactHalf}! today.`,
    ]), ['Show [REDACTED]', `Show ${trimmedHalf}`, `Show ${exactHalf}! today.`]);
  });

  test('a JSON store projects its authored escapes through the line-ending removal', async () => {
    const token = 'test-value-0000-written';
    const plant = credentialPlant(token + '\r\n', 'X-Api-Key', false, 'json');
    assert.deepEqual(await publish('googleField', plant, [
      `Show ${plant.json} today.`, `Show ${plant.json.slice(0, -4)} today.`,
    ]), ['Show [REDACTED] today.', 'Show [REDACTED] today.']);
  });

  test('file endings do not admit a public scheme name or a trimmed value below the inference floor', async () => {
    const scheme = 'Negotiate\r\n';
    const short = '        on\n';
    for (const [source, text] of [['googleTokenFile', scheme], ['inferredSubstitution', short]] as const) {
      const plant = credentialPlant(text, 'X-Api-Key', false, 'decoded');
      const prose = `Show ${text}today.`;
      assert.deepEqual(await publish(source, plant, [prose]), [prose]);
    }
  });

  for (const source of ['googlePrivateKeyFile', 'npmKeyFile', 'libraryCredentialFile', 'credentialSubstitution', 'inferredSubstitution'] as const) {
    for (const [name, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']] as const) {
      test(`${source} / ${name} standalone PEM key echo`, async () => {
        const key = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-fake-pem\n-----END PRIVATE KEY-----';
        const fileText = key + ending;
        const certificate = '-----BEGIN CERTIFICATE-----\ntest-value-0000-public-certificate\n-----END CERTIFICATE-----' + ending;
        const diverged = `Show ${key.slice(0, -4)}! today.`;
        const plant = credentialPlant(fileText, 'X-Api-Key', false, 'decoded');
        assert.deepEqual(await publish(source, plant, [
          `Show <${key}> today.`,
          `Show <${fileText}> today.`,
          diverged,
          certificate,
        ]), ['Show <[REDACTED]> today.', 'Show <[REDACTED]> today.', diverged, certificate]);
      });
    }
  }
});
