// ------------------------------------------------------------------------------------------------
//                npmConfiguration.test.ts - The npm configuration OpenCode installs packages with, evaluated as it does (item 6, round 21 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeNpmExpanded } from '../src/node/ambient/npm.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const TOKEN = 'npm-token-value-0000';
/** Under a credential setting, from a variable whose name says configuration: only the expansion makes it one. */
const EXPANDED = 'expanded-user-token-0000';
const PASSWORD = 'literal-npm-password-0';
const AUTH = Buffer.from('literal-user:literal-pass', 'utf8').toString('base64');
const basic = Buffer.from(`deploy:${PASSWORD}`, 'utf8').toString('base64');
const REGISTRY = 'http://127.0.0.1:47599/npm/';

/** The reviewer's user `.npmrc`, and a package folder's project `.npmrc` under OpenCode's own npm cache. */
const files = {
  'home/.npmrc': `registry=${REGISTRY}\n@reg:registry=https://registry.example/\n//127.0.0.1:47599/npm/:_authToken=\${RV_NPM_TOKEN}\n`
    + '//registry.example/:_authToken=${REGISTRY_USER}\n'
    + 'email=dev@example.com\nalways-auth=true\n',
  'home/.cache/opencode/npm/rvnpm/.npmrc': `//127.0.0.1:47599/npm/:username=deploy\n//127.0.0.1:47599/npm/:_password=${Buffer.from(PASSWORD).toString('base64')}\n`,
};
const scene = (report: Readonly<{ providers: Readonly<Record<string, Readonly<Record<string, unknown>>>> }>) => openCodeConfigurationScene({ files,
  written: { provider: Object.fromEntries(Object.entries(report.providers).map(([id, provider]) => [id, provider.package ? { npm: provider.package } : {}])) },
  report: openCodeProjectReport(report),
  env: { OPENCODE_CONFIG_CONTENT: '{}', RV_NPM_TOKEN: TOKEN, REGISTRY_USER: EXPANDED, npm_config__auth: AUTH } });
/** A provider whose package OpenCode installs with npm. */
const installing = { providers: { rvnpm: { package: 'rvnpm', settings: {} } } };

test('for a launched server, every credential OpenCode\'s npm configuration holds is a secret: the user .npmrc\'s expanded token, a '
  + 'package folder\'s login, an unscoped npm_config__auth; the registry and email stay ordinary', async () => {
  const configured = scene(installing);
  try {
    const guard = await openCodeGuardAfter(configured, 'spawn');
    assert.equal(guard.redact(`403 Forbidden: invalid credential Bearer ${TOKEN}`), '403 Forbidden: invalid credential Bearer [REDACTED]');
    assert.equal(guard.redact(`Basic ${basic} and ${AUTH}`), 'Basic [REDACTED] and [REDACTED]');
    assert.equal(guard.redact(`Bearer ${EXPANDED}`), 'Bearer [REDACTED]');
    assert.equal(guard.redact(`registry ${REGISTRY}, dev@example.com`), `registry ${REGISTRY}, dev@example.com`);
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    configured.dispose();
  }
});

test('npm_config_ variables are npm\'s env layer: an entry\'s token set there is learned', async () => {
  const configured = openCodeConfigurationScene({ report: openCodeProjectReport(installing), env: { OPENCODE_CONFIG_CONTENT: '{}',
    'npm_config_@env:registry': 'https://env.example/', 'npm_config_//env.example/:_authToken': 'literal-env-token-0000' } });
  try {
    const guard = await openCodeGuardAfter(configured, 'spawn');
    assert.equal(guard.redact('Bearer literal-env-token-0000.'), 'Bearer [REDACTED].');
  } finally {
    configured.dispose();
  }
});

test('for an attached server, whose environment and home are unknown and which may install a package with npm in any session, '
  + 'the npm configuration is untraced whether or not a package is named', async () => {
  for (const report of [installing, { providers: { openai: { settings: {} } } }]) {
    const configured = scene(report);
    try {
      assert.deepEqual((await openCodeGuardAfter(configured, 'attach')).protection(), { status: 'incomplete', reasons: ['ambient_credentials_untraced'] },
        JSON.stringify(report));
    } finally {
      configured.dispose();
    }
  }
});

test('npm expands ${NAME} from the environment, leaves an unset one as written, ${NAME?} empty, and \\${ literal', () => {
  const env = { HOST: 'registry.example', TOKEN: 'abc' };
  assert.equal(openCodeNpmExpanded('//${HOST}/:_authToken=${TOKEN}', env), '//registry.example/:_authToken=abc');
  assert.equal(openCodeNpmExpanded('${UNSET} ${UNSET?}|', env), '${UNSET} |');
  assert.equal(openCodeNpmExpanded('\\${TOKEN} \\\\${TOKEN}', env), '${TOKEN} \\abc');
});
