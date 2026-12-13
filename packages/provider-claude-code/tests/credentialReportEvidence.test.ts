// ------------------------------------------------------------------------------------------------
//                credentialReportEvidence.test.ts - Every report a live process gave stays evidence for its later reads
// ------------------------------------------------------------------------------------------------
// One process's reports are kept, each with its own replies, as its file results are: a later report read of the same process
// (a pre-prompt read, a reload) starts with no reply of its own, yet what the earlier one reported still pairs. Process A's first
// status reply names an HTTP server's OAuth client ID; its own file reads are held, so A never reads the secure store. A's next read
// begins, and before its status reply process B, sharing the instance's store map, reads the store. A's next stderr chunk pairs the
// earlier client ID with the secret: the Basic is masked and the ordinary suffix stays.

import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { until } from './support/realPeer.js';
import { recordedRead } from './support/recordedRead.js';
import { sdkSpellings } from './support/tokenRequestStores.js';
import { ClaudeCodeSecureStores } from '../src/node/processInputs.js';

const ID = 'evidence client+1';
const SECRET = 'test-value-0195+/ =%&é-evidence';
const DEFINITION = { type: 'http', url: 'https://evidence.example.invalid/mcp', oauth: { clientId: ID } };

test('a later report read of the same process, before its status reply: the earlier report\'s client ID pairs with the store a sibling read, masking the Basic', {
  timeout: 60_000 }, async (t) => {
  const { basic } = await sdkSpellings(ID, SECRET);
  const base = await realpath(await temporaryDirectory(t));
  const shared = join(base, 'shared');
  await writeFiles(base, { 'shared/.credentials.json': { mcpOAuthClientConfig: { 'svc|0123456789abcdef': { clientSecret: SECRET } } },
    'project-a/README.md': 'Project A.\n', 'project-b/.claude/settings.json': { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: shared } } });
  const stores = new ClaudeCodeSecureStores();
  const env = { HOME: base, CLAUDE_CONFIG_DIR: join(base, '.claude') };
  const a = recordedRead(t, { env, cwd: join(base, 'project-a'), stores });
  a.start();
  a.stderr('startup: westward end\n');
  await a.status([{ name: 'svc', status: 'failed', transport: 'http', scope: 'local', source: 'local', config: DEFINITION }]);
  await a.settings({ effective: {} });
  await a.release();
  // A's next read begins; its status reply has not come.
  a.nextRead();
  await new Promise((resolve) => setImmediate(resolve));
  const b = recordedRead(t, { env, cwd: join(base, 'project-b'), stores });
  await b.beforeStart().release();
  assert.equal(stores.size, 1, 'B has read the shared store');
  a.stderr(`later: ${basic!} | ${ID} end\n`);
  await until(() => a.output().includes('later:'));
  assert.equal(a.output().split('\n').find((line) => line.startsWith('later:')), `later: ${PLACEHOLDER} | ${ID} end`);
});
