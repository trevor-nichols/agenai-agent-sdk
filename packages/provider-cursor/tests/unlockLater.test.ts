// ------------------------------------------------------------------------------------------------
//                unlockLater.test.ts - Passphrase attempts past the bound still protect later text
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentOptions } from '@cursor/sdk';
import type { CursorProviderOptions, CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { pbkdf2EncryptedKey } from './support/expensiveKey.js';
import { authDataDir, authStore } from './support/mcpAuthStore.js';
import { compatibility } from './support/recordings.js';
import { gateUnlockRuns, gateUnlockWaits, type UnlockHold } from './support/unlockGate.js';

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const printed = String(ec.export({ type: 'pkcs8', format: 'pem' }));
const keyLines = printed.split('\n').filter((line) => line.length >= 40 && !line.startsWith('-----'));
const leaked = (text: string) => keyLines.filter((line) => text.includes(line));
// Each attempt derives for real; the gate, not its cost, decides which attempts a wait outlasts.
const locked = (passphrase: string) => pbkdf2EncryptedKey(ec, passphrase, 100_000);

type Hooks = { during?: () => Promise<void>; gate?: boolean; authPath?: string };
let turns = 0;
// A scripted Cursor that prints `text(turn)` in each turn; `gate` keeps a run open until Cursor's cancel.
async function cursor(t: TestContext, options: Partial<CursorProviderOptions>, text: (at: number) => string, hooks: Hooks = {}) {
  let at = -1;
  let sentAt: number | undefined;
  const sdk = (): CursorSdkModule => {
    const base = createScriptedCursorSdk(compatibility);
    return { ...base, ...(hooks.authPath ? { getDefaultSdkAuthPath: () => hooks.authPath! } : {}),
      Agent: { ...base.Agent, async create(agentOptions: AgentOptions) {
        const agent = await base.Agent.create(agentOptions);
        return { ...agent, async send(...args: Parameters<typeof agent.send>) {
          sentAt = performance.now();
          await hooks.during?.();
          const scripted = createScriptedCursorSdk({ ...compatibility, rows: [{ source: 'delta', payload: { type: 'text-delta', text: text(++at) } }] });
          const run = await (await scripted.Agent.create(agentOptions)).send(...args);
          if (!hooks.gate) return run;
          const gate = Promise.withResolvers<void>();
          return { ...run, async *stream() { await gate.promise; yield* run.stream(); }, async cancel() { gate.resolve(); return run.cancel(); } };
        } };
      } } } as CursorSdkModule;
  };
  const opened = await open({ settingSources: [], sdk: async () => sdk(), ...options });
  t.after(() => opened.registry.dispose());
  return { ...opened, session: await opened.instance.adapter.createSession(sessionInput), sentAt: () => sentAt };
}

async function runTurn(opened: Awaited<ReturnType<typeof cursor>>, interruptAfterMs?: number, atInterrupt?: () => void) {
  const turnId = parseAgentTurnId(`turn:later-${++turns}`);
  const execution = opened.session.startTurn({ ...turn, turnId });
  let interruptedAt: number | undefined;
  if (interruptAfterMs !== undefined) void (async () => {
    while (opened.sentAt() === undefined) await delay(1);
    await delay(interruptAfterMs);
    atInterrupt?.();
    interruptedAt = performance.now();
    assert(opened.session.interruption.kind === 'supported');
    await opened.session.interruption.interruptTurn({ turnId, reason: 'user_requested' });
  })();
  const rows = events(await collect(execution.outputs));
  return {
    text: rows.flatMap((row) => row.type === 'content.delta' ? [row.payload.delta] : []).join(''),
    warnings: rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []),
    settled: interruptedAt === undefined ? undefined : performance.now() - interruptedAt,
  };
}

/**
 * Runs a first turn whose wait for attempts ends, as its bound would, while the gate holds the attempt `hold` names; then
 * lets that attempt run and awaits the end of its run. Returns the instance, the first turn and the wait gate.
 */
async function cutWhileHeld(t: TestContext, hold: UnlockHold, options: Partial<CursorProviderOptions>, text: (at: number) => string) {
  const waits = gateUnlockWaits(t);
  const runs = gateUnlockRuns(t, hold);
  const opened = await cursor(t, options, text);
  const turn = runTurn(opened);
  const run = await runs.held;
  const cut = waits.cut();
  const first = await turn;
  assert.equal(await cut, 1, 'the first turn waited for the attempts once');
  runs.release();
  await run.ended;
  return { opened, first, waits };
}

