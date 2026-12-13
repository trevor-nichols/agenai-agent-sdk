// ------------------------------------------------------------------------------------------------
//                ambientCredentials.test.ts - Claude Code's AWS credential stores, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// Each case writes AWS's shared files (and the caches and token files a profile names) into a throwaway
// home, selects (or does not select) a route that signs with AWS, and runs a turn whose text echoes their
// values (tests/support/ambientTurns.ts): every secret the stores hold is replaced at the 8-character
// floor, whichever profile Claude's AWS SDK would select (D59), and an ordinary value (a region, a key
// id) stays; on a route that signs with AWS, a profile whose credential comes from a program, a sign-in
// or STS, or a file the provider cannot read, is reported untraced (readiness, one diagnostic, the first
// turn's warning). Fake values only.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, awsKeys, BEDROCK, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';

test('Bedrock: the default profile\'s secret and session token are replaced; its region and key id stay', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [id, secret, token] = ['AKIAFAKEDEFAULT00001', 'fake/default+secret/0000000000000000000001', 'FAKEdefaultSessionToken0000000001'];
  await writeFiles(home, { '.aws/config': '[default]\nregion = eu-fake-1\n', '.aws/credentials': `[default]\n${awsKeys(id, secret, token)}` });
  const run = await ambientTurn(t, `key ${id} secret ${secret} token ${token} region eu-fake-1`, home, BEDROCK);
  assert.ok(!run.text.includes(secret) && !run.text.includes(token), 'the secret and the session token are never published');
  assert.ok(run.text.includes(`key ${id} secret ${PLACEHOLDER} token ${PLACEHOLDER} region eu-fake-1`), run.text.slice(run.text.indexOf('key '), run.text.indexOf('key ') + 160));
  assert.equal(run.untraced, 0, 'a static profile is traced');
  assert.notEqual(run.protection, 'incomplete');
});

// LocalStack documents `test` for both keys: the floor keeps the word ordinary text, whichever profile is learned (D59).
test('every profile in both shared files teaches its secrets on every route, at the floor: LocalStack\'s test keys stay ordinary', {
  timeout: 120_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [secret, other] = ['fake-default-profile-secret-0001', 'fake-config-other-secret-0000001'];
  await writeFiles(home, { '.aws/credentials': `[default]\n${awsKeys('AKIAFAKEDEFAULT00002', secret)}[localstack]\n${awsKeys('test', 'test', 'test')}`,
    '.aws/config': `[profile other]\n${awsKeys('AKIAFAKEOTHER0000002', other)}` });
  const text = `run the test suite with ${secret} and ${other}`;
  const masked = `run the test suite with ${PLACEHOLDER} and ${PLACEHOLDER}`;
  for (const env of [BEDROCK, { AWS_REGION: 'us-east-1' }, { ...BEDROCK, AWS_PROFILE: 'localstack' }]) {
    const run = await ambientTurn(t, text, home, env);
    assert.ok(run.text.includes(masked), `${JSON.stringify(env)}: ${run.text.slice(run.text.indexOf('run the'), run.text.indexOf('run the') + 120)}`);
  }
});

// The `~/` form of these variables is run against the bundled loader itself (tests/ambientIni.test.ts): the home guard bars it from a spawn.
test('the files the variables name and the home defaults are both read, every profile in each', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [secret, home_, configSecret] = ['fake-named-profile-secret-000002', 'fake-home-default-secret-000002', 'fake-config-only-secret-0000002'];
  await writeFiles(home, {
    'custom/config': '[profile named]\naws_access_key_id = AKIAFAKECONFIG000002\nregion = eu-fake-2\n[profile other]\n' + awsKeys('AKIAFAKEOTHER0000003', configSecret),
    'custom/credentials': `[named]\n${awsKeys('AKIAFAKENAMED0000002', secret)}`,
    '.aws/credentials': `[named]\n${awsKeys('AKIAFAKESTALE0000002', home_)}`,
  });
  const run = await ambientTurn(t, `named ${secret} home ${home_} other ${configSecret} region eu-fake-2`, home,
    { ...BEDROCK, AWS_PROFILE: 'named', AWS_CONFIG_FILE: join(home, 'custom', 'config'), AWS_SHARED_CREDENTIALS_FILE: join(home, 'custom', 'credentials') });
  assert.ok(run.text.includes(`named ${PLACEHOLDER} home ${PLACEHOLDER} other ${PLACEHOLDER} region eu-fake-2`), 'every secret is replaced; the region stays');
});

