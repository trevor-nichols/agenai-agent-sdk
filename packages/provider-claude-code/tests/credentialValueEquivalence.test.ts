import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { json, loopback, publish } from './support/credentialMatrixHarness.js';

const token = 'test-value-0000';
const long = token + 'x';
const forms = {
  literal: (value: string) => value,
  default: (value: string) => '${MATRIX_UNSET:-' + value + '}',
  nested: (value: string) => '${OUTER_UNSET:-${INNER_UNSET:-' + value + '}}',
  variable: () => '${MATRIX_BUILD_VERSION}',
};
const cases = [
  { label: 'named genuine scheme', map: 'env', key: 'RELEASE_TOKEN', scheme: 'SiGnAtUrE', token, whole: true, independent: true },
  { label: 'category genuine scheme', map: 'env', key: 'RELEASE_VERSION', scheme: 'Signature', token, whole: false, independent: false },
  { label: 'category registered scheme', map: 'env', key: 'RELEASE_VERSION', scheme: 'Token', token: long, whole: false, independent: true },
  { label: 'category below single-token floor', map: 'env', key: 'RELEASE_VERSION', scheme: 'Api-Token', token, whole: false, independent: false },
  { label: 'named registered scheme', map: 'env', key: 'RELEASE_TOKEN', scheme: 'ApiKey', token: long, whole: true, independent: true },
  { label: 'named below single-token floor', map: 'env', key: 'RELEASE_TOKEN', scheme: 'ApiKey', token, whole: true, independent: false },
  { label: 'location genuine scheme', map: 'headers', key: 'X-Key-File', scheme: 'Signature', token, whole: false, independent: false },
  { label: 'location registered scheme', map: 'headers', key: 'X-Key-File', scheme: 'Bearer', token: long, whole: false, independent: true },
  { label: 'HTTP authorization grammar', map: 'headers', key: 'Authorization', scheme: 'ApiKey', token: 'inventory', whole: true, independent: true },
  { label: 'HTTP proxy authorization grammar', map: 'headers', key: 'Proxy-Authorization', scheme: 'Bot', token: 'inventory', whole: true, independent: true },
] as const;

describe('literal, default, nested default and substitution equivalence', { concurrency: 4 }, () => {
  for (const row of cases) for (const [kind, author] of Object.entries(forms)) {
    test(`${row.label} / ${kind}`, async (t) => {
      const value = `${row.scheme} ${row.token}`;
      const written = row.token.replace('t', '\\u0074').replace('i', '\\u0069');
      const mcp = { ...row.map === 'env' ? { type: 'stdio', command: '/usr/bin/true' } : { type: 'http', url: loopback },
        [row.map]: { [row.key]: author(value) } };
      const probes = [`Echo ${value} in prose.`, `Echo ${row.token} in prose.`, `Echo ${written} in prose.`, `Show ${row.scheme}.`];
      const maskedToken = row.independent ? '[REDACTED]' : row.token;
      const maskedValue = row.whole ? '[REDACTED]' : `${row.scheme} ${maskedToken}`;
      assert.deepEqual(await publish(t, probes, () => ({
        ...(kind === 'variable' ? { env: { MATRIX_BUILD_VERSION: value } } : {}),
        projectFiles: { '.mcp.json': json({ mcpServers: { matrix: mcp } }, row.token, written) },
      })), [
        `Echo ${maskedValue} in prose.`, `Echo ${maskedToken} in prose.`,
        `Echo ${kind !== 'variable' && row.independent ? '[REDACTED]' : written} in prose.`, probes[3],
      ]);
    });
  }
});
