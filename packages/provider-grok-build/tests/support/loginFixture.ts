// ------------------------------------------------------------------------------------------------
//                loginFixture.ts - Scripted Grok CLI authentication and native process effects
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFile, type ExecFileException } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, symlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { existsSync } from 'node:fs';
import { createScriptedGrokBuildProcess } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

const FIXTURE_PROGRAM = String.raw`
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const args = process.argv.slice(2);
const home = process.env.GROK_HOME;
const path = (name) => join(home, name);
const mark = (name, value = '') => writeFileSync(path(name), value);
const wait = async (name) => {
  while (!existsSync(path(name))) await setTimeout(10);
};
const loggedIn = path('signed-in');
const [command, mode] = args;

if (command === 'models') {
  if (process.env.GROK_SCRIPTED_HOLD_CONFIRMATION === '1' && existsSync(loggedIn)) {
    mark('confirmation-entered');
    await wait('release-confirmation');
  }
  const modelStatus = process.env.GROK_SCRIPTED_MODELS_STATUS;
  if (modelStatus === 'unknown' || (modelStatus === 'unknown-after-login'
    && existsSync(path('login-stored')) && !existsSync(path('reveal-account')))) console.log('Available models: fixture-model');
  else if (existsSync(loggedIn)) {
    const account = readFileSync(loggedIn, 'utf8');
    console.log(account ? 'You are logged in as ' + account : 'You are logged in.');
  }
  else {
    console.log('You are not authenticated.');
    if (modelStatus === 'refresh') mark('signed-in');
  }
} else if (command === '--version') {
  console.log('grok 1.0.88 (fixture) [stable]');
} else if (command === '--help') {
  console.log('Usage: grok [OPTIONS] [COMMAND]');
} else if (command === 'logout') {
  mark('logout-entered');
  await wait('release-logout');
  rmSync(loggedIn, { force: true });
  mark('logout-finished');
} else if (command === 'login') {
  mark('launch', JSON.stringify({
    args, home,
    suppliedApiKey: Object.hasOwn(process.env, 'XAI_API_KEY'),
    suppliedCommand: Object.hasOwn(process.env, 'GROK_AUTH_PROVIDER_COMMAND'),
    sentinel: process.env.AGENAI_GROK_AUTH_SENTINEL,
  }));
  if (process.env.GROK_SCRIPTED_LOGIN_DESCENDANT === '1') {
    const script = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1_000);";
    spawn(process.execPath, ['-e', script, path('descendant-pid')], { stdio: 'ignore' });
    await wait('descendant-pid');
  }
  if (process.env.GROK_SCRIPTED_HOLD_TERMINATION === '1') {
    process.once('SIGTERM', async () => {
      mark('termination-entered');
      await wait('release-termination');
      process.exit(0);
    });
  }
  if (mode === '--device-auth') {
    process.stdout.write('To sign in, open this URL in your browser:\nhttps://fixture.example/de');
    await setTimeout(10);
    process.stdout.write('vice\n');
    process.stderr.write('fixture-private-stderr\nThen enter this code:\n\u001b[1mABCD-EFGH\u001b[0m\n');
  } else {
    console.error('Open this URL to sign in: https://fixture.example/browser?state=fixture');
  }
  const outcome = process.env.GROK_SCRIPTED_LOGIN_OUTCOME;
  if (outcome === 'rejected') process.exitCode = 3;
  else {
    await wait('release-login');
    if (outcome !== 'not-stored') {
      mark('signed-in', process.env.GROK_SCRIPTED_LOGIN_ACCOUNT);
      mark('login-stored');
    }
    if (process.env.GROK_SCRIPTED_HOLD_AFTER_STORE === '1') await wait('release-after-store');
  }
} else {
  process.exitCode = 2;
}
`;

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export async function createLoginFixture(t: TestContext, options: {
  readonly sharedHome?: boolean;
  readonly outcome?: 'rejected' | 'not-stored';
  readonly descendant?: boolean;
  readonly holdTermination?: boolean;
  readonly holdConfirmation?: boolean;
  readonly holdAfterStore?: boolean;
  readonly loginAccount?: string;
  readonly models?: 'refresh' | 'unknown' | 'unknown-after-login';
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agenai-grok-login-test-'));
  const homePath = join(root, 'home');
  const binaryPath = join(root, 'grok');
  const programPath = join(root, 'fixture.mjs');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(homePath);
  const alias = join(root, 'alternate-home');
  if (options.sharedHome) await symlink(homePath, alias);
  await writeFile(programPath, FIXTURE_PROGRAM);
  await writeFile(binaryPath, "#!/bin/sh\nexec " + shellQuote(process.execPath) + ' '
    + shellQuote(programPath) + ' "$@"\n', { mode: 0o700 });
  const diagnostics: ProviderDiagnostic[] = [];
  const peer = createScriptedGrokBuildProcess({ initialize(recorded) {
    if (existsSync(join(homePath, 'signed-in')) && options.models !== 'unknown'
      && (options.models !== 'unknown-after-login' || existsSync(join(homePath, 'reveal-account')))) return recorded;
    return { ...recorded, authMethods: [], _meta: { defaultAuthMethodId: null } };
  } });
  const driver = createGrokBuildProviderDriver({
    processFactory: peer.processFactory,
    binaryPath,
    homePath,
    catalogWorkingDirectory: root,
    credentials: 'harness-login',
    env: {
      HOME: root,
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      AGENAI_GROK_AUTH_SENTINEL: 'inherited-sentinel',
      ...(options.outcome === undefined ? {} : { GROK_SCRIPTED_LOGIN_OUTCOME: options.outcome }),
      ...(options.descendant === true ? { GROK_SCRIPTED_LOGIN_DESCENDANT: '1' } : {}),
      ...(options.holdTermination === true ? { GROK_SCRIPTED_HOLD_TERMINATION: '1' } : {}),
      ...(options.holdConfirmation === true ? { GROK_SCRIPTED_HOLD_CONFIRMATION: '1' } : {}),
      ...(options.holdAfterStore === true ? { GROK_SCRIPTED_HOLD_AFTER_STORE: '1' } : {}),
      ...(options.loginAccount === undefined ? {} : { GROK_SCRIPTED_LOGIN_ACCOUNT: options.loginAccount }),
      ...(options.models === undefined ? {} : { GROK_SCRIPTED_MODELS_STATUS: options.models }),
    },
    limits: { cancelGraceMs: options.holdTermination ? 2_000 : 50 },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  const instanceId = parseAgentInstanceId('grok:login');
  const alternateId = parseAgentInstanceId('grok:alternate-login');
  const registry = await createAgentProviderRegistry({
    drivers: [driver],
    definitions: [{ instanceId, providerKey: driver.providerKey, driverConfiguration: {} },
      ...(options.sharedHome ? [{ instanceId: alternateId, providerKey: driver.providerKey, driverConfiguration: { homePath: alias } }] : [])],
  });
  t.after(() => registry.dispose());
  const instance = registry.requireInstance(instanceId);
  const authentication = instance.adapter.authentication;
  const authenticationState = instance.authenticationState;
  assert.equal(authentication.kind, 'supported');
  assert.ok(authenticationState);
  return {
    authentication, authenticationState, diagnostics, homePath, registry,
    alternate: options.sharedHome ? registry.requireInstance(alternateId).adapter.authentication : undefined,
    mark: (name: string, value = '') => writeFile(join(homePath, name), value),
    read: (name: string) => readFile(join(homePath, name), 'utf8'),
    async wait(name: string) {
      const path = join(homePath, name);
      const deadline = Date.now() + 4_000;
      for (;;) {
        try {
          await access(path);
          return;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await delay(10);
        }
      }
    },
  };
}

export async function readOutput(iterator: AsyncIterator<AgentProviderOutput>): Promise<AgentProviderOutput> {
  const output = await iterator.next();
  assert.equal(output.done, false);
  return output.value;
}

export async function readProgress(iterator: AsyncIterator<AgentProviderOutput>) {
  const output = await readOutput(iterator);
  assert.equal(output.kind, 'authentication');
  return output.progress;
}

export async function processIsRunning(pid: number): Promise<boolean> {
  const status = await new Promise<string>((resolve, reject) => {
    execFile('/bin/ps', ['-o', 'stat=', '-p', String(pid)], (error: ExecFileException | null, stdout) => {
      if (error !== null && error.code !== 1) reject(error);
      else resolve(stdout.trim());
    });
  });
  return status !== '' && !status.startsWith('Z');
}

export async function processStopsWithin(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await processIsRunning(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}
