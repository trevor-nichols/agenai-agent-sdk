// ------------------------------------------------------------------------------------------------
//                credentialPublication.test.ts - Three public driver turns per credential source
// ------------------------------------------------------------------------------------------------
// Startup observes delivery to the scripted SDK. Reports and stores exercise publication only.
// The native differential tests establish which profiles, files and substitutions Claude actually uses.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CLAUDE_CODE_REMOTE_DIRECTORY } from '../src/node/ambientClaude.js';
import { writeFiles } from './support/ambientTurns.js';
import { matrixSources } from './support/credentialMatrix.js';
import { expectedCredentialSources, type TestCredentialSource } from './support/credentialSourceContract.js';
import { credentialMatrixFixture, pem, runnerProof, type CredentialMatrixScenario } from './support/credentialSources.js';
import { block, items } from './support/credentialStreamBlocks.js';
import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './support/harness.js';
import { keyRunsOf } from './support/keyRunGate.js';
import { scryptKey } from './support/scryptKey.js';

const value = 'FAKE-publication-"quoted"-0001';
const inherited = 'FAKE-overridden-key-0002';
const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
const neighbors = (first: string, second: string) => `before ${first} and ${second} after`;
const ordinary = neighbors('ordinary "nearby" text', escaped('ordinary "nearby" text'));

function publicationCase(t: TestContext, source: TestCredentialSource) {
  assert.equal(t.name, `publication / ${source}`, 'the reported ID must match the source exercised');
  if (source === 'key.unlocked') {
    const key = scryptKey(value);
    return {
      literal: key.pkcs8,
      setup: (): CredentialMatrixScenario => ({ options: { extraSecretValues: [key.encrypted, value] } }),
    };
  }
  const policy = expectedCredentialSources[source];
  return {
    literal: source === 'claude.mtlsKey' ? pem(value) : source === 'claude.runnerProof' ? runnerProof(value) : value,
    setup(home: string): CredentialMatrixScenario {
      const scenario = credentialMatrixFixture(source, {
        key: policy.grammar === 'environment' ? 'SERVICE_PASSWORD' : 'X-Auth-Token',
        value, submitted: value, json: escaped(value), percent: encodeURIComponent(value),
        form: policy.spellings.includes('percent') ? 'percent' : 'decoded',
      }, home);
      assert.ok(scenario, `Missing public fixture for ${source}`);
      if (source === 'option.apiKey') return { ...scenario, env: { ANTHROPIC_API_KEY: inherited } };
      // A duplicate file would let a missing SDK report pass on the pre-launch read alone.
      if (source === 'settings.report.env' || source === 'settings.report.env.url') return { settings: scenario.settings };
      return scenario;
    },
  };
}

/** Restrict the remote file mapping to this one configured turn, including when a turn fails. */
function redirectRemote(t: TestContext, local: string) {
  const open = fs.promises.open;
  const native = join(CLAUDE_CODE_REMOTE_DIRECTORY, '.oauth_token');
  const mock = t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) =>
    open(args[0] === native ? local : args[0], args[1], args[2]));
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}

type Control = 'credential' | 'ordinary' | 'credential-free';

async function checkTurn(t: TestContext, source: TestCredentialSource, { literal, setup }: ReturnType<typeof publicationCase>, control: Control) {
  const home = await temporaryDirectory(t);
  const scenario = control === 'credential-free' ? {} : setup(home);
  // The option wins at startup, but both the selected and the displaced key must be masked.
  const override = source === 'option.apiKey';
  const text = control === 'credential' ? neighbors(literal, escaped(literal)) + (override ? ` beside ${inherited}` : '') : ordinary;
  const expected = control === 'credential' ? 'before [REDACTED] and [REDACTED] after' + (override ? ' beside [REDACTED]' : '') : ordinary;
  await writeFiles(home, scenario.homeFiles ?? {});
  const restore = scenario.remoteTokenFile && redirectRemote(t, join(home, scenario.remoteTokenFile));
  try {
    const env = { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...scenario.env };
    const credentials = scenario.options?.credentials ?? 'harness-login';
    const runs = control !== 'credential-free' && source === 'key.unlocked' ? keyRunsOf(t) : undefined;
    const { instance, directory, sdk, diagnostics } = await openTestInstance(t, [block([text], text)], {
      ...scenario.options, credentials, env,
    }, { reads: [
      ...(scenario.skipSettingsReport ? [] : [{ kind: 'client_result', action: 'getSettings',
        result: { effective: { ...scenario.effective, env: scenario.settings ?? {} } } }]),
      { kind: 'client_result', action: 'mcpServerStatus', result: scenario.servers ?? [] },
    ] });
    if (runs) {
      const run = runs.at(-1);
      assert.ok(run, 'the declared key must be opened before testing its decrypted forms');
      await run.ended;
    }
    await writeFiles(directory, scenario.projectFiles ?? {});
    const startup = t.mock.method(sdk, 'startup');
    const { session } = await openTestSession(instance, directory);
    const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
    await session.close({ reason: 'shutdown' });

    assert.equal(startup.mock.callCount(), 1);
    const delivered = startup.mock.calls[0]!.arguments[0].options;
    assert.equal(delivered.cwd, directory);
    assert.deepEqual(delivered.env, credentials === 'harness-login' ? env : { ...env, ANTHROPIC_API_KEY: credentials.apiKey });
    assert.deepEqual(delivered.mcpServers, scenario.options?.mcpServers);
    assert.ok(!Object.hasOwn(delivered, 'extraSecretValues'));
    for (const secret of scenario.options?.extraSecretValues ?? []) {
      assert.ok(!JSON.stringify([delivered, sdk.received.userMessages]).includes(escaped(secret)), 'application value reached the SDK');
    }
    const reads = sdk.received.controls.map(({ action }) => action);
    if (scenario.settings || scenario.effective) assert.ok(reads.includes('getSettings'));
    if (scenario.servers) assert.ok(reads.includes('mcpServerStatus'));

    assert.deepEqual(turn.events.filter((event) => event.type === 'turn.completed').map((event) => event.payload.outcome), ['completed']);
    assert.deepEqual(items(turn.events), [{ text: expected }], control);
    const published = JSON.stringify([turn.outputs, diagnostics]);
    for (const secret of [literal, escaped(literal), value, encodeURIComponent(value), inherited]) {
      assert.ok(!published.includes(escaped(secret)), `${control} exposed a protected value`);
    }
  } finally {
    if (restore) restore();
  }
}

// The ordinary matrix omits the fixed-shape decrypted key. Keep its public test at the same level as every other ID.
const sources = [...matrixSources, 'key.unlocked'] as const;
assert.deepEqual([...sources].sort(), Object.keys(expectedCredentialSources).sort());
for (const source of sources) {
  test(`publication / ${source}`, async (t) => {
    const entry = publicationCase(t, source);
    await checkTurn(t, source, entry, 'credential');
    await checkTurn(t, source, entry, 'ordinary');
    await checkTurn(t, source, entry, 'credential-free');
  });
}
