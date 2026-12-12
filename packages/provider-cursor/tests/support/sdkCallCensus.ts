// ------------------------------------------------------------------------------------------------
//                sdkCallCensus.ts - Every call the provider makes into a Cursor SDK port, judged as it is made
// ------------------------------------------------------------------------------------------------
// The run-time half of the sent-call census (`sentCalls.test.ts` is the static half): a recording
// double around the port a test hands the provider. Each member the provider calls, however it
// reached it (`as any`, a structural alias, a computed key, `Reflect`, `Object.values`), is judged
// from the call's own stack: a write must be made inside `native.dispatch`. A test double calling the port it wraps is not the
// provider's call. A violation fails the test file at exit.

import type { CursorSdkModule } from '../../src/node/index.js';

const writes = new Set(['Agent.create', 'Agent.resume', 'Agent.archive', 'Agent.unarchive', 'Agent.delete', 'agent.reload',
  'agent.summarize', 'run.cancel', 'run.steer', 'auth.login', 'auth.logout', 'agent.send', 'agent.close', 'agent.[Symbol.asyncDispose]']);
const provider = /[/\\]src[/\\]node[/\\]/u;
const inNative = (name: string) => new RegExp(`\\b${name} \\(.*[/\\\\]src[/\\\\]node[/\\\\]native\\.ts:`, 'u');

// The census's judgement of one call from its stack (each frame below the double's own).
export function cursorSdkCallViolation(member: string, frames: readonly string[]): string | undefined {
  const caller = frames[0] ?? '';
  if (!provider.test(caller)) return undefined;
  if (writes.has(member) && !frames.some((frame) => inNative('dispatch').test(frame))) return `${member} outside the primitive at ${caller.trim()}`;
  return undefined;
}

const violations: string[] = [];
process.on('exit', () => {
  if (!violations.length) return;
  process.stderr.write(`sent-call census: ${violations.length} SDK call(s) outside the primitive\n${violations.map((entry) => `  ${entry}`).join('\n')}\n`);
  process.exitCode = 1;
});

function judge(member: string) {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 200;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  // Drop the error line, this function and the double's own wrapper.
  const violation = cursorSdkCallViolation(member, stack.split('\n').slice(3));
  if (violation) violations.push(violation);
}

const label = (owner: string, key: string | symbol) => `${owner}.${typeof key === 'symbol' ? `[${key.description}]` : key}`;
type Wrap = (value: unknown) => unknown;
const later = (value: unknown, wrap: Wrap) => value instanceof Promise ? value.then(wrap) : wrap(value);

// Wraps an SDK object so each method the provider calls is judged, and the objects its calls
// return (an agent, a run, a page of runs) are wrapped in turn.
function census<T extends object>(target: T, owner: string, results: Readonly<Record<string, Wrap>> = {}): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value: unknown = Reflect.get(object, key, receiver);
      if (typeof value !== 'function') return value;
      const member = label(owner, key);
      return function (this: unknown, ...args: unknown[]) {
        judge(member);
        const returned: unknown = Reflect.apply(value as (...values: unknown[]) => unknown, this === receiver || this === undefined ? object : this, args);
        const wrap = typeof key === 'string' ? results[key] : undefined;
        return wrap ? later(returned, wrap) : returned;
      };
    },
  });
}

const run = (value: unknown) => value && typeof value === 'object' ? census(value, 'run') : value;
const agent = (value: unknown) => value && typeof value === 'object' ? census(value, 'agent', { send: run, summarize: run }) : value;
const page = (value: unknown) => {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { items?: unknown }).items)) return value;
  return { ...value, items: (value as { items: unknown[] }).items.map(run) };
};

/** The port, with every call the provider makes into it judged by the run-time census. */
export function cursorSdkCallCensus(port: CursorSdkModule): CursorSdkModule {
  return {
    ...port,
    Agent: census(port.Agent, 'Agent', { create: agent, resume: agent, listRuns: page }),
    Cursor: { ...port.Cursor, ...(port.Cursor.auth ? { auth: census(port.Cursor.auth, 'auth') } : {}), models: census(port.Cursor.models, 'models') },
  };
}