test("a passphrase the bound cut off is still tried, so a later turn hides the key it opens", async (t) => {
  const passphrase = 'test-value-0000-later-passphrase';
  // The passphrase is one of twelve stored values, tried in the order the stores' reads end.
  for (let store = 0; store < 3; store++) {
    const values = ['access', 'refresh', 'identity', 'session'].map((kind) => `test-value-0000-later-${store}-${kind}`);
    if (store === 2) values[3] = passphrase;
    await authStore(t, authDataDir(), `later-${store}`, JSON.stringify({ server: {
      tokens: { access_token: values[0], refresh_token: values[1], id_token: values[2], token_type: 'Bearer' }, session: values[3],
    } }));
  }
  const key = locked(passphrase);
  // The wait ends during store 2's access token, a wrong value its store offers before the passphrase, so the passphrase is
  // still queued: the run must go on through the candidates after the one in flight.
  const { opened, first, waits } = await cutWhileHeld(t, { passphrase: 'test-value-0000-later-2-access', key }, { extraSecretValues: [key] },
    (at) => at === 0 ? 'nothing yet' : `Printed:\n${printed}\ndone`);
  assert(first.warnings.includes('cursor_credential_discovery_timeout'));
  assert.deepEqual(leaked((await runTurn(opened)).text), []);
  assert.equal(waits.armed(), 1, 'the later turn had no attempts to wait for');
});

test('a declared passphrase whose one attempt outlasts the bound still opens its key for a later turn', async (t) => {
  const passphrase = 'fixture-passphrase-0000-slower';
  const key = locked(passphrase);
  const { opened, first, waits } = await cutWhileHeld(t, { passphrase, key }, { extraSecretValues: [key, passphrase] },
    (at) => at === 0 ? 'nothing yet' : `Printed:\n${printed}\ndone`);
  assert(first.warnings.includes('cursor_credential_discovery_timeout'));
  assert.deepEqual(leaked((await runTurn(opened)).text), []);
  assert.equal(waits.armed(), 1, 'the later turn had no attempts to wait for');
});

test('a key opened before the wait expired stays protected while another key is still deriving', async (t) => {
  const passphrase = 'fixture-passphrase-0000-two-keys';
  const fast = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const fastPrinted = String(fast.export({ type: 'pkcs8', format: 'pem' }));
  const fastLines = fastPrinted.split('\n').filter((line) => line.length >= 40 && !line.startsWith('-----'));
  const key = locked(passphrase);
  // The wait ends with the other key's attempt held; the fast key the run already opened stays protected.
  const { opened, first } = await cutWhileHeld(t, { passphrase, key }, {
    extraSecretValues: [String(fast.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase })), key, passphrase],
  }, (at) => `Printed:\n${fastPrinted}\n${at === 0 ? '' : printed}\ndone`);
  assert(first.warnings.includes('cursor_credential_discovery_timeout'));
  assert.deepEqual(fastLines.filter((line) => first.text.includes(line)), []);
  const second = await runTurn(opened);
  assert.deepEqual([...fastLines.filter((line) => second.text.includes(line)), ...leaked(second.text)], []);
});

test('a login key another instance records mid-turn warns in that turn', async (t) => {
  const loginKey = 'fixture-login-key-0000-mid-turn';
  const key = String(ec.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: loginKey }));
  const authPath = '/cursor-ms010-test-mid-turn/auth.json';
  let signedIn = false;
  const login = { async login() { signedIn = true; return { apiKey: loginKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
    async status() { return signedIn ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' }; },
    async logout() { signedIn = false; } };
  const scripted = createScriptedCursorSdk(compatibility);
  const peer = await open({ credentials: 'harness-login', settingSources: [], sdk: async () => ({ ...scripted,
    getDefaultSdkAuthPath: () => authPath, Cursor: { ...scripted.Cursor, auth: login } } as CursorSdkModule) });
  t.after(() => peer.registry.dispose());
  const auth = peer.instance.adapter.authentication;
  assert(auth.kind === 'supported');
  let signIn: (() => Promise<void>) | undefined = async () => {
    signIn = undefined;
    await collect(auth.start({ attemptId: 'attempt:mid-turn', flow: 'browser' }));
  };
  const holder = await cursor(t, { credentials: 'harness-login', extraSecretValues: [key] }, () => `Printed:\n${printed}\ndone`,
    { authPath, during: () => signIn?.() ?? Promise.resolve() });
  const result = await runTurn(holder);
  assert(result.warnings.includes('cursor_credential_discovery_timeout'), JSON.stringify(result.warnings));
});

test('interrupting a turn while its publication waits for attempts settles without waiting for them', async (t) => {
  // The first attempt never ends while the turn runs, and the wait has no bound of its own, so the publication is waiting
  // when interrupted; nothing cuts it but the cancellation.
  const key = locked('fixture-passphrase-0000-unused');
  const waits = gateUnlockWaits(t);
  const runs = gateUnlockRuns(t, { key });
  const opened = await cursor(t, { extraSecretValues: [key, 'fixture-candidate-0000'] },
    () => 'never printed', { gate: true });
  let waiting: number | undefined;
  const result = await runTurn(opened, 50, () => { waiting = waits.outstanding(); });
  const run = await runs.held;
  assert.deepEqual({ waiting, afterwards: waits.outstanding(), armed: waits.armed(), held: !run.exited() },
    { waiting: 1, afterwards: 0, armed: 1, held: true }, 'one wait at the interrupt, which the cancellation ended, the attempt still held');
  assert(result.settled! < 500, `the turn settled ${result.settled!.toFixed(0)} ms after the interrupt`);
});
