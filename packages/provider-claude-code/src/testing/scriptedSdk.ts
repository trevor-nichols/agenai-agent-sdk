// ------------------------------------------------------------------------------------------------
//                scriptedSdk.ts - A stand-in Claude Agent SDK replaying recorded sessions (E1)
// ------------------------------------------------------------------------------------------------
// Each `startup()` or `query()` takes the next recorded session. Recorded messages are delivered in
// order; recorded prompts call the provider's canUseTool, onElicitation and onUserDialog; a recorded
// user message or control call waits until the provider makes it. Recorded uuids and session ids are
// rewritten to the live ones, and everything the provider sent is kept in `received`. A recording that
// failed before Claude Code started fails `startup()`, as the real SDK does. Like the real SDK's Query,
// every method needs its receiver: an unbound call throws.

import { ScriptedClaudeSession, visibleOptions, type ClaudeCodeFixtureEvent, type ClaudeCodeSdkFixture, type ScriptedClaudeSdkReceived } from './scriptedSession.js';

export type { ClaudeCodeFixtureEvent, ClaudeCodeSdkFixture, ScriptedClaudeSdkReceived } from './scriptedSession.js';

/** A list consumed in order, or a selector; a selector may wait for the first prompt (`prompt` given). */
export type ScriptedClaudeSdkFixtures = readonly ClaudeCodeSdkFixture[]
  | ((options: Readonly<Record<string, unknown>>, prompt?: Readonly<Record<string, unknown>>) => ClaudeCodeSdkFixture | undefined);

type Prompt = AsyncIterable<Record<string, unknown>>;

