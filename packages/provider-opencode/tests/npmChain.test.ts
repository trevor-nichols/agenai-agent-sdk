// ------------------------------------------------------------------------------------------------
//                npmChain.test.ts - npm's files, parsed and followed as OpenCode 2.2.5's bundled @npmcli/config does (item 6, rounds 22 and 23 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeNpmPackageFolders } from '../src/node/ambient/npmChain.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const shown = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`Bearer ${value}.`) === `Bearer ${value}.`;
/** The whole value replaced, never a part of it. */
const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`Bearer ${value}.`) === 'Bearer [REDACTED].';
const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });
const UNREAD = { status: 'incomplete', reasons: ['ambient_credentials_untraced'] };

/**
 * The user `.npmrc`: the registries OpenCode installs from, a token with `ini`'s trailing comment, one escaped, a short
 * documented one, a 6-digit `otp`, a `globalconfig` it names (followed), and a `userconfig` it names (never followed:
 * the user file is already loaded).
 */
const USER = [
  'registry=http://127.0.0.1:47599/npm/',
  '@esc:registry=https://escaped.example/',
  '@short:registry=https://short.example/',
  '@corp:registry=https://corp.example/',
  '//127.0.0.1:47599/npm/:_authToken=literal-npmrc-token-0000 ; work account',
  '//escaped.example/:_authToken=escaped\\;token-0000 # rotated monthly',
  '//short.example/:_authToken=abc123',
  'otp=123456',
  'globalconfig=${HOME}/corp/npmrc',
  'userconfig=${HOME}/ignored.npmrc',
].join('\n');
const files = {
  'home/.npmrc': USER,
  'home/corp/npmrc': '//corp.example/:_authToken=literal-global-token-0000\n',
  'home/ignored.npmrc': '//ignored.example/:_authToken=literal-ignored-token-0000\n',
  // A scoped package's folder nests under its scope; its project file names a user file relative to OpenCode's working directory.
  'home/.cache/opencode/npm/@corp/tool@latest/.npmrc': '@tool:registry=https://registry.corp/\n//registry.corp/:_authToken=literal-scoped-token-0000\n'
    + 'userconfig=relative.npmrc\n',
  'proj/relative.npmrc': '@rel:registry=https://relative.example/\n//relative.example/:_authToken=literal-relative-token-0000\n',
};

test('npm\'s values are cut, unescaped and expanded as the bundled ini and @npmcli/config read them, and its credential settings are '
  + 'secrets at the 8-character floor: a short token, a 6-digit otp and the comments stay ordinary', async () => {
  const scene = openCodeConfigurationScene({ files, report, env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['literal-npmrc-token-0000', 'escaped;token-0000']) assert.equal(hidden(guard, value), true, value);
    assert.equal(guard.redact('abc123, work account, rotated monthly, otp 123456'), 'abc123, work account, rotated monthly, otp 123456');
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});

test('npm\'s chain is followed as npm follows it: globalconfig from the user file, userconfig from a scoped package\'s project file '
  + 'against OpenCode\'s working directory, and never userconfig from the user file', async () => {
  const scene = openCodeConfigurationScene({ files, report, env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['literal-global-token-0000', 'literal-scoped-token-0000', 'literal-relative-token-0000']) assert.equal(hidden(guard, value), true, value);
    assert.equal(shown(guard, 'literal-ignored-token-0000'), true);
  } finally {
    scene.dispose();
  }
});

test('npm_config_userconfig resolves `~/` against the home npm reads, and the file it replaces is never read', async () => {
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', npm_config_userconfig: '~/work.npmrc' }, files: {
    'home/work.npmrc': 'registry=https://registry.example/\n//registry.example/:_authToken=literal-tilde-token-0000\n',
    'home/.npmrc': '//registry.example/:_authToken=literal-unread-token-0000\n',
  } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(hidden(guard, 'literal-tilde-token-0000'), true);
    assert.equal(shown(guard, 'literal-unread-token-0000'), true);
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});

test('in global mode npm reads no project .npmrc, so a package folder\'s own file never sends its token', async () => {
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', npm_config_location: 'global' }, files: {
    'home/.cache/opencode/npm/tool@latest/.npmrc': '//registry.tool/:_authToken=literal-project-token-0000\n',
    'home/.npmrc': 'registry=https://registry.example/\n@tool:registry=https://registry.tool/\n//registry.example/:_authToken=literal-global-mode-token-0000\n',
  } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(hidden(guard, 'literal-global-mode-token-0000'), true);
    assert.equal(shown(guard, 'literal-project-token-0000'), true);
  } finally {
    scene.dispose();
  }
});

