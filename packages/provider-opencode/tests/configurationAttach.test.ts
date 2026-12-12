// ------------------------------------------------------------------------------------------------
//                configurationAttach.test.ts - An attached server's report, read only at positions that map unambiguously (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const shown = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === `<${value}>`;
const formatter = (environment: Readonly<Record<string, string>>) => ({ formatter: { f: { command: ['fmt'], environment } } });

test('attached, a reference is read off OpenCode 2.2.5\'s report where the report holds its very position; one in a section the '
  + 'report renames or reshapes is untraced, so protection is incomplete rather than complete with the value unlearned', async () => {
  const scene = openCodeConfigurationScene();
  try {
    const guard = await openCodeGuardAfter(scene, 'attach');
    for (const value of ['fmt-value-0001', 'lsp-value-0001', 'file-secret-value-0001']) assert.equal(shown(guard, value), false, value);
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced', 'ambient_credentials_untraced'] });
  } finally {
    scene.dispose();
  }
});

test('attached, references whose reported value splits more than one way protect the span they cover and stay untraced', async () => {
  const scene = openCodeConfigurationScene({ written: formatter({ DB: '{env:DB_PASSWORD}@{env:DB_HOST}' }),
    report: openCodeProjectReport(formatter({ DB: 'pa@ss-value-0000@db.internal' })) });
  try {
    const guard = await openCodeGuardAfter(scene, 'attach');
    assert.equal(guard.redact('dsn pa@ss-value-0000@db.internal'), 'dsn [REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced', 'ambient_credentials_untraced'] });
  } finally {
    scene.dispose();
  }
  const adjacent = openCodeConfigurationScene({ written: formatter({ GH: '{env:GH_TOKEN}{env:USER}' }),
    report: openCodeProjectReport(formatter({ GH: 'gh-token-value-0001someone' })) });
  try {
    const guard = await openCodeGuardAfter(adjacent, 'attach');
    assert.equal(guard.redact('gh-token-value-0001someone'), '[REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced', 'ambient_credentials_untraced'] });
  } finally {
    adjacent.dispose();
  }
});

test('attached, references that split one way only are each learned on their own, and leave nothing in the configuration untraced', async () => {
  const scene = openCodeConfigurationScene({ written: formatter({ DSN: '{env:DB_PASSWORD}/{env:DB_HOST}' }),
    report: openCodeProjectReport(formatter({ DSN: 'pass-value-0000/db.internal' })) });
  try {
    const guard = await openCodeGuardAfter(scene, 'attach');
    assert.equal(guard.redact('auth failed: pass-value-0000'), 'auth failed: [REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['ambient_credentials_untraced'] });
  } finally {
    scene.dispose();
  }
});

test('attached, a reference in a map key cannot be mapped to the report, so it is untraced', async () => {
  const scene = openCodeConfigurationScene({ written: formatter({ '{env:EXP_KEY_TOKEN}': '1' }),
    report: openCodeProjectReport(formatter({ 'key-token-value-0001': '1' })) });
  try {
    assert.deepEqual((await openCodeGuardAfter(scene, 'attach')).protection(), { status: 'incomplete', reasons: ['configuration_values_untraced', 'ambient_credentials_untraced'] });
  } finally {
    scene.dispose();
  }
});
