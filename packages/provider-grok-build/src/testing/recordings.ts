// ------------------------------------------------------------------------------------------------
//                recordings.ts - Sanitized Grok Build ACP traffic - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import type { StartGrokBuildProcessInput } from '../node/nativeProcess.js';

export type GrokBuildJson = null | boolean | number | string | GrokBuildJson[] | { [key: string]: GrokBuildJson };
type Json = GrokBuildJson;
type RecordedMethod = Readonly<{ method: string; params: Json; [key: string]: Json }>;

export interface GrokBuildPeerMessage {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Json;
  readonly result?: Json;
  readonly error?: Json;
}

/** One recorded step: an agent notification, a reverse request answered by the provider, or the prompt response. */
export type GrokBuildRecordedStep =
  | Readonly<{ notify: RecordedMethod }>
  | Readonly<{ request: RecordedMethod }>
  | Readonly<{ answer: Json }>
  | Readonly<{ response: Json }>;

export interface GrokBuildPeerTurn {
  readonly prompt: GrokBuildPeerMessage;
  readonly promptId: string;
  readonly notify: (method: string, params: Json, envelope?: Readonly<Record<string, Json>>) => void;
  /** Synthetic requests emit Grok's acknowledgement by default. Recordings supply their own. */
  readonly request: (
    method: string,
    params: Json,
    options?: Readonly<{ acknowledge?: boolean; id?: string | number; envelope?: Readonly<Record<string, Json>> }>,
  ) => Promise<GrokBuildPeerMessage>;
  /** Writes a response with this id, whether or not the provider sent a request with it. */
  readonly respond: (id: number | string, result: Json) => void;
}

export interface GrokBuildPeerScript {
  /** A function receives the recorded initialize as this launch's credentials make Grok advertise it. */
  readonly initialize?: Json | ((recorded: Record<string, Json>) => Json);
  readonly sessionNew?: Json;
  readonly sessionLoad?: Json;
  readonly freshSessionIds?: boolean;
  /** Injected delivery order for the native setter notifications. */
  readonly configNotificationsAfterReply?: boolean;
  /** Injected inconsistency: announce a model refresh without changing the peer's catalog. */
  readonly injectStaleModelsOnRefresh?: boolean;
  /** Injects a JSON-RPC refusal before the default handler runs. */
  readonly requestError?: (message: GrokBuildPeerMessage) => number | undefined;
  readonly onPrompt?: (turn: GrokBuildPeerTurn) => Promise<Json>;
  readonly onCancel?: (params: Json) => void;
  /** A defined result answers the request; `notify` writes before that answer. */
  readonly onRequest?: (
    message: GrokBuildPeerMessage,
    notify: (method: string, params: Json) => void,
    reverseRequest: GrokBuildPeerTurn['request'],
  ) => Json | undefined | Promise<Json | undefined>;
  /** Answers `authenticate` for this launch; a thrown error becomes Grok's JSON-RPC error. */
  readonly authenticate?: (params: Json, launch: StartGrokBuildProcessInput) => Promise<Json>;
  /** Sent as `available_commands_update` after each session/new and session/load, as Grok does. */
  readonly commands?: Json[];
}

const FIXTURES = new URL('../../fixtures/', import.meta.url);

export function readGrokBuildFixture<T = Record<string, Json>>(path: string, workspace = '/fixture/workspace'): T {
  if (!/^(?:v1\.0\.(?:77|88|89)|account-quota)\/[a-z-]+\.json$/.test(path)) throw new TypeError('Invalid Grok Build recording path.');
  const text = readFileSync(new URL(path, FIXTURES), 'utf8')
    .replaceAll('{{WORKSPACE}}', workspace)
    .replaceAll('{{WORKSPACE_KEY}}', encodeURIComponent(workspace))
    .replaceAll('{{GROK_HOME}}', '/fixture/.grok');
  return JSON.parse(text) as T;
}

/** One ACP select config option at a value, as Grok reports `model` and `reasoning_effort`. */
export function grokBuildConfigOption(id: string, currentValue: string): Json {
  return { id, name: id, type: 'select', currentValue, options: [{ value: currentValue, name: currentValue }] };
}

export const GROK_BUILD_RECORDED_INITIALIZE = () => readGrokBuildFixture<{ initialize: Json; sessionNew: Json }>(
  'v1.0.88/initialize-and-session.json',
);

/** Replays recorded agent traffic for this prompt, rewriting the recorded session and prompt ids to this session's. */
export async function replayGrokBuildTurn(
  turn: GrokBuildPeerTurn,
  steps: readonly GrokBuildRecordedStep[],
  onAnswer?: (request: Extract<GrokBuildRecordedStep, { request: unknown }>['request'], message: GrokBuildPeerMessage) => void,
): Promise<Json> {
  const response = steps.find((step): step is Extract<GrokBuildRecordedStep, { response: Json }> => 'response' in step);
  const meta = (response?.response as { _meta?: { promptId?: string; sessionId?: string } } | undefined)?._meta ?? {};
  const sessionId = String((turn.prompt.params as { sessionId?: string } | undefined)?.sessionId ?? '');
  const replacements = [[meta.promptId, turn.promptId], [meta.sessionId, sessionId]]
    .filter((pair): pair is [string, string] => typeof pair[0] === 'string' && pair[0].length > 0);
  const rewrite = (value: Json): Json => JSON.parse(replacements.reduce(
    (text, [recorded, actual]) => text.replaceAll(recorded, actual), JSON.stringify(value),
  )) as Json;
  for (const step of steps) {
    if ('notify' in step) {
      const { method, params, ...envelope } = rewrite(step.notify) as RecordedMethod;
      turn.notify(method, params, envelope);
    } else if ('request' in step) {
      const request = rewrite(step.request) as RecordedMethod;
      const { method, params, ...envelope } = request;
      const answer = await turn.request(method, params, { acknowledge: false, envelope });
      onAnswer?.(request, answer);
    }
    else if ('response' in step) return rewrite(step.response);
  }
  throw new Error('The recorded turn has no prompt response.');
}
