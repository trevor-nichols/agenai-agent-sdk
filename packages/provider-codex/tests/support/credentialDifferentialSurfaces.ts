// ------------------------------------------------------------------------------------------------
//                credentialDifferentialSurfaces.ts - Codex's answers outside turns, replayed with a credential and with an ordinary value - Dependencies: credentialDifferential, displayPlanting
// ------------------------------------------------------------------------------------------------

import {
  parseAgentEnvironmentId,
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonValue } from '../../src/node/protocol.js';
import { codexSessionInput } from './codexHarness.js';
import { baselineDifferences, differences, replay, type Differences } from './credentialDifferential.js';
import {
  PLANT_POSITIONS,
  plantValue,
  PLANTED_CREDENTIALS,
  carriedText,
  changedAt,
  matrixCredentialRoutes,
  stringFields,
  type PlantingInstance,
  type PlantingInstanceInput,
} from './displayPlanting.js';
import { inBatches } from './plantedTurns.js';
import { readProviderOutputs, settleWithin } from './providerExecutionReader.js';
import { codexTestConfiguration } from './testConfiguration.js';

export type Reader = (codex: PlantingInstance) => Promise<readonly unknown[]>;

/** A Codex answer outside a turn: what Codex sends, the instance that makes it send it, and what the application reads of it. */
export interface Surface {
  readonly name: string;
  /** What Codex sends; every string field is planted in turn. `{{cwd}}` stands for the instance's directory. */
  readonly native: CodexJsonValue;
  readonly baselineNative?: CodexJsonValue;
  readonly input: (planted: CodexJsonValue) => PlantingInstanceInput;
  readonly read: Reader;
}

export interface SurfaceDifference extends Differences {
  readonly name: string;
  /** Whether the ordinary run returned anything but errors, so the comparison is not of two runs that failed alike. */
  readonly served: boolean;
  /** Whether the ordinary value reached the application in the ordinary run. */
  readonly carried: boolean;
  /** Whether a provider deadline fired in either run, which budgets no load reaches should never let happen. */
  readonly timedOut: boolean;
}

/** Process start and request budgets no machine load reaches, so a surface's result is never a deadline's. */
const UNREACHED_LIMITS = { processStartTimeoutMs: 600_000, requestTimeoutMs: 600_000 } as const;
/**
 * A run in which a provider deadline fired: a `TimeoutError` or a timed-out diagnostic among what it published or
 * reported, or a run that lasted as long as a provider limit, which only a wait the deadline ended can.
 */
export const timedOut = (run: Readonly<{ published: readonly unknown[]; callbacks: readonly unknown[]; elapsedMs?: number }>) =>
  (run.elapsedMs ?? 0) >= Math.min(UNREACHED_LIMITS.processStartTimeoutMs, UNREACHED_LIMITS.requestTimeoutMs)
  || [...run.published, ...run.callbacks].some((value) =>
    (value instanceof Error && (value.name === 'TimeoutError' || (value.cause as Error | undefined)?.name === 'TimeoutError'))
    || /timed_out|TimeoutError/u.test(typeof value === 'object' && value !== null && !(value instanceof Error) ? JSON.stringify(value) : String(value)));
/** `replay`, with how long it lasted. */
const timedReplay = async (...args: Parameters<typeof replay>) => {
  const started = performance.now();
  const run = await replay(...args);
  return { ...run, elapsedMs: performance.now() - started };
};

/** A JSON value with `{{cwd}}` placed. */
export function placed(value: CodexJsonValue, workingDirectory: string): CodexJsonValue {
  return JSON.parse(JSON.stringify(value).replaceAll('{{cwd}}', workingDirectory)) as CodexJsonValue;
}

/** An instance whose Codex answers `method` with the planted value, placed. */
export const answering = (method: string, extra: Omit<PlantingInstanceInput, 'answers'> = {}) => (planted: CodexJsonValue): PlantingInstanceInput => ({
  ...extra,
  answers: { [method]: (request: CodexAppServerRequest, cwd: string) => ({ id: request.id, result: placed(planted, cwd) }) as CodexAppServerInboundMessage },
});

