// ------------------------------------------------------------------------------------------------
//                realPeer.ts - The public driver over the real Claude Agent SDK and a scripted `claude` peer
// ------------------------------------------------------------------------------------------------
// The SDK reads the peer's stdout into its own decoded queue whatever the provider does, so these runs
// show what a paused application reader, a withheld reply or a close does to frames already written.

import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

import { parseAgentInstanceId, parseAgentSessionId, type AgentEvent } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { writeScriptedClaudeCodeExecutable, type ScriptedClaudeCodeExecutableBehavior } from '@agen-ai/provider-claude-code/testing';

import { sessionConfiguration, temporaryDirectory } from './harness.js';
import { TEST_CREDENTIALS } from './testRoute.js';

export type ScriptedClaudeCodePeer = NonNullable<ScriptedClaudeCodeExecutableBehavior['peer']>;
export type ScriptedClaudeCodePeerStep = ScriptedClaudeCodePeer['steps'][number];

/** The recorded session id the peer rewrites to the live one. */
export const PEER_SESSION = '00000000-0000-4000-8000-00000000a000';

/** Claude Code 2.1.328's initialize answer; the peer adds `mcp_servers_applied` itself when the request carries external servers. */
export const INITIALIZE = { type: 'control_response', response: { subtype: 'success', request_id: 'recorded-initialize-0', response: {
  commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {},
  current_permission_mode: 'default', claude_code_version: '2.1.328' } } };

export const peerUuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

/** The scripted peer's traffic log, complete lines only: the peer appends one line per entry and may be writing the last one now. */
export async function readTraffic<Entry = { pid: number; in?: string; out?: unknown; line?: string; recorded?: string }>(path: string): Promise<Entry[]> {
  const text = await readFile(path, 'utf8');
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Entry);
}

export const notice = (index: number) => ({ type: 'system', subtype: 'informational', content: `notice ${index}`,
  session_id: PEER_SESSION, uuid: peerUuid(10_000 + index) });

/** The control requests of `subtype` the provider wrote, as the peer read them. */
export const controlsIn = (traffic: readonly { in?: string }[], subtype: string) => traffic.flatMap((entry) => {
  const frame = entry.in ? JSON.parse(entry.in) as { type?: string; request?: { subtype?: string } & Record<string, unknown> } : undefined;
  return frame?.type === 'control_request' && frame.request?.subtype === subtype ? [frame.request] : [];
});

/** The peer's answers to the control requests of `subtype`, as it wrote them. */
export const repliesOut = (traffic: readonly { out?: unknown; line?: string }[], subtype: string) => traffic.flatMap((entry) =>
  typeof entry.out === 'string' && entry.out.startsWith(`response:${subtype}:`) && entry.line
    ? [JSON.parse(entry.line) as { response: { subtype: string; request_id: string; response?: Record<string, unknown> } }] : []);

export const userFramesIn = (traffic: readonly { in?: string }[]) =>
  traffic.filter((entry) => entry.in && (JSON.parse(entry.in) as { type?: string }).type === 'user');

/** `direct` materializes the driver without the registry, whose close stops the application's reader at once. A test's `env` joins the peer's. */
export async function openRealPeer(t: Parameters<typeof temporaryDirectory>[0], peer: ScriptedClaudeCodePeer,
  { env, ...options }: Partial<ClaudeCodeProviderOptions> = {}, direct = false) {
  const directory = await temporaryDirectory(t);
  const executable = await writeScriptedClaudeCodeExecutable(directory, { peer });
  const driver = createClaudeCodeProviderDriver({ pathToClaudeCodeExecutable: executable.path, credentials: TEST_CREDENTIALS,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...executable.environment, ...env }, ...options });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-real-peer'), driverConfiguration: {} };
  const instance = direct ? await driver.materialize(definition) : await (async () => {
    const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
    t.after(() => registry.dispose());
    return registry.requireInstance(definition.instanceId);
  })();
  if (direct) t.after(async () => instance.dispose());
  const traffic = () => readTraffic<{ pid: number; in?: string; out?: unknown; line?: string }>(executable.traffic);
  const pids = async () => [...new Set((await traffic()).map((entry) => entry.pid))];
  const session = (id = 'claude-real-peer-session', workingDirectory = directory) => instance.adapter.createSession({ sessionId: parseAgentSessionId(id), workingDirectory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined } as never);
  return { instance, directory, traffic, pids, session };
}

/** Resolves once `ready` holds, polling; rejects after `ms`. */
export async function until(ready: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error('the condition never held');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export const settlesWithin = async <Result>(ms: number, work: Result | Promise<Result>) => {
  const started = Date.now();
  const outcome = await Promise.race([Promise.resolve(work).then(() => 'resolved' as const, () => 'rejected' as const),
    new Promise<'pending'>((resolve) => setTimeout(resolve, ms, 'pending'))]);
  return { outcome, elapsed: Date.now() - started };
};

/** Every remaining event of a reader. */
export async function drain(reader: AsyncIterator<AgentProviderOutput>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for (let next = await reader.next(); !next.done; next = await reader.next()) if (next.value.kind === 'event') events.push(next.value.event);
  return events;
}

export const noticeTexts = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'runtime.warning'
  && (event.payload as { code: string }).code === 'claude_code_informational').map((event) => (event.payload as { message: string }).message);