const KEY = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-npm-client-key-body-0000\n-----END PRIVATE KEY-----\n';
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nliteral-client-cert-0000\n-----END CERTIFICATE-----\n';
/** `openssl pkcs12 -nodes` output: each block after its "Bag Attributes", the key first. */
const BAGGED = `Bag Attributes\n    localKeyID: 01 00 00 00\nKey Attributes: <No Attributes>\n${KEY}Bag Attributes\n    localKeyID: 01 00 00 00\n`
  + `subject=CN = client\nissuer=CN = corp\n${CERTIFICATE}`;

test('Codex check 1: a keyfile holding more than the key (PKCS#12 output, its key after "Bag Attributes" and a certificate beside '
  + 'it) gives the key block the TLS stack extracts, never the whole file: its certificate and bag attributes print as they are (the '
  + 'PEM ruling)', async () => {
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}' }, files: {
    'home/.npmrc': '//registry.example/:certfile=${HOME}/client.crt\n//registry.example/:keyfile=${HOME}/client.pem\n',
    'home/client.crt': CERTIFICATE, 'home/client.pem': BAGGED } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact(`echo: ${KEY.trim()}`), 'echo: [REDACTED]');
    assert.equal(guard.redact(BAGGED), BAGGED.replace(KEY.trim(), '[REDACTED]'));
    assert.equal(guard.redact(CERTIFICATE), CERTIFICATE);
  } finally {
    scene.dispose();
  }
});

test('Codex check 2: a package folder, or a scope\'s folder, that is a symbolic link is listed and read, as npm reads it through the link', async () => {
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}' }, files: {
    'home/.cache/opencode/npm/.keep': '', 'linked/tool@latest/.npmrc': '//registry.tool/:_authToken=literal-linked-folder-0000\n',
    'linked/corp/tool@latest/.npmrc': '//registry.corp/:_authToken=literal-linked-scope-0000\n' } });
  try {
    const npm = join(scene.home, '.cache', 'opencode', 'npm');
    symlinkSync(join(scene.root, 'linked', 'tool@latest'), join(npm, 'tool@latest'));
    symlinkSync(join(scene.root, 'linked', 'corp'), join(npm, '@corp'));
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['literal-linked-folder-0000', 'literal-linked-scope-0000']) assert.equal(hidden(guard, value), true, value);
  } finally {
    scene.dispose();
  }
});

test('Codex check 3: a proxy password with a bare % keeps its raw form, as the URL holds it, in npm\'s settings and the environment; '
  + 'a valid escape gives both forms', async () => {
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}',
    HTTPS_PROXY: 'http://deploy:p%zz-test-value-0000-env@proxy.example:3128' }, files: {
    'home/.npmrc': 'https-proxy=http://deploy:p%zz-test-value-0000-npm@proxy.example:3128\nproxy=http://deploy:p%41ss-test-value-0000@proxy.example:3128\n' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['p%zz-test-value-0000-env', 'p%zz-test-value-0000-npm', 'p%41ss-test-value-0000', 'pAss-test-value-0000']) {
      assert.equal(hidden(guard, value), true, value);
    }
  } finally {
    scene.dispose();
  }
});

test('a registry entry\'s keyfile, with its certfile, is read as npm-registry-fetch reads it, whatever registry OpenCode installs from: '
  + 'the TLS client key is a secret, a key it cannot read in time is untraced, and one without its certificate stays unread', async () => {
  const entry = '//registry.example/:certfile=${HOME}/client.crt\n//registry.example/:keyfile=${HOME}/client.key\n';
  const tls = { 'home/client.crt': '-----BEGIN CERTIFICATE-----\nliteral-client-cert-0000\n-----END CERTIFICATE-----\n', 'home/client.key': KEY };
  const cases = [
    ['registry=https://registry.example/\n' + entry, tls, true, { status: 'complete' }],
    [entry, tls, true, { status: 'complete' }],
    [entry.replace('client.key', 'keys'), { ...tls, 'home/keys/.keep': '' }, false, UNREAD],
    [entry, { 'home/client.key': KEY }, false, { status: 'complete' }],
  ] as const;
  for (const [npmrc, extra, protectedKey, protection] of cases) {
    const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}' }, files: { 'home/.npmrc': npmrc, ...extra } });
    try {
      const guard = await openCodeGuardAfter(scene, 'spawn');
      assert.equal(guard.redact(`echo: ${KEY.trim()}`) === 'echo: [REDACTED]', protectedKey, npmrc);
      assert.equal(guard.redact('literal-client-cert-0000'), 'literal-client-cert-0000');
      assert.deepEqual(guard.protection(), protection, npmrc);
    } finally {
      scene.dispose();
    }
  }
});