/** Each string field of the surface's native value, planted with a credential and with an ordinary value of its length. */
export function surfaceDifferences(surface: Surface, policy?: boolean): Promise<SurfaceDifference[]> {
  const input = surface.input(surface.native);
  const routes = matrixCredentialRoutes(input.harnessLogin);
  const variants = stringFields(surface.native).flatMap((path) => routes.flatMap(([credential, ordinary]) => PLANT_POSITIONS.flatMap((position) =>
    [false, true].map((split) => ({ path, credential, ordinary, position, split })))));
  return inBatches(variants, 24, async ({ path, credential, ordinary, position, split }) => {
    const run = (value: string) => timedReplay({
      limits: UNREACHED_LIMITS,
      ...surface.input(changedAt(surface.native, path, (field) => plantValue(field, value, position))),
      ...(credential === PLANTED_CREDENTIALS.openAiEnvironment ? { harnessLogin: true } : {}),
      policy: policy ?? split, split,
    }, surface.read);
    const [withOrdinary, withCredential] = await Promise.all([run(ordinary), run(credential)]);
    return {
      name: `${surface.name} ${path.join('.')}`,
      ...differences({ run: withOrdinary, value: ordinary }, { run: withCredential, value: credential }),
      served: withOrdinary.published.some((value) => value !== null && value !== undefined && !(value instanceof Error)),
      carried: carriedText([withOrdinary.published, withOrdinary.callbacks]).includes(ordinary),
      timedOut: timedOut(withOrdinary) || timedOut(withCredential),
    };
  });
}

export async function surfaceBaseline(surface: Surface): Promise<Differences & { readonly timedOut: boolean }> {
  const [baseline, configured] = await Promise.all([
    timedReplay({ limits: UNREACHED_LIMITS, ...surface.input(surface.baselineNative ?? surface.native), withoutCredentials: true, harnessLogin: true }, surface.read),
    timedReplay({ limits: UNREACHED_LIMITS, ...surface.input(surface.native), harnessLogin: true }, surface.read),
  ]);
  return { ...baselineDifferences(baseline, configured), timedOut: timedOut(baseline) || timedOut(configured) };
}

// ------------------------------------------------------------------------------------------------
//                Readers
// ------------------------------------------------------------------------------------------------

export async function settled(work: () => unknown): Promise<unknown> {
  try {
    return await work();
  } catch (failure) {
    return failure;
  }
}

/** A session's binding, read and closed; or the error its opening failed with. */
function opened(open: () => Promise<AgentProviderSession> | AgentProviderSession, read: (session: AgentProviderSession) => Promise<unknown> = async () => null) {
  return settled(async () => {
    const session = await open();
    try {
      return [session.binding, await read(session)];
    } finally {
      await session.close({ reason: 'other' });
    }
  });
}

const sessionInput = (codex: PlantingInstance) => codexSessionInput(codex, { onBindingCreated: (binding) => { codex.callbacks.push(binding); } });

/** A new session's binding. */
export const readOpening: Reader = async (codex) => [await opened(() => codex.instance.adapter.createSession(sessionInput(codex)))];

/** The instance's catalog and readiness, and a session's binding and catalog. */
export const readSettings: Reader = async (codex) => [
  await settled(() => codex.instance.configuration!.listConfiguration()),
  await settled(() => codex.instance.checkReadiness()),
  await opened(() => codex.instance.adapter.createSession(sessionInput(codex)),
    async (session) => session.configuration.kind === 'selectable' ? session.configuration.listConfiguration() : null),
];

/** Readiness, which reads Codex's configuration, then what `read` reads. */
export const afterReadiness = (read: Reader): Reader => async (codex) => [await settled(() => codex.instance.checkReadiness()), ...await read(codex)];

