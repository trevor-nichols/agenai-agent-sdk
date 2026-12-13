// ------------------------------------------------------------------------------------------------
//                credentialRuns.ts - The three replays of one planted position (checklist 6)
// ------------------------------------------------------------------------------------------------

import type { ClaudeCodeFixtureEvent, ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { logCase, type CaseIdentity } from './caseLog.js';
import { credentialFailures } from './credentialCompare.js';
import type { DriveActions } from './drive.js';
import type { Probes } from './plant.js';
import type { ReplayProgram } from './program.js';
import { REPLAY_BOUND_MS, replayFixture, type ReplayInput, type ReplayResult } from './replay.js';
import { credentialOf, OTHER_KEY, type CredentialRoute } from './routes.js';

export type PlantedRun = 'planted' | 'ordinary' | 'credential-free';

export interface PlantedCase {
  readonly label: string;
  readonly route: CredentialRoute;
  /** The recording with a value planted. */
  readonly fixture: (value: string) => ClaudeCodeSdkFixture;
  /** Probe answers with a value planted, when the probes are the position. */
  readonly probes?: (value: string) => Probes;
  /** Key of the credential-free baseline, shared by every route of one position. */
  readonly baseline: string;
  readonly prefixes?: readonly [string, string];
  /** Pieces of the key planted instead of the whole key, with their ordinary twins; `replaced` pieces must never be published. */
  readonly partials?: readonly (readonly [planted: string, ordinary: string, replaced: boolean])[];
  /** The case's own program, when its recording differs from the position's (support/program.ts). */
  readonly program?: ReplayProgram;
  /** Drive the provider's own instance rather than the validating registry (support/replay.ts). */
  readonly direct?: boolean;
  /** Each run's own hooks, made afresh for each replay: a held read, or an action as an event is delivered. */
  readonly hooks?: (run: PlantedRun) => Pick<ReplayInput, 'holdReads' | 'onDelivered' | 'turnActions' | 'probeDelaySeconds'>;
  /** The recording `fixture` plants into in place, event for event, so a turn the planting leaves unended is closed (`closeUnended`). */
  readonly recording?: ClaudeCodeSdkFixture;
  /** The case's factors, as the case log names its cell (caseLog.ts). */
  readonly cell?: CaseIdentity;
}

const isPrompt = (event: ClaudeCodeFixtureEvent) => event.kind === 'client' && event.action === 'push_user';
const ends = (event: ClaudeCodeFixtureEvent | undefined, prompt: unknown) => {
  const message = event?.message as { type?: unknown; user_message_uuids?: unknown; user_message_uuid?: unknown } | undefined;
  const named = Array.isArray(message?.user_message_uuids) && message.user_message_uuids.length > 0 ? message.user_message_uuids : [message?.user_message_uuid];
  return event?.kind === 'message' && message?.type === 'result' && named.includes(prompt);
};

/**
 * A value planted in a result's own kind or in the prompt uuid it names leaves that turn one Claude Code never ends. The
 * application then closes the session as Claude Code reaches the next client event after that result, once every frame of
 * the turn is delivered, in each run alike.
 */
export function closeUnended(recording: ClaudeCodeSdkFixture, planted: ClaudeCodeSdkFixture): Pick<ReplayInput, 'onDelivered' | 'turnActions'> {
  let prompt: unknown;
  const result = recording.events.findIndex((event, index) => {
    if (isPrompt(event) && prompt === undefined) prompt = (event.message as { uuid?: unknown } | undefined)?.uuid;
    if (!ends(event, prompt)) return false;
    if (!ends(planted.events[index], prompt)) return true;
    prompt = undefined;
    return false;
  });
  if (result < 0) return {};
  const next = planted.events.findIndex((event, index) => index > result && event.kind === 'client');
  const at = next < 0 ? result : next;
  let actions: DriveActions | undefined;
  return { turnActions: (driven) => { actions = driven; }, onDelivered: (index) => { if (index === at) actions?.close(); } };
}

export async function pool<T>(items: readonly T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < items.length) await run(items[next++]!); }));
}

/** Runs every case (three replays each, baselines shared) and returns the failures. */
export async function runPlanted(cases: readonly PlantedCase[], program: (entry: PlantedCase) => ReplayProgram): Promise<string[]> {
  const baselines = new Map<string, Promise<ReplayResult>>();
  const failures: string[] = [];
  // The replay's own deadline and learning budget (support/replay.ts): a case never shortens them.
  const input = (value: string, entry: PlantedCase, run: PlantedRun): ReplayInput => ({ program: entry.program ?? program(entry),
    ...(entry.probes ? { probes: entry.probes(value) } : {}), ...(entry.direct ? { direct: true } : {}),
    ...(entry.recording ? closeUnended(entry.recording, entry.fixture(value)) : {}), ...entry.hooks?.(run) });
  // A replay that outlives its bound (an opening or a close that never returns) is a failure, not a stalled suite.
  // The bound's timer holds the process open, so a replay left waiting on nothing still fails here by name.
  const bounded = (run: Promise<ReplayResult>, which: PlantedRun, label: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: the ${which} replay did not finish within ${REPLAY_BOUND_MS} ms`)), REPLAY_BOUND_MS);
    });
    return Promise.race([run, bound]).finally(() => clearTimeout(timer));
  };
  await pool(cases, 16, async (entry) => {
    const callbacks: string[] = [];
    const [credential, twin] = credentialOf(entry.route);
    const log = (run: PlantedRun) => logCase('planted', { label: entry.label, route: entry.route.name, ...entry.cell, run });
    try {
      const planted = await bounded(replayFixture(entry.fixture(credential), {
        ...entry.route.options(credential), displayPolicy: (value: string) => { callbacks.push(value); return value; },
      } as never, input(credential, entry, 'planted')), 'planted', entry.label);
      log('planted');
      const ordinary = await bounded(replayFixture(entry.fixture(twin), entry.route.options(credential), input(twin, entry, 'ordinary')),
        'ordinary', entry.label);
      log('ordinary');
      // Twins of different lengths plant different text, so each has its own credential-free baseline.
      const key = `${entry.baseline}#${twin}`;
      if (!baselines.has(key)) baselines.set(key, replayFixture(entry.fixture(twin), {}, input(twin, entry, 'credential-free')));
      const baseline = await bounded(baselines.get(key)!, 'credential-free', entry.label);
      log('credential-free');
      failures.push(...credentialFailures(entry.label, {
        credential: [credential, twin], planted, ordinary, baseline, callbacks,
        protectedValues: [credential, ...(JSON.stringify(entry.route.options(credential)).includes(OTHER_KEY) ? [OTHER_KEY] : [])],
        ...(entry.prefixes ? { prefixes: entry.prefixes } : {}), ...(entry.partials ? { partials: entry.partials } : {}),
      }));
    } catch (error) {
      failures.push((error as Error).message);
    }
  });
  return failures.sort();
}