test('Bedrock: a credential process, an SSO profile, a configured awsCredentialExport, an unreadable file and instance metadata are untraced', { timeout: 120_000 }, async (t) => {
  const cases: Record<string, (home: string) => Promise<Record<string, string>>> = {
    credential_process: async (home) => {
      await writeFiles(home, { '.aws/config': '[profile proc]\ncredential_process = /usr/bin/false --fake\n' });
      return { AWS_PROFILE: 'proc' };
    },
    sso: async (home) => {
      await writeFiles(home, { '.aws/config': '[profile sso]\nsso_session = corp\nsso_account_id = 000000000000\nsso_role_name = Fake\n'
        + '[sso-session corp]\nsso_start_url = https://fake.example.invalid/start\nsso_region = us-east-1\n' });
      return { AWS_PROFILE: 'sso' };
    },
    awsCredentialExport: async (home) => {
      await writeFiles(home, { '.aws/credentials': `[default]\n${awsKeys('AKIAFAKEEXPORT000001', 'fake-export-default-secret-01')}`,
        '.claude/settings.json': { awsCredentialExport: '/usr/bin/false --fake-export' } });
      return {};
    },
    unreadable: async (home) => {
      await writeFiles(home, { '.aws/credentials': `[default]\n${awsKeys('AKIAFAKELOCKED000001', 'fake-locked-secret-0000000001')}` });
      await chmod(join(home, '.aws', 'credentials'), 0o000);
      return {};
    },
    instance_metadata: async () => ({ AWS_EC2_METADATA_DISABLED: 'false' }),
  };
  for (const [site, arrange] of Object.entries(cases)) {
    if (site === 'unreadable' && process.getuid?.() === 0) continue;
    const home = await temporaryDirectory(t);
    // With the instance metadata service off, a chain that resolves nothing reports nothing, so each case reports only its own site.
    const run = await ambientTurn(t, 'nothing secret', home, { ...BEDROCK, AWS_EC2_METADATA_DISABLED: 'true', ...await arrange(home) });
    assert.equal(run.untraced, 1, `${site}: one diagnostic`);
    assert.ok(run.warned, `${site}: the first turn warns`);
    assert.equal(run.protection, 'incomplete', `${site}: readiness`);
  }
});

test('a file the provider cannot read is untraced, and every other file, profile, token file and cache entry is still learned', { timeout: 60_000 }, async (t) => {
  if (process.getuid?.() === 0) return t.skip('Root reads a file whatever its mode.');
  const home = await temporaryDirectory(t);
  const secrets = ['fake-contained-default-secret-01', 'fake-contained-other-secret-0001', 'eyJFAKEcontainedWebToken.000001.sig', 'FAKEcontainedSsoAccess0000000001'];
  await writeFiles(home, {
    '.aws/config': '[profile locked]\naws_secret_access_key = fake-locked-config-secret-0001\n',
    '.aws/credentials': `[default]\n${awsKeys('AKIAFAKECONTAINED001', secrets[0]!)}[web]\nweb_identity_token_file = ${join(home, 'tokens')}\n`
      + `[other]\n${awsKeys('AKIAFAKECONTAINED002', secrets[1]!)}`,
    // A token file and a cache entry that are directories.
    'tokens/inside': '', '.aws/sso/cache/broken.json/inside': '',
    'web-token': `${secrets[2]}\n`, '.aws/sso/cache/good.json': { accessToken: secrets[3] },
  });
  await chmod(join(home, '.aws', 'config'), 0o000);
  const run = await ambientTurn(t, `held ${secrets.join(' ')}`, home, { AWS_REGION: 'us-east-1', AWS_WEB_IDENTITY_TOKEN_FILE: join(home, 'web-token') });
  assert.ok(run.text.includes(`held ${secrets.map(() => PLACEHOLDER).join(' ')}`), run.text.slice(run.text.indexOf('held '), run.text.indexOf('held ') + 200));
  assert.equal(run.untraced, 1, 'what cannot be read is untraced, in one diagnostic');
  assert.equal(run.protection, 'incomplete');
});