test('review 17\'s tarball host: every credentialed entry is a secret, on a host no registry names and unscoped alike, and protection is '
  + 'complete with no host to know', async () => {
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}' }, files: { 'home/.npmrc':
    '@corp:registry=https://npm.corp.example/\n//cdn.corp.example/:_authToken=test-value-0000-cdn-token-0000\n'
    + '//tls.corp.example/:certfile=${HOME}/client.crt\n//tls.corp.example/:keyfile=${HOME}/client.key\n_authToken=literal-unscoped-token-0000\n'
    + '//unused.example/:_authToken=literal-unselected-token-0000\n',
  'home/client.crt': '-----BEGIN CERTIFICATE-----\nliteral-client-cert-0000\n-----END CERTIFICATE-----\n', 'home/client.key': KEY } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['test-value-0000-cdn-token-0000', 'literal-unscoped-token-0000', 'literal-unselected-token-0000']) assert.equal(hidden(guard, value), true, value);
    assert.equal(guard.redact(`echo: ${KEY.trim()}`), 'echo: [REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});

test('every layer a load reads is learned, a key a higher layer overrides included, an unscoped key from the environment as npm '
  + 'lowercases it, a proxy setting\'s password, and a package folder\'s own global layer (its `etc/npmrc`, the trace saw)', async () => {
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', npm_config__authToken: 'literal-env-unscoped-0000' }, files: {
    'home/.npmrc': '//registry.example/:_authToken=literal-user-layer-0000\nhttps-proxy=http://deploy:test-value-0000-npm-proxy-pw@proxy.example:3128\n',
    'home/.cache/opencode/npm/tool@latest/.npmrc': '//registry.example/:_authToken=literal-project-layer-0000\n',
    'home/.cache/opencode/npm/tool@latest/etc/npmrc': '//registry.example/:_authToken=literal-folder-global-0000\n' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['literal-user-layer-0000', 'literal-project-layer-0000', 'literal-folder-global-0000', 'literal-env-unscoped-0000',
      'test-value-0000-npm-proxy-pw']) {
      assert.equal(hidden(guard, value), true, value);
    }
    assert.equal(guard.redact('proxy.example:3128 deploy'), 'proxy.example:3128 deploy');
  } finally {
    scene.dispose();
  }
});

test('review 18\'s split pairs: a username and its password in different layers make the Basic token npm sends, and a certfile with a '
  + 'keyfile from the environment reads the key', async () => {
  const password = Buffer.from('test-value-0000-split-pw').toString('base64');
  const split = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', 'npm_config_//registry.example/:keyfile': 'client.key' }, files: {
    'home/.npmrc': '//registry.npmjs.org/:username=bob\nglobalconfig=${HOME}/../g/npmrc\n//registry.example/:certfile=${HOME}/client.crt\n',
    'g/npmrc': `//registry.npmjs.org/:_password=${password}\n`,
    'home/client.crt': '-----BEGIN CERTIFICATE-----\nliteral-client-cert-0000\n-----END CERTIFICATE-----\n', 'proj/client.key': KEY } });
  try {
    const guard = await openCodeGuardAfter(split, 'spawn');
    assert.equal(hidden(guard, Buffer.from('bob:test-value-0000-split-pw').toString('base64')), true);
    assert.equal(guard.redact(`echo: ${KEY.trim()}`), 'echo: [REDACTED]');
  } finally {
    split.dispose();
  }
});

test('the cache\'s package folders are listed within the read\'s deadline: past it, none is listed and the read did not finish', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-npm-cache-'));
  mkdirSync(join(cache, 'npm', 'tool@latest'), { recursive: true });
  try {
    const gaps = { untraced: 0, unread: 0 };
    assert.deepEqual(await openCodeNpmPackageFolders(cache, { env: {}, cwd: cache }, gaps), [join(cache, 'npm', 'tool@latest')]);
    assert.deepEqual(await openCodeNpmPackageFolders(cache, { env: {}, cwd: cache, signal: AbortSignal.abort() }, gaps), []);
    assert.deepEqual(gaps, { untraced: 0, unread: 1 });
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});
