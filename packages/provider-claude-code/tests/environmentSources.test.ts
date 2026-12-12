// ------------------------------------------------------------------------------------------------
//                environmentSources.test.ts - Variables that name a URL or a settings folder Claude Code reads (census sweep)
// ------------------------------------------------------------------------------------------------
// The sweep (tests/support/releases/<version>/ambient-sweep.json) classifies a URL whose userinfo or query
// Claude or a bundled library sends as an endpoint, whose password and credential query the literal URL
// rule protects, and reads managed settings where CLAUDE_CODE_MANAGED_SETTINGS_PATH points Claude, beside
// the settings Claude reports it merged. Fake values only.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';

test('a proxy or base URL Claude reads has its password and credential query replaced; its host stays', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const run = await ambientTurn(t, 'proxy agent:proxy-pass-fake-0000 base fake-base-key-0000 at proxy.example.invalid', home, {
    HTTPS_PROXY: 'http://agent:proxy-pass-fake-0000@proxy.example.invalid:3128',
    ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/v1?api_key=fake-base-key-0000&region=eu' });
  assert.ok(run.text.includes(`proxy agent:${PLACEHOLDER} base ${PLACEHOLDER} at proxy.example.invalid`), run.text.slice(run.text.indexOf('proxy agent'), run.text.indexOf('proxy agent') + 120));
});

test('a URL variable Claude never reads is not judged: a local database\'s, Redis\'s and a scanner\'s URLs leave ordinary text alone', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const text = 'Connected to postgres as user postgres; the postgres database is ready. Set password and token changeme.';
  const run = await ambientTurn(t, text, home, { DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    REDIS_URL: 'redis://:password@localhost:6379/0', SONAR_SCANNER_URI: 'https://sonar.example.invalid/?token=changeme' });
  assert.ok(run.text.includes(text), run.text.slice(run.text.indexOf('Connected'), run.text.indexOf('Connected') + 160));
});

test('a URL Claude reads but sends no credential from is not judged: APP_URL, the AWS SDK\'s endpoint and an OTLP endpoint leave text alone', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const text = 'admin password-0001, otel otel-pass-0002 and query-key-0003, aws aws-pass-0004: all ordinary';
  const run = await ambientTurn(t, text, home, { APP_URL: 'http://admin:password-0001@localhost:8000',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel:otel-pass-0002@collector.example.invalid:4318/?api_key=query-key-0003',
    AWS_ENDPOINT_URL: 'https://aws:aws-pass-0004@localhost:4566' });
  assert.ok(run.text.includes(text), run.text.slice(run.text.indexOf('admin'), run.text.indexOf('admin') + 160));
});

test('a documented base URL\'s password is replaced at any length', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const run = await ambientTurn(t, 'the gateway password is pw12 today', home, { ANTHROPIC_BASE_URL: 'https://agent:pw12@gateway.example.invalid/v1' });
  assert.ok(run.text.includes(`the gateway password is ${PLACEHOLDER} today`), run.text.slice(run.text.indexOf('the gateway'), run.text.indexOf('the gateway') + 80));
  const raw = await ambientTurn(t, 'the proxy password is p%zz-test-value-0000 today', home, { HTTPS_PROXY: 'http://agent:p%zz-test-value-0000@proxy.example.invalid:3128' });
  assert.ok(raw.text.includes(`the proxy password is ${PLACEHOLDER} today`), 'a bare % keeps the raw form');
});

test('the managed identity secrets only the bundled msal-node reads (IDENTITY_HEADER, MSI_SECRET) are replaced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [header, secret] = ['fake-identity-header-0000-0001', 'fake-msi-secret-0000-0001'];
  const run = await ambientTurn(t, `header ${header} secret ${secret}`, home, { IDENTITY_HEADER: header, MSI_SECRET: secret });
  assert.ok(run.text.includes(`header ${PLACEHOLDER} secret ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('header'), run.text.indexOf('header') + 100));
});

test('managed settings are read from the folder CLAUDE_CODE_MANAGED_SETTINGS_PATH names: a helper there is untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { 'policy/managed-settings.json': { apiKeyHelper: '/usr/bin/false --fake-managed-helper' } });
  const run = await ambientTurn(t, 'nothing secret', home, { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy') });
  assert.equal(run.untraced, 1, 'the helper Claude runs');
  assert.equal(run.protection, 'incomplete');
});

test('an organization sign-in the settings turn on, and a helper only Claude\'s report names (a profile or registry policy), are untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { 'policy/managed-settings.json': { enforceAnthropicSignIn: true } });
  const managed = await ambientTurn(t, 'nothing secret', home, { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy') });
  assert.equal(managed.untraced, 1, 'the helper the organization may name');
  assert.equal(managed.protection, 'incomplete');
  const reported = await ambientTurn(t, 'nothing secret', home, {}, {}, {}, { apiKeyHelper: '/usr/bin/false --fake-profile-helper' });
  assert.equal(reported.untraced, 1, 'the helper Claude reports it runs');
  const off = await ambientTurn(t, 'nothing secret', home, {}, {}, {}, { enforceAnthropicSignIn: false });
  assert.equal(off.untraced, 0, 'a sign-in the settings leave off');
});

test('a running IDE Claude may connect to, whose process the provider never started, is untraced unless auto-connect is off', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/ide/48123.lock': { pid: 1, workspaceFolders: [home], ideName: 'Fake IDE', transport: 'ws' } });
  const reachable = await ambientTurn(t, 'nothing secret', home, {});
  assert.equal(reachable.untraced, 1, 'the IDE\'s MCP server runs with an environment the provider cannot know');
  assert.equal(reachable.protection, 'incomplete');
  assert.equal((await ambientTurn(t, 'nothing secret', home, { CLAUDE_CODE_AUTO_CONNECT_IDE: 'false' })).untraced, 0, 'auto-connect off');
  assert.equal((await ambientTurn(t, 'nothing secret', await temporaryDirectory(t), {})).untraced, 0, 'no IDE running');
});
