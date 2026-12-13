// ------------------------------------------------------------------------------------------------
//                liveSmoke.ts - One paid live session per authentication route: tools, a prompt, a subagent, a resume (E7, D17)
// ------------------------------------------------------------------------------------------------
// Shared by the API-key smoke (`test:live`, under the home guard) and the owner's-login smoke
// (`test:live:owner`, outside it). Claude Code starts as the provider finds it, or from
// AGEN_AI_CLAUDE_CODE_EXECUTABLE.

import assert from 'node:assert/strict';

import {
  parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId,
  type AgentEvent, type AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentCleanupOutcome, type MaybePromise } from '@agen-ai/agent-runtime';
import { CLAUDE_CODE_PROVIDER_DESCRIPTION } from '@agen-ai/provider-claude-code';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { assertLiveDependentOptions } from '../support/liveDependentOptions.js';

export const settings = readLiveSmokeSettings('claude_code', { apiKeyVariables: CLAUDE_CODE_PROVIDER_DESCRIPTION.authentication.apiKey });
export type LiveRoute = 'api-key' | 'harness-login';
const requested = process.env.AGEN_AI_LIVE_SMOKE_CREDENTIALS?.trim();

/** Why a route does not run, or undefined when it does. */
export function skipped(route: LiveRoute): string | undefined {
  if (!settings.enabled) return settings.reason;
  if (settings.credentials !== 'both' && settings.credentials !== route) return 'Outside AGEN_AI_LIVE_SMOKE_CREDENTIALS.';
  if (route === 'harness-login' && requested !== 'harness-login' && requested !== 'both') {
    return 'The logged-in route uses the owner\'s own Claude Code login: it runs only with the owner\'s approval, through AGEN_AI_LIVE_SMOKE_CREDENTIALS=harness-login or both.';
  }
  return undefined;
}

const PROMPT = [
  'Do these steps with your tools, briefly:',
  '1) Run `touch live-smoke.txt` with Bash.',
  '2) Create live-notes.txt containing exactly `live` with Write.',
  '3) Use the Agent tool (subagent_type general-purpose) to run `ls` with Bash and report the file names.',
  'Then reply with the word done.',
].join('\n');

export function inheritedWithoutKey(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string' && entry[0] !== 'ANTHROPIC_API_KEY'));
}

/** Every event of the run, where a cleanup finds the session ids it created. */
export const runEvents: AgentEvent[] = [];

type Instance = ReturnType<Awaited<ReturnType<typeof createAgentProviderRegistry>>['requireInstance']>;
type Session = Awaited<ReturnType<Instance['adapter']['createSession']>>;
export type LiveCleanup = () => MaybePromise<AgentCleanupOutcome | void>;

export async function cleanLiveSmoke(cleanup: LiveCleanup[]): Promise<void> {
  const receipts = [];
  for (const step of cleanup.reverse()) receipts.push(await step());
  assert.ok(receipts.every((receipt) => receipt === undefined), 'Claude Code cleanup completed.');
}

async function turn(session: Session, turnId: string, text: string) {
  const events: AgentEvent[] = [];
  const execution = session.startTurn({ turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text }] });
  const answers: Promise<unknown>[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    events.push(output.event);
    runEvents.push(output.event);
    if (output.event.type !== 'request.opened') continue;
    const request = output.event.payload.request;
    const resolution: AgentRequestResolution = request.requestKind === 'approval'
      ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected',
        optionId: request.options.find((option) => option.optionId === 'allow-once' || option.optionId === 'approve')!.optionId }
      : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' };
    answers.push(execution.resolveRequest({ resolution }));
  }
  await Promise.all(answers);
  return events;
}

/**
 * Readiness, a turn with Claude's own tools and a permission prompt, close, and a resumed turn. `cleanup` is the test's one
 * after-hook, run last-first, so each session's close and then the registry's disposal (added once they exist) come before the
 * test's own steps on every exit: disposing the instance leaves an open session's Claude Code running. Undefined when the
 * logged-in route finds Claude Code signed out.
 */
