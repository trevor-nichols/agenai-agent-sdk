// ------------------------------------------------------------------------------------------------
//                clientAdmission.test.ts - Every client stop and every moment a close registers, through the client registry's disposal and seal, against item 7's admission rules - Dependencies: clients
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';

import type { CodexAppServerTransport } from '../src/node/transport.js';
import { createCodexClientResources } from '../src/node/session/clients.js';

/** How a client's stop ends: at once, failing, or held until released and then ending either way. */
const STOPS = ['complete', 'fail', 'held', 'held_fail'] as const;
type Stop = (typeof STOPS)[number];
/** When the session's close registers: before the disposal, during its drain, after it settled, `k` turns after the seal began, or after the seal. */
const MOMENTS = ['before-dispose', 'during-drain', 'after-dispose', 'seal+0', 'seal+1', 'seal+2', 'seal+3', 'after-seal'] as const;
type Moment = (typeof MOMENTS)[number];

interface Scenario { readonly stops: readonly Stop[]; readonly moment: Moment }

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A stop that fails fails its first attempt only, so the next disposal's retry stops the process. */
function transportFor(stop: Stop, released: Promise<void>): CodexAppServerTransport {
  let attempts = 0;
  return {
    send: async () => {},
    receive: (signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
    async close() {
      attempts += 1;
      if (stop === 'held' || stop === 'held_fail') await released;
      if ((stop === 'fail' || stop === 'held_fail') && attempts === 1) throw new Error('the process could not be stopped');
    },
  };
}

const failed = (stop: Stop) => stop === 'fail' || stop === 'held_fail';

/**
 * One scenario's breaks of item 7's admission rules, each outcome checked as it settles: a registered close is admitted
 * until admission ends; the disposal fails exactly when a stop failed; the seal ends admission exactly when nothing is
 * owed, joining every close it admitted first; owed work keeps admission open past it; and the next disposal, which
 * stops what the first could not, ends it at its seal.
 */
async function violationsOf(scenario: Scenario): Promise<string[]> {
  const problems: string[] = [];
  const owed = scenario.stops.some(failed);
  const release = Promise.withResolvers<void>();
  const transports = scenario.stops.map((stop) => transportFor(stop, release.promise));
  const clients = createCodexClientResources({
    instanceId: parseAgentInstanceId('admission'),
    now: () => new Date(0),
    clientInfo: { name: 'admission', version: '0.0.0' },
    homes: { sessionBinding: () => undefined },
    transportFactory: async () => transports.shift()!,
  } as unknown as Parameters<typeof createCodexClientResources>[0]);
  for (const [index] of scenario.stops.entries()) await clients.createLoginClient(`login-${index}`, new AbortController().signal);

  const sessionId = parseAgentSessionId('admission-close');
  const other = parseAgentSessionId('admission-unregistered');
  /** The session's close under way: its own end, and whether the registry admitted it when it registered. */
  let close: { finished: PromiseWithResolvers<void>; admitted: boolean; done: boolean } | undefined;
  const admits = (session = sessionId) => { try { clients.assertActive(session); return true; } catch { return false; } };
  const register = (mustAdmit: boolean | undefined, when: string = scenario.moment) => {
    const finished = Promise.withResolvers<void>();
    clients.joinClose(sessionId, finished.promise);
    close = { finished, admitted: admits(), done: false };
    if (mustAdmit === true && !close.admitted) problems.push(`a close registered ${when} was refused while admission was open`);
    if (mustAdmit === false && close.admitted) problems.push(`a close registered ${when} was admitted after admission ended`);
  };
  const finish = () => {
    if (!close || close.done) return;
    close.done = true;
    close.finished.resolve();
  };
  const underWay = () => close !== undefined && !close.done;

  if (scenario.moment === 'before-dispose') register(true);
  const disposing = clients.dispose().then(() => 'resolved', () => 'rejected');
  if (scenario.moment === 'during-drain') register(true);
  if (admits(other)) problems.push('a session with no close registered was admitted during the disposal');
  release.resolve();
  await turn();
  await turn();
  // The disposal joins a close registered with it; until that close ends, it is admitted, failed stops or not.
  if (underWay() && !admits()) problems.push(`a close registered ${scenario.moment} was refused during the disposal's drain`);
  finish();
  const disposed = await disposing;
  if (disposed !== (owed ? 'rejected' : 'resolved')) problems.push(`the disposal ${disposed} with ${owed ? 'a failed stop' : 'every stop complete'}`);
  if (scenario.moment === 'after-dispose') register(true);
  // A failed stop is owed work: admission stays open to a registered close.
  if (underWay() && !admits()) problems.push(`a close registered ${scenario.moment} was refused once the disposal settled, before the seal`);

  let sealed: string | undefined;
  const sealing = clients.seal().then((ended) => ended ? 'ended' : 'owed', () => 'rejected').then((outcome) => { sealed = outcome; return outcome; });
  const offset = /^seal\+(\d)$/u.exec(scenario.moment);
  if (offset) {
    for (let index = 0; index < Number(offset[1]); index += 1) await Promise.resolve();
    // With nothing owed, refused (the seal ended admission in the turn it found nothing pending) or admitted and joined.
    register(owed ? true : undefined);
  }
  await turn();
  await turn();
  if (underWay() && close!.admitted && sealed === 'ended') problems.push(`the seal ended admission while a close it admitted (registered ${scenario.moment}) was still under way`);
  finish();
  const outcome = await sealing;
  if (outcome !== (owed ? 'owed' : 'ended')) problems.push(`the seal settled ${outcome} with ${owed ? 'a failed stop owed' : 'nothing owed'}`);
  register(owed, 'after the seal');
  finish();
  if (!owed) return problems;
  const retried = await clients.dispose().then(() => 'resolved', () => 'rejected');
  if (retried !== 'resolved') problems.push(`the next disposal, whose stops all complete, ${retried}`);
  const ended = await clients.seal().then((value) => value ? 'ended' : 'owed', () => 'rejected');
  if (ended !== 'ended') problems.push(`the next seal settled ${ended} with nothing owed`);
  register(false, 'after the next seal');
  finish();
  return problems;
}

test('the seal ends admission in the turn that finds nothing pending: a close registered right after is refused, never admitted and missed', async () => {
  const clients = createCodexClientResources({ instanceId: parseAgentInstanceId('seal-turn') } as unknown as Parameters<typeof createCodexClientResources>[0]);
  await clients.dispose();
  const sessionId = parseAgentSessionId('seal-turn');
  const finished = Promise.withResolvers<void>();
  let sealed = false;
  const sealing = clients.seal().finally(() => { sealed = true; });
  clients.joinClose(sessionId, finished.promise);
  const admitted = (() => { try { clients.assertActive(sessionId); return true; } catch { return false; } })();
  await turn();
  const sealedWhileUnderWay = sealed;
  finished.resolve();
  await sealing;
  assert.deepEqual({ admitted, sealedWhileUnderWay }, { admitted: false, sealedWhileUnderWay: true });
});

test('a client stop that fails is owed work: admission stays open past the seal, until a disposal stops it and seals', async () => {
  const transport = transportFor('fail', Promise.resolve());
  const clients = createCodexClientResources({ instanceId: parseAgentInstanceId('failed-stop'), now: () => new Date(0),
    clientInfo: { name: 'admission', version: '0.0.0' }, homes: { sessionBinding: () => undefined }, transportFactory: async () => transport,
  } as unknown as Parameters<typeof createCodexClientResources>[0]);
  await clients.createLoginClient('login', new AbortController().signal);
  await assert.rejects(clients.dispose(), /cleanup operation/u);
  const sessionId = parseAgentSessionId('failed-stop');
  const admitted = () => {
    const finished = Promise.withResolvers<void>();
    clients.joinClose(sessionId, finished.promise);
    try { clients.assertActive(sessionId); return true; } catch { return false; } finally { finished.resolve(); }
  };
  const before = admitted();
  const sealed = await clients.seal();
  const after = admitted();
  await clients.dispose();
  const resealed = await clients.seal();
  await Promise.resolve();
  assert.deepEqual({ before, sealed, after, resealed, last: admitted() }, { before: true, sealed: false, after: true, resealed: true, last: false });
});

const stopSets = (): Stop[][] => [[], ...STOPS.map((stop) => [stop]), ...STOPS.flatMap((first) => STOPS.map((second) => [first, second]))];

test("every client stop and every moment a close registers: admitted while anything is owed, joined by the seal that ends admission, refused after", async () => {
  const scenarios: Scenario[] = stopSets().flatMap((stops) => MOMENTS.map((moment) => ({ stops, moment })));
  const failures: string[] = [];
  for (const scenario of scenarios) {
    for (const problem of await violationsOf(scenario)) failures.push(`${JSON.stringify(scenario)}: ${problem}`);
  }
  const kinds = new Map<string, number>();
  for (const failure of failures) {
    const kind = failure.slice(failure.indexOf('}: ') + 3).replace(/registered [a-z0-9+-]+/u, 'registered at some moment');
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  assert.equal(failures.length, 0, `${failures.length} violations in ${scenarios.length} scenarios:\n${[...kinds].map(([kind, count]) => `  ${count} × ${kind}`).join('\n')}\n${failures.slice(0, 6).join('\n')}`);
});
