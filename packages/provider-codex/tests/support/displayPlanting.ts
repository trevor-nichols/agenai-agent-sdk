// ------------------------------------------------------------------------------------------------
//                displayPlanting.ts - Codex's recorded traffic replayed through the public driver, with synthetic credentials planted in it - Dependencies: driver, testing
// ------------------------------------------------------------------------------------------------

import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type MaterializedAgentProviderInstance, type ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { createCodexProviderDriver, type CodexProviderOptions } from '../../src/node/index.js';
import { withCodexHostInputs } from './hostInputs.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage, CodexAppServerRequest, CodexJsonValue } from '../../src/node/protocol.js';
import {
  CODEX_EFFECTIVE_CONFIGURATION,
  createCodexScriptResponder,
  createCodexScriptState,
  createScriptedCodexProcess,
  type CodexRecordedTurn,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';
import { plantedIn as findPlantedValues } from './displayPlantingFields.js';
import type { FixtureAcknowledgements } from './providerExecutionReader.js';
import { CREDENTIALS, ORDINARY_ENV, ORDINARY_VALUES, PLANTED_CREDENTIALS, PLANTED_ENV, PLANTED_LAYER, withPlantedConfiguration } from './displayPlantingCredentials.js';

export { instanceCredentials, matrixCredentialRoutes, ORDINARY_VALUES, PLANTED_CONFIGURATION, PLANTED_CREDENTIALS,
  PLANTED_ENV, PLANTED_LAYER, withPlantedConfiguration } from './displayPlantingCredentials.js';

const PLANTED_CONFIG_READ = withPlantedConfiguration(CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead);
const placedIn = (value: CodexJsonValue, workingDirectory: string) => JSON.parse(JSON.stringify(value).replaceAll('{{cwd}}', workingDirectory)) as CodexJsonValue;

// ------------------------------------------------------------------------------------------------
//                Fields
// ------------------------------------------------------------------------------------------------

export { carriedText, changedAt, PLANT_POSITIONS, plantValue, stringFields, type FieldPath, type PlantPosition } from './displayPlantingFields.js';

export function plantedIn(values: readonly unknown[]): readonly string[] {
  return findPlantedValues(values, CREDENTIALS);
}

// ------------------------------------------------------------------------------------------------
//                Instance
// ------------------------------------------------------------------------------------------------

export type PlantedAnswer = (request: CodexAppServerRequest, workingDirectory: string) => CodexAppServerInboundMessage;

export interface PlantingInstanceInput {
  /** The recorded turn each session plays, by its prompt. */
  readonly turnsByPrompt?: Readonly<Record<string, CodexRecordedTurn>>;
  /** Codex's answer to a request, by method, in every process. */
  readonly answers?: Readonly<Record<string, PlantedAnswer>>;
  /** Whether a display policy (which records every value it sees) is given. */
  readonly policy?: boolean | ProviderDisplayPolicy;
  readonly onDiagnostic?: CodexProviderOptions['onDiagnostic'];
  readonly sessionHome?: CodexProviderOptions['sessionHome'];
  readonly onStderr?: (chunk: Uint8Array) => void;
  readonly now?: () => Date;
  readonly extraSecretValues?: readonly string[];
  /** Each line holding a planted value reaches stdout in two chunks, split inside the value. */
  readonly split?: boolean;
  /** Codex's own login instead of the configured key, which then is no credential of the instance. */
  readonly harnessLogin?: boolean;
  /** Replays without injecting a key, environment credentials, or the fixture's configured credential routes. */
  readonly withoutCredentials?: boolean;
  /** The process's environment reaches Codex through the driver's inherited route. */
  readonly inheritEnvironment?: boolean;
  /** Variables the instance gives Codex in place of the planted ones of the same name. */
  readonly env?: Readonly<Record<string, string>>;
  readonly limits?: CodexProviderOptions['limits'];
  /** What Codex writes back to a message the provider sent, ahead of the recorded answers; undefined leaves it to them. */
  readonly react?: (message: CodexAppServerOutboundMessage, codex: ScriptedCodexProcess) => readonly CodexAppServerInboundMessage[] | undefined;
}

export interface PlantingInstance<Instance = ValidatedMaterializedAgentProviderInstance> {
  readonly instance: Instance;
  readonly workingDirectory: string;
  /** Every value the instance handed an application callback, apart from stderr. */
  readonly callbacks: unknown[];
  /** Every stderr chunk, in order; in split mode Codex also logs each planted message it sends, in the same two chunks. */
  readonly stderr: readonly string[];
  readonly processes: readonly ScriptedCodexProcess[];
  /** Each message a scripted Codex process reads from the provider, as it reads it. */
  readonly acknowledgements: FixtureAcknowledgements;
}

/** Split lines are cut inside a planted value, a credential or an ordinary one, so both runs of a comparison are cut alike. */
const SPLIT_AT: readonly string[] = [...CREDENTIALS, ...ORDINARY_VALUES];

function writer(codex: ScriptedCodexProcess, split: boolean): (message: CodexAppServerInboundMessage) => void {
  if (!split) return (message) => codex.push(message);
  let queue = Promise.resolve();
  return (message) => {
    const line = `${JSON.stringify(message)}\n`;
    const credential = SPLIT_AT.find((candidate) => line.includes(candidate));
    const logged = 'method' in message ? (chunk: string) => codex.writeStderr(chunk) : () => undefined;
    queue = queue.then(async () => {
      if (credential === undefined) return codex.writeStdout(line);
      const cut = line.indexOf(credential) + Math.floor(credential.length / 2);
      codex.writeStdout(line.slice(0, cut));
      logged(line.slice(0, cut));
      await new Promise<void>(setImmediate);
      codex.writeStdout(line.slice(cut));
      logged(line.slice(cut));
    });
  };
}

export async function withPlantingInstance<T>(input: PlantingInstanceInput, use: (codex: PlantingInstance) => Promise<T>): Promise<T> {
  return withPlantingDriver(input, async (driver, definition, resources) => {
    const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
    try {
      return await use({ ...resources, instance: registry.requireInstance(definition.instanceId) });
    } finally {
      await registry.dispose();
    }
  });
}

/** Exercise the driver and its public readers directly, without the registry's validation. */
export async function withRawPlantingInstance<T>(input: PlantingInstanceInput, use: (codex: PlantingInstance<MaterializedAgentProviderInstance>) => Promise<T>): Promise<T> {
  return withPlantingDriver(input, async (driver, definition, resources) => {
    const instance = await driver.materialize(definition);
    try {
      return await use({ ...resources, instance });
    } finally {
      await instance.dispose();
    }
  });
}

async function withPlantingDriver<T>(input: PlantingInstanceInput, use: (
  driver: ReturnType<typeof createCodexProviderDriver>,
  definition: import('@agen-ai/agent-runtime').AgentProviderInstanceDefinition,
  resources: Omit<PlantingInstance, 'instance'>,
) => Promise<T>): Promise<T> {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-provider-planting-')));
  // The project's root, so Codex's search for one, which the provider repeats, ends inside the fixture.
  await mkdir(join(workingDirectory, '.git'));
  await writeFile(join(workingDirectory, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await mkdir(join(workingDirectory, '.codex'), { recursive: true });
  const withoutCredentials = input.withoutCredentials === true;
  // The layer is `CODEX_HOME/config.toml`, which the provider reads whole on every turn: a replay without credentials has none.
  if (!withoutCredentials) await writeFile(join(workingDirectory, '.codex', 'config.toml'), PLANTED_LAYER);
  const callbacks: unknown[] = [];
  const processes: ScriptedCodexProcess[] = [];
  const stderr: string[] = [];
  const listeners = new Set<() => void>();
  const acknowledgements: FixtureAcknowledgements = (acknowledged) => {
    listeners.add(acknowledged);
    return () => { listeners.delete(acknowledged); };
  };
  const answers: Readonly<Record<string, PlantedAnswer>> = {
    'config/read': (request) => ({ id: request.id, result: withoutCredentials
      ? CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead : placedIn(PLANTED_CONFIG_READ, workingDirectory) }) as CodexAppServerInboundMessage,
    ...input.answers,
  };
  const driver = createCodexProviderDriver({
    ...(input.policy ? { displayPolicy: typeof input.policy === 'function' ? input.policy : (value: string, context: unknown) => { callbacks.push(value, context); return value; } } : {}),
    ...(!withoutCredentials ? { extraSecretValues: input.extraSecretValues ?? [PLANTED_CREDENTIALS.application] } : {}),
    onDiagnostic: (diagnostic) => { callbacks.push(diagnostic); return input.onDiagnostic?.(diagnostic); },
    stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); return input.onStderr?.(chunk); },
    ...(input.sessionHome === undefined ? {} : { sessionHome: input.sessionHome }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.limits === undefined ? {} : { limits: input.limits }),
    spawn() {
      const respond = createCodexScriptResponder({ turnsByPrompt: input.turnsByPrompt ?? {} }, createCodexScriptState());
      let write: (message: CodexAppServerInboundMessage) => void = () => undefined;
      const codex = createScriptedCodexProcess([], (message) => {
        for (const acknowledged of listeners) acknowledged();
        const answer = 'id' in message && 'method' in message ? answers[message.method] : undefined;
        const reacted = input.react?.(message, codex);
        for (const reply of reacted ?? (answer && 'id' in message && 'method' in message ? [answer(message, workingDirectory)] : respond(message))) write(reply);
      });
      write = writer(codex, input.split === true);
      processes.push(codex);
      return codex.process;
    },
  });
  const instanceId = parseAgentInstanceId('codex-planting');
  const definition = {
    providerKey: parseAgentProviderKey('codex'),
    instanceId,
    driverConfiguration: {
      binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory,
      credentials: input.harnessLogin || withoutCredentials ? 'harness-login' : { apiKey: PLANTED_CREDENTIALS.apiKey },
      ...(input.inheritEnvironment ? {} : { env: {
        PATH: '/usr/bin:/bin', HOME: workingDirectory, ...(withoutCredentials ? ORDINARY_ENV : PLANTED_ENV), ...input.env,
      } }),
    },
  };
  try {
    return await withCodexHostInputs(() => use(driver, definition, { workingDirectory, callbacks, processes, stderr, acknowledgements }));
  } finally {
    await rm(workingDirectory, { recursive: true, force: true });
  }
}