export async function runLiveSmoke(input: {
  readonly route: LiveRoute;
  readonly options: ClaudeCodeProviderOptions;
  readonly workspace: string;
  readonly cleanup: LiveCleanup[];
  readonly diagnostic: (message: string) => void;
  readonly onOpened?: (binding: () => unknown) => void;
}): Promise<{ readonly binding: () => unknown; readonly dispose: () => Promise<AgentCleanupOutcome> } | undefined> {
  const { route, workspace } = input;
  const driver = createClaudeCodeProviderDriver({ ...input.options, ...(settings.enabled && settings.binaryPath
    ? { pathToClaudeCodeExecutable: settings.binaryPath } : {}), clientApp: 'agen-ai-live-smoke/0' });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId(`claude-live-${route}`), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  input.cleanup.push(() => registry.dispose());
  const instance = registry.requireInstance(definition.instanceId);
  let created: unknown;
  const binding = () => created;
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId(`claude-live-${route}`), workingDirectory: workspace,
    configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('live-1'), catalogRevision: 1, selections: [] },
    onBindingCreated: (value) => { created = value; },
  });
  input.cleanup.push(() => session.close({ reason: 'shutdown' }));
  input.onOpened?.(binding);
  const readiness = await instance.checkReadiness();
  const authentication = (readiness.diagnostics.data as { authentication?: { state?: string; method?: string; planLabel?: string; apiKeySource?: string } })
    .authentication;
  if (route === 'harness-login' && readiness.status === 'missing_credentials') return undefined;
  assert.equal(readiness.status, 'ready');
  process.stdout.write(`readiness ${route}: ${JSON.stringify({ version: readiness.version, ...authentication })}\n`);
  if (session.configuration.kind === 'selectable') {
    const catalog = await session.configuration.listConfiguration();
    assertLiveDependentOptions(input, catalog);
    const model = catalog.fields.find((field) => field.key === 'model')!;
    const cheap = settings.enabled && settings.model ? settings.model : 'haiku';
    if (model.fieldKind === 'single_select' && model.options.some((option) => option.optionId === cheap)) {
      await session.configuration.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: catalog.revision,
        expectedFieldRevision: model.revision, value: { fieldKind: 'single_select', optionId: cheap } } });
    }
  }
  const first = await turn(session, 'live-1', PROMPT);
  const kinds = new Set(first.filter((event) => event.type === 'item.completed').map((event) => (event.payload as { itemKind: string }).itemKind));
  process.stdout.write(`turn ${route}: ${JSON.stringify({ kinds: [...kinds].sort(), requests: first.filter((event) => event.type === 'request.opened').length,
    nodes: first.filter((event) => event.type === 'collaboration.updated').length, outcome: (first.at(-1)!.payload as { outcome: string }).outcome })}\n`);
  assert.ok(kinds.has('command_execution'));
  assert.ok(kinds.has('file_change'));
  assert.ok(first.some((event) => event.type === 'request.opened'));
  assert.ok(first.some((event) => event.type === 'usage.observed'));
  assert.equal((first.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  assert.ok(await session.close({ reason: 'shutdown' }) === undefined, 'Claude Code session cleanup completed.');
  if (instance.adapter.resumption.kind === 'supported') {
    const resumed = await instance.adapter.resumption.resumeSession({
      sessionId: parseAgentSessionId(`claude-live-${route}-resumed`), workingDirectory: workspace,
      configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('live-2'), catalogRevision: 1, selections: [] },
      binding: binding() as never,
    });
    input.cleanup.push(() => resumed.close({ reason: 'shutdown' }));
    const second = await turn(resumed, 'live-2', 'Reply with the single word resumed.');
    assert.equal((second.at(-1)!.payload as { outcome: string }).outcome, 'completed');
    assert.ok(await resumed.close({ reason: 'shutdown' }) === undefined, 'Claude Code resumed session cleanup completed.');
  }
  return { binding, dispose: () => registry.dispose() };
}