class ScriptedClaudeQuery implements AsyncIterator<unknown> {
  readonly #session: ScriptedClaudeSession;
  constructor(session: ScriptedClaudeSession) { this.#session = session; }
  next(): Promise<IteratorResult<unknown>> { return this.#session.next(); }
  async return(): Promise<IteratorResult<unknown>> { this.#session.stop(); return { value: undefined, done: true }; }
  async throw(error: unknown): Promise<IteratorResult<unknown>> { this.#session.stop(); throw error; }
  [Symbol.asyncIterator](): this { return this; }
  initializationResult(): Promise<unknown> { return this.#session.read('initializationResult'); }
  /** As in SDK 0.3.328: the initialization result's own (cached) model list. */
  async supportedModels(): Promise<unknown> {
    await this.#session.read('supportedModels');
    return ((await this.#session.read('initializationResult')) as { models?: unknown }).models ?? [];
  }
  supportedCommands(): Promise<unknown> { return this.#session.read('supportedCommands'); }
  supportedAgents(): Promise<unknown> { return this.#session.read('supportedAgents'); }
  mcpServerStatus(): Promise<unknown> { return this.#session.read('mcpServerStatus'); }
  getSettings(): Promise<unknown> { return this.#session.read('getSettings'); }
  accountInfo(): Promise<unknown> { return this.#session.read('accountInfo'); }
  getContextUsage(...args: unknown[]): Promise<unknown> { return this.#session.read('contextUsage', args); }
  usage(...args: unknown[]): Promise<unknown> { return this.#session.read('usage', args); }
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(...args: unknown[]): Promise<unknown> { return this.#session.read('usage', args); }
  interrupt(...args: unknown[]): Promise<unknown> { return this.#session.control('interrupt', args, { still_queued: [] }); }
  setPermissionMode(...args: unknown[]): Promise<unknown> { return this.#session.control('setPermissionMode', args); }
  setModel(...args: unknown[]): Promise<unknown> { return this.#session.control('setModel', args); }
  applyFlagSettings(...args: unknown[]): Promise<unknown> { return this.#session.control('applyFlagSettings', args); }
  stopTask(...args: unknown[]): Promise<unknown> { return this.#session.control('stopTask', args); }
  cancelAsyncMessage(...args: unknown[]): Promise<unknown> { return this.#session.control('cancelAsyncMessage', args, true); }
  close(): void { this.#session.close(); }
}

class ScriptedWarmQuery {
  readonly #open: (prompt: Prompt) => ScriptedClaudeQuery;
  #used = false;
  constructor(open: (prompt: Prompt) => ScriptedClaudeQuery) { this.#open = open; }
  query(prompt: Prompt): ScriptedClaudeQuery {
    if (this.#used) throw new Error('A warm query starts one query.');
    this.#used = true;
    return this.#open(prompt);
  }
  close(): void { this.#used = true; }
}

class ScriptedClaudeAgentSdk {
  readonly version: string;
  readonly received: ScriptedClaudeSdkReceived = {
    options: [], starts: [], userMessages: [], permissionReplies: [], elicitationReplies: [], dialogReplies: [], controls: [], delivered: [], pulled: [],
  };
  readonly #remaining: ClaudeCodeSdkFixture[];
  readonly #select: Exclude<ScriptedClaudeSdkFixtures, readonly ClaudeCodeSdkFixture[]> | undefined;
  readonly #reads: readonly ClaudeCodeFixtureEvent[];
  readonly #holdReads: ScriptedReadGate | undefined;
  readonly #onDelivered: ((index: number) => void) | undefined;

  constructor(fixtures: ScriptedClaudeSdkFixtures, version: string, reads: readonly ClaudeCodeFixtureEvent[], holdReads?: ScriptedReadGate,
    onDelivered?: (index: number) => void) {
    this.version = version;
    this.#reads = reads;
    this.#holdReads = holdReads;
    this.#onDelivered = onDelivered;
    this.#remaining = typeof fixtures === 'function' ? [] : [...fixtures];
    this.#select = typeof fixtures === 'function' ? fixtures : undefined;
  }

  remaining(): number { return this.#remaining.length; }

  query(params: { prompt: Prompt; options: Record<string, unknown> }): ScriptedClaudeQuery { return this.#run(params.prompt, params.options); }

  async startup(params: { options: Record<string, unknown> }): Promise<ScriptedWarmQuery> {
    this.received.starts.push(visibleOptions(params.options));
    const failure = this.#remaining[0]?.events.find((event) => event.kind !== 'options');
    if (failure?.kind === 'error' && failure.phase === 'start') {
      this.#remaining.shift();
      this.received.options.push(visibleOptions(params.options));
      throw Object.assign(new Error(String(failure.message)), { name: String(failure.name ?? 'Error') });
    }
    return new ScriptedWarmQuery((prompt) => this.#run(prompt, params.options));
  }

  #run(prompt: Prompt, options: Record<string, unknown>): ScriptedClaudeQuery {
    const fixture = this.#select ? this.#select(options) : this.#remaining.shift();
    if (!fixture && !this.#select) throw new Error('The scripted Claude Agent SDK has no recorded session left.');
    const select = this.#select;
    return new ScriptedClaudeQuery(new ScriptedClaudeSession({
      prompt, options, received: this.received, fixture, reads: this.#reads, ...(this.#holdReads ? { holdReads: this.#holdReads } : {}),
      ...(this.#onDelivered ? { onDelivered: this.#onDelivered } : {}),
      ...(fixture === undefined && select ? { selectOnPrompt: (first: Record<string, unknown>) => select(options, first) } : {}),
    }));
  }
}

/** A read Claude Code answers only once the promise this returns for its action resolves (undefined: at once). */
export type ScriptedReadGate = (action: string) => Promise<void> | undefined;

/**
 * `reads`: recorded `client_result` events answered when a session's recording has none, or has not been chosen yet; `holdReads`:
 * reads and control replies (by action) that wait, as a slow Claude Code would; `onDelivered`: called as each recorded event is
 * delivered, before the provider sees it.
 */
export function createScriptedClaudeSdk(fixtures: ScriptedClaudeSdkFixtures, input: { readonly version?: string;
  readonly reads?: readonly ClaudeCodeFixtureEvent[]; readonly holdReads?: ScriptedReadGate; readonly onDelivered?: (index: number) => void } = {}): ScriptedClaudeSdk {
  return new ScriptedClaudeAgentSdk(fixtures, input.version ?? '0.3.328', input.reads ?? [], input.holdReads, input.onDelivered);
}

export type ScriptedClaudeSdk = ScriptedClaudeAgentSdk;
