// ------------------------------------------------------------------------------------------------
//                credentialGlobalDocument.test.ts - The one global config Claude Code selects, as both releases select it
// ------------------------------------------------------------------------------------------------
// Claude reads its global config from one file: the legacy `.config.json` in its configuration directory when that file is
// regular and nonempty (or writable) and the modern file is absent, unusable, or present beside it while the legacy name is listed;
// otherwise `.claude.json` under CLAUDE_CONFIG_DIR, else under its home, which is the account's when the environment has no HOME;
// a relative directory names a path in Claude's own working directory (tests/support/releases/global-config-selection.json cites
// both releases' bytes). A literal managed-login `primaryApiKey` in the selected file is masked on the release after the full
// read, beside an ordinary control; a file Claude does not select is never opened.

import assert from 'node:assert/strict';
import { chmod, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { recordedRead, type ReadContext } from './support/recordedRead.js';

const KEY = 'test-value-0170-primary-api-key';
const OTHER = 'test-value-0171-unselected-key';

/** A read over `context` through both replies and every pass, then released with `line` held from the start. */
async function released(t: TestContext, context: ReadContext, line: string) {
  const read = recordedRead(t, context);
  read.start();
  read.stderr(line);
  await read.status([]);
  await read.settings({ effective: {} });
  await read.files();
  return { read, shown: (await read.release()).shown };
}

const root = async (t: TestContext) => realpath(await temporaryDirectory(t));

test('a launch environment with no HOME: the global config is the account home\'s, and its literal primaryApiKey is masked', { timeout: 60_000 }, async (t) => {
  const [account, work] = [await root(t), await root(t)];
  await writeFiles(account, { '.claude.json': { primaryApiKey: KEY } });
  const { shown } = await released(t, { env: { PATH: '/usr/bin:/bin' }, accountHome: account, cwd: work }, `startup: ${KEY} westward end\n`);
  assert.equal(shown, `startup: ${PLACEHOLDER} westward end\n`);
});

test('a relative CLAUDE_CONFIG_DIR, the provider and the session in different folders: the session\'s folder resolves it, the provider\'s is never read', {
  timeout: 60_000 }, async (t) => {
  const base = await root(t);
  const [provider, session] = [join(base, 'provider'), join(base, 'session')];
  await writeFiles(base, { 'session/config/.claude.json': { primaryApiKey: KEY }, 'provider/config/.claude.json': { primaryApiKey: OTHER } });
  const original = process.cwd();
  process.chdir(provider);
  try {
    const { read, shown } = await released(t, { env: { HOME: base, CLAUDE_CONFIG_DIR: 'config' }, cwd: session }, `startup: ${KEY} ${OTHER} end\n`);
    assert.equal(shown, `startup: ${PLACEHOLDER} ${OTHER} end\n`);
    assert.equal(await read.afterAll(`later: ${KEY} end\n`), `later: ${PLACEHOLDER} end\n`);
    assert.equal(read.opened(join(provider, 'config', '.claude.json')), false, 'the provider\'s own folder is never read');
  } finally {
    process.chdir(original);
  }
});

test('a session opened at a symlinked folder with CLAUDE_CONFIG_DIR=../config: Claude starts in the link\'s target, reads the target\'s sibling, never the alias\'s', {
  timeout: 60_000 }, async (t) => {
  const base = await root(t);
  await writeFiles(base, { 'srv/project/README.md': 'The link\'s target.\n', 'srv/config/.claude.json': { primaryApiKey: KEY },
    'work/config/.claude.json': { primaryApiKey: 'northwest' } });
  await symlink(join(base, 'srv', 'project'), join(base, 'work', 'current'));
  const { read, shown } = await released(t, { env: { HOME: base, CLAUDE_CONFIG_DIR: '../config' }, cwd: join(base, 'work', 'current') },
    `startup: ${KEY} northwest end\n`);
  assert.equal(shown, `startup: ${PLACEHOLDER} northwest end\n`);
  assert.equal(read.opened(join(base, 'work', 'config', '.claude.json')), false, 'the alias\'s sibling is never read');
});

test('only the legacy .config.json in the configuration directory: Claude selects it, and its literal primaryApiKey is masked', { timeout: 60_000 }, async (t) => {
  const base = await root(t);
  await writeFiles(base, { 'config/.config.json': { primaryApiKey: KEY } });
  const { shown } = await released(t, { env: { HOME: base, CLAUDE_CONFIG_DIR: join(base, 'config') }, cwd: base }, `startup: ${KEY} westward end\n`);
  assert.equal(shown, `startup: ${PLACEHOLDER} westward end\n`);
});

test('a nonempty legacy .config.json beside a nonempty .claude.json: Claude keeps the legacy one, and the modern file is never read', { timeout: 60_000 }, async (t) => {
  const base = await root(t);
  await writeFiles(base, { 'config/.config.json': { primaryApiKey: KEY }, 'config/.claude.json': { primaryApiKey: OTHER } });
  const { read, shown } = await released(t, { env: { HOME: base, CLAUDE_CONFIG_DIR: join(base, 'config') }, cwd: base }, `startup: ${KEY} ${OTHER} end\n`);
  assert.equal(shown, `startup: ${PLACEHOLDER} ${OTHER} end\n`);
  assert.equal(read.opened(join(base, 'config', '.claude.json')), false, 'the modern file Claude leaves unused is never read');
});

test('an empty, read-only legacy .config.json beside .claude.json: Claude selects the modern file, and the legacy one is never opened', { timeout: 60_000 }, async (t) => {
  const base = await root(t);
  await writeFiles(base, { 'config/.claude.json': { primaryApiKey: KEY } });
  const legacy = join(base, 'config', '.config.json');
  await writeFile(legacy, '');
  await chmod(legacy, 0o444);
  const { read, shown } = await released(t, { env: { HOME: base, CLAUDE_CONFIG_DIR: join(base, 'config') }, cwd: base }, `startup: ${KEY} westward end\n`);
  assert.equal(shown, `startup: ${PLACEHOLDER} westward end\n`);
  assert.equal(read.opened(legacy), false);
});