test('a store reached through a symbolic link, as the AWS SDK follows it, is learned: a linked credentials file and a linked SSO cache', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [secret, access] = ['fake-linked-profile-secret-0001', 'FAKElinkedSsoAccess000000000001'];
  await writeFiles(home, { 'vault/credentials': `[default]\n${awsKeys('AKIAFAKELINKED000001', secret)}`, 'vault/cache/entry.json': { accessToken: access } });
  await mkdir(join(home, '.aws', 'sso'), { recursive: true });
  await symlink(join(home, 'vault', 'credentials'), join(home, '.aws', 'credentials'));
  await symlink(join(home, 'vault', 'cache'), join(home, '.aws', 'sso', 'cache'));
  const run = await ambientTurn(t, `linked ${secret} ${access}`, home, { AWS_REGION: 'us-east-1' });
  assert.ok(run.text.includes(`linked ${PLACEHOLDER} ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('linked'), run.text.indexOf('linked') + 120));
});

const sha = (algorithm: 'sha1' | 'sha256', text: string) => createHash(algorithm).update(text, 'utf8').digest('hex');

test('Bedrock: a role\'s source keys, a web identity token, an SSO cache and a console login\'s cache are replaced, and each is untraced', { timeout: 120_000 }, async (t) => {
  const cases: Record<string, (home: string) => Promise<Readonly<{ env: Record<string, string>; secrets: readonly string[]; plain: string }>>> = {
    role: async (home) => {
      const secret = 'fake-role-source-secret-000000001';
      await writeFiles(home, { '.aws/config': '[profile role]\nrole_arn = arn:aws:iam::000000000000:role/Fake\nsource_profile = base\nregion = eu-fake-3\n',
        '.aws/credentials': `[base]\n${awsKeys('AKIAFAKEROLEBASE0001', secret)}` });
      return { env: { AWS_PROFILE: 'role' }, secrets: [secret], plain: 'arn:aws:iam::000000000000:role/Fake' };
    },
    web_identity: async (home) => {
      const token = 'eyJFAKEwebIdentityToken.0000000000000001.sig';
      await writeFiles(home, { 'tokens/web': `${token}\n`, '.aws/config': `[profile web]\nrole_arn = arn:aws:iam::000000000000:role/Web\nweb_identity_token_file = ${join(home, 'tokens', 'web')}\n` });
      return { env: { AWS_PROFILE: 'web' }, secrets: [token], plain: 'arn:aws:iam::000000000000:role/Web' };
    },
    sso_cache: async (home) => {
      const [access, refresh] = ['FAKEssoAccessToken00000000000000001', 'FAKEssoRefreshToken0000000000000001'];
      await writeFiles(home, { '.aws/config': '[profile sso]\nsso_session = corp\nsso_account_id = 000000000000\nsso_role_name = Fake\n'
        + '[sso-session corp]\nsso_start_url = https://fake.example.invalid/start\nsso_region = us-east-1\n',
      [`.aws/sso/cache/${sha('sha1', 'corp')}.json`]: { accessToken: access, refreshToken: refresh, clientId: 'fake-sso-client-0001', expiresAt: '2099-01-01T00:00:00Z' } });
      return { env: { AWS_PROFILE: 'sso' }, secrets: [access, refresh], plain: 'fake-sso-client-0001' };
    },
    login: async (home) => {
      const [secret, refresh] = ['fake-login-cached-secret-00000001', 'FAKEloginRefreshToken000000000001'];
      await writeFiles(home, { '.aws/config': '[profile console]\nlogin_session = arn:aws:iam::000000000000:user/fake\n',
        [`.aws/login/cache/${sha('sha256', 'arn:aws:iam::000000000000:user/fake')}.json`]: { refreshToken: refresh, clientId: 'fake-login-client-01',
          accessToken: { accessKeyId: 'ASIAFAKELOGIN0000001', secretAccessKey: secret, sessionToken: 'FAKEloginSession0000000001', accountId: '000000000000' } } });
      return { env: { AWS_PROFILE: 'console' }, secrets: [secret, refresh], plain: 'ASIAFAKELOGIN0000001' };
    },
  };
  for (const [site, arrange] of Object.entries(cases)) {
    const home = await temporaryDirectory(t);
    const { env, secrets, plain } = await arrange(home);
    const run = await ambientTurn(t, `${secrets.join(' and ')} beside ${plain}`, home, { ...BEDROCK, AWS_EC2_METADATA_DISABLED: 'true', ...env });
    assert.ok(run.text.includes(`${secrets.map(() => PLACEHOLDER).join(' and ')} beside ${plain}`), `${site}: what the file holds is replaced, the rest stays`);
    assert.equal(run.untraced, 1, `${site}: one diagnostic`);
    assert.equal(run.protection, 'incomplete', `${site}: readiness`);
  }
});

test('Bedrock managed by its host: its named file and the home default are both learned, and no metadata service is untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [named, homeDefault] = ['fake-host-named-file-secret-01', 'fake-host-home-default-secret1'];
  await writeFiles(home, { '.aws/credentials': `[default]\n${awsKeys('AKIAFAKEHOMEDEFLT001', homeDefault)}`, 'host/credentials': `[default]\n${awsKeys('AKIAFAKEHOSTFILE0001', named)}` });
  const host = { ...BEDROCK, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' };
  const run = await ambientTurn(t, `host ${named} home ${homeDefault}`, home, { ...host, AWS_SHARED_CREDENTIALS_FILE: join(home, 'host', 'credentials') });
  assert.ok(run.text.includes(`host ${PLACEHOLDER} home ${PLACEHOLDER}`));
  assert.equal(run.untraced, 0);
  const bare = await ambientTurn(t, 'nothing secret', await temporaryDirectory(t), host);
  assert.equal(bare.untraced, 0, 'with nothing stored, the host chain asks no metadata service');
});

test('a store\'s entries are learned when Claude Code\'s route does not use it, and nothing there is untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [secret, google] = ['fake-unselected-aws-secret-000001', 'FAKE-unselected-google-secret-01'];
  await writeFiles(home, {
    '.aws/credentials': `[default]\n${awsKeys('AKIAFAKEUNUSED000001', secret)}[proc]\ncredential_process = /usr/bin/false\n`,
    '.config/gcloud/application_default_credentials.json': { type: 'authorized_user', client_id: 'test-client-id', client_secret: google, refresh_token: 'FAKE-unselected-refresh-0001' },
    '.claude/settings.json': { awsCredentialExport: '/usr/bin/false', gcpAuthRefresh: '/usr/bin/false' },
  });
  const unused: Record<string, string>[] = [{ AWS_PROFILE: 'proc' }, { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1' },
    { CLAUDE_CODE_USE_BEDROCK: '1', AWS_BEARER_TOKEN_BEDROCK: 'FAKE-bedrock-bearer-000001' }, { CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_SKIP_VERTEX_AUTH: 'yes' }];
  for (const env of unused) {
    const run = await ambientTurn(t, `aws ${secret} google ${google}`, home, env);
    assert.ok(run.text.includes(`aws ${PLACEHOLDER} google ${PLACEHOLDER}`), `${JSON.stringify(env)}: both are replaced`);
    assert.equal(run.untraced, 0, `${JSON.stringify(env)}: nothing untraced`);
    assert.notEqual(run.protection, 'incomplete', JSON.stringify(env));
  }
});

test('the route Claude Code\'s settings select is the route: a profile its chain cannot trace is untraced there', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.aws/config': '[default]\ncredential_process = /usr/bin/false\n' });
  const run = await ambientTurn(t, 'nothing secret', home, { AWS_REGION: 'us-east-1' }, { CLAUDE_CODE_USE_BEDROCK: '1' });
  assert.equal(run.untraced, 1, 'Claude applies its settings `env`, Bedrock among it');
  assert.equal(run.protection, 'incomplete');
});
