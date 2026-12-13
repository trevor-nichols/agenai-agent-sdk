// ------------------------------------------------------------------------------------------------
//                read.ts - Independent Grok Build native environment reads
// ------------------------------------------------------------------------------------------------

import { ZodError } from 'zod/v4';

import type { AgentEnvironmentReason } from '@agen-ai/agent-protocol';

import {
  GrokBuildNativeParseError,
  parseGrokBuildNativeMcpServers,
  parseGrokBuildNativePlugins,
  parseGrokBuildNativeSkills,
  type GrokBuildNativeMcpServer,
  type GrokBuildNativePlugin,
  type GrokBuildNativeSkill,
} from './native.js';

export type GrokBuildNativeObservationResult<Value> =
  | Readonly<{ kind: 'available'; value: Value; reasons: readonly [] }>
  | Readonly<{ kind: 'unavailable'; reasons: readonly [AgentEnvironmentReason, ...AgentEnvironmentReason[]] }>;

export interface GrokBuildNativeEnvironmentRead {
  readonly skills: GrokBuildNativeObservationResult<readonly GrokBuildNativeSkill[]>;
  readonly plugins: GrokBuildNativeObservationResult<readonly GrokBuildNativePlugin[]>;
  readonly mcpServers: GrokBuildNativeObservationResult<readonly GrokBuildNativeMcpServer[]>;
}

/**
 * The adapter supplies these control methods from the already materialized
 * Grok session.  They remain provider-specific and are not a generic scanner
 * or a fallback to a filesystem/configuration API.
 */
export interface GrokBuildEnvironmentTransport {
  readonly listSkills: (input: { readonly cwd: string; readonly signal: AbortSignal }) => Promise<unknown>;
  readonly listPlugins: (input: { readonly sessionId: string; readonly signal: AbortSignal }) => Promise<unknown>;
  readonly listMcpServers: (input: { readonly sessionId: string; readonly signal: AbortSignal }) => Promise<unknown>;
}

function classifyNativeObservationError(error: unknown): AgentEnvironmentReason {
  if (error instanceof GrokBuildNativeParseError) return error.reason;
  if (error instanceof RangeError) return 'capacity_exceeded';
  if (error instanceof ZodError) {
    return error.issues.some((issue) => issue.code === 'too_big')
      ? 'capacity_exceeded'
      : 'native_ambiguity';
  }
  // Bounded canonical preflight rejects accessors, cycles, unsupported values,
  // and non-plain objects as malformed provider observations.
  if (error instanceof TypeError) return 'native_ambiguity';
  return 'transient_failure';
}

/**
 * Wrap one native route without abandoning its promise on cancellation.  The
 * caller joins all wrappers below before surfacing the abort. The transport
 * retires a control process when an already-dispatched request is cancelled;
 * the native extension protocol has no per-request cancellation method.
 */
async function observe<Input, Value>(input: {
  readonly signal: AbortSignal;
  readonly read: () => Input | PromiseLike<Input>;
  readonly parse: (value: Input) => Value;
  readonly validate?: (value: Value) => void;
  /** The caller has already invoked this native getter. */
  readonly readStarted?: boolean;
}): Promise<GrokBuildNativeObservationResult<Value>> {
  const { signal } = input;
  let value: Input;
  try {
    if (input.readStarted !== true) signal.throwIfAborted();
    value = await input.read();
    signal.throwIfAborted();
  } catch {
    signal.throwIfAborted();
    return { kind: 'unavailable', reasons: ['transient_failure'] };
  }

  try {
    const parsed = input.parse(value);
    input.validate?.(parsed);
    signal.throwIfAborted();
    return { kind: 'available', value: parsed, reasons: [] };
  } catch (error) {
    signal.throwIfAborted();
    return { kind: 'unavailable', reasons: [classifyNativeObservationError(error)] };
  }
}

function settledObservation<Value>(
  entry: PromiseSettledResult<GrokBuildNativeObservationResult<Value>>,
): GrokBuildNativeObservationResult<Value> {
  if (entry.status === 'rejected') throw entry.reason;
  return entry.value;
}

/**
 * Read the three Grok Build control routes.  The skills route is
 * CWD-scoped; plugin and MCP routes are session-scoped.  A successful empty
 * skills response is retained as an explicit ambiguity because the qualified
 * native implementation can return an empty list after its reload timeout.
 */
export async function readGrokBuildNativeEnvironment(input: {
  readonly transport: GrokBuildEnvironmentTransport;
  readonly cwd: string;
  /** Without a Grok session, Grok's session-scoped plugin and MCP lists are not read. */
  readonly sessionId: string | null;
  /** The caller judges an empty list itself, after adding the skills Grok reports only as commands. */
  readonly acceptEmptySkills?: boolean;
  readonly signal: AbortSignal;
  readonly onProviderExecutionStarted?: () => void;
}): Promise<GrokBuildNativeEnvironmentRead> {
  const { transport, cwd, sessionId, signal } = input;
  signal.throwIfAborted();

  // The receipt is adjacent to the first delegated getter and remains outside
  // recoverable per-domain failures.  A receipt or predelegate abort therefore
  // preserves its original error identity and starts no native call.
  input.onProviderExecutionStarted?.();
  signal.throwIfAborted();

  // Invoke the first getter outside observe(): a synchronous transport or
  // lifecycle error is a predelegation failure and must retain its identity.
  const skillsPromise = transport.listSkills({ cwd, signal });
  const skills = observe({
    signal,
    read: () => skillsPromise,
    readStarted: true,
    parse: parseGrokBuildNativeSkills,
    validate: (value) => {
      if (value.length === 0 && input.acceptEmptySkills !== true) {
        throw new GrokBuildNativeParseError('native_ambiguity', 'skills_empty');
      }
    },
  });

  const sessionless = { kind: 'unavailable', reasons: ['missing_metadata'] } as const;
  const plugins = sessionId === null ? Promise.resolve(sessionless) : observe({
    signal,
    read: () => transport.listPlugins({ sessionId, signal }),
    parse: parseGrokBuildNativePlugins,
  });
  const mcpServers = sessionId === null ? Promise.resolve(sessionless) : observe({
    signal,
    read: () => transport.listMcpServers({ sessionId, signal }),
    parse: parseGrokBuildNativeMcpServers,
  });

  // Promise.allSettled is intentional: every started route must be joined even
  // after caller cancellation and while its transport retires the process.
  const settled = await Promise.allSettled([skills, plugins, mcpServers]);
  signal.throwIfAborted();

  return {
    skills: settledObservation(settled[0]!),
    plugins: settledObservation(settled[1]!),
    mcpServers: settledObservation(settled[2]!),
  };
}
