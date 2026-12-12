import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const token = 'test-value-0000';
const environmentFile = '.codex/environments.toml';
const remote = `[[environments]]
id = "fixture"
url = "wss://127.0.0.1:9"
auth_bearer_token = "${token}"
`;

const cases = [
  ['misplaced BOM', 'connect_timeout_sec = 1\ufeff', 'connect_timeout_sec = 1'],
  ['NUL in a comment', 'connect_timeout_sec = 1 # text\x00', 'connect_timeout_sec = 1 # text'],
  ['DEL in a comment', 'connect_timeout_sec = 1 # text\x7f', 'connect_timeout_sec = 1 # text'],
  ['bare CR in a comment', 'connect_timeout_sec = 1 # text\rmore', 'connect_timeout_sec = 1 # text\r\n# more'],
  ['escaped surrogate', String.raw`skills = { required = ["\uD800"] }`, 'skills = { required = [] }'],
  ['invalid local date', 'skills = { required = [], fixture = 2023-02-29 }', 'skills = { required = [] }'],
  ['invalid offset date-time', 'skills = { required = [], fixture = 1900-02-29T12:00:00Z }', 'skills = { required = [] }'],
  ['integer overflow', 'connect_timeout_sec = 9223372036854775808', 'connect_timeout_sec = 9223372036854775807'],
] as const;

test('the public Codex driver learns an environments bearer only from a valid TOML document', async (t) => {
  const home = await layers(t, { [environmentFile]: '' });
  const path = join(home, environmentFile);
  const env = { HOME: home, CODEX_HOME: join(home, '.codex') };
  const prose = `The fixture reports ${token} in this message.`;
  for (const [label, invalid, valid] of cases) {
    await t.test(label, async () => {
      await writeFile(path, remote + invalid);
      assert.deepEqual(await publishedMessageBatch({}, env, [prose]), [prose]);
      await writeFile(path, remote + valid);
      assert.deepEqual(await publishedMessageBatch({}, env, [prose]), ['The fixture reports [REDACTED] in this message.']);
    });
  }
});