/** The sign-in state and the account's quota. */
export const readSignIn: Reader = async (codex) => {
  const quota = codex.instance.accountQuota;
  return [
    await settled(() => codex.instance.authenticationState!.read()),
    await settled(() => quota.kind === 'query_and_observe' ? quota.query({ signal: new AbortController().signal }) : null),
  ];
};

/** Readiness, the sign-in state and the account's quota. */
export const readAccount: Reader = afterReadiness(readSignIn);

/** A session resumed from a stored binding. */
export const readResumed: Reader = async (codex) => {
  const resumption = codex.instance.adapter.resumption;
  if (resumption.kind !== 'supported') return [];
  return [await opened(() => resumption.resumeSession({ ...sessionInput(codex), binding: { conversationId: parseAgentProviderConversationId('thread-stored') } }))];
};

/** A session branched through a turn of a stored one. */
export const readBranched: Reader = async (codex) => {
  const branching = codex.instance.adapter.branching;
  if (branching.kind !== 'through_turn') return [];
  return [await opened(() => branching.branchSession({ ...sessionInput(codex), source: {
    sessionId: parseAgentSessionId('codex-planting-source'),
    binding: { conversationId: parseAgentProviderConversationId('thread-source') },
    throughTurn: { turnId: parseAgentTurnId('codex-planting-source-turn'), historyAnchor: parseAgentProviderHistoryAnchor('turn-source') },
  } }))];
};

/** A turn of the prompt `planted` in Codex's plan mode, read to its end. */
export const readPlanTurn: Reader = async (codex) => [await opened(() => codex.instance.adapter.createSession(sessionInput(codex)), (session) => settled(() => {
  const execution = session.startTurn({ turnId: parseAgentTurnId('codex-planting-plan'), interactionMode: 'plan', parts: [{ type: 'text', text: 'planted' }] });
  return settleWithin(Array.fromAsync(readProviderOutputs(execution.outputs)), 'the plan turn to end', undefined, codex.acknowledgements);
}))];

/** The environment Codex reports for the instance's directory. */
export const readEnvironment: Reader = async (codex) => {
  const environment = codex.instance.environment;
  if (environment.kind === 'unsupported') return [];
  return [await settled(() => environment.readEnvironment({
    signal: new AbortController().signal, environmentId: parseAgentEnvironmentId('codex-planting-environment'),
    workingDirectory: codex.workingDirectory, configuration: codexTestConfiguration(),
  }))];
};

/** A login attempt, read until it waits for the user, then abandoned. */
export const readLogin = (flow: 'browser' | 'device_code'): Reader => async (codex) => {
  const authentication = codex.instance.adapter.authentication;
  if (authentication.kind !== 'supported') return [];
  const outputs = authentication.start({ attemptId: 'login-planted', flow })[Symbol.asyncIterator]();
  const read: unknown[] = [];
  // The replay matrix runs many independent fake logins together.
  const progress = () => settleWithin(outputs.next(), 'the login to progress', 20_000, codex.acknowledgements);
  try {
    for (let next = await progress(); !next.done; next = await progress()) {
      read.push(next.value);
      if (JSON.stringify(next.value).includes('"awaiting_user"')) break;
    }
  } catch (failure) {
    read.push(failure);
  } finally {
    await settled(() => outputs.return?.());
  }
  return read;
};

/** The account's quota read, what `during` reads, then the snapshot the quota observation holds after it. The account must have been read, or the first session's read of it starts the quota afresh. */
export const observingQuota = (during: Reader): Reader => async (codex) => {
  const quota = codex.instance.accountQuota;
  if (quota.kind !== 'query_and_observe') return [];
  const signal = new AbortController().signal;
  const read = await settled(() => quota.query({ signal }));
  const seen = await during(codex);
  return [read, ...seen, await settled(async () => {
    const observed = quota.observe({ signal })[Symbol.asyncIterator]();
    try {
      return (await settleWithin(observed.next(), 'the quota observation')).value;
    } finally {
      await observed.return?.();
    }
  })];
};
