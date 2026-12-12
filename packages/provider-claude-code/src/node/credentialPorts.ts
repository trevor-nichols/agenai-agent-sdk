// ------------------------------------------------------------------------------------------------
//                credentialPorts.ts - Every instance and session port inside the guard (checklist 6)
// ------------------------------------------------------------------------------------------------
// Each port call, including methods added later, runs inside `run` (the instance's credential guard and
// display policy), so nothing fails open outside that context. This is the public boundary: results,
// resolved values, iterator outputs (a turn's events included) and callback arguments are converted here
// (credentialData.ts), fitted text with whole credentials learned since and any other text-bearing string
// as the raw value it is (protocol values, identifiers and field names are never altered); errors are
// replaced; accessor properties stay live, so a session's binding follows Claude's conversation.

import { claudeCodePublishedMark } from './credentialData.js';
import {
  claudeCodePublication, claudeCodePublishedField, withClaudeCodeCredentials, type ClaudeCodeCredentialGuard, type ClaudeCodeDraft,
} from './credentials.js';
import { isClaudeCodeFitted } from './fit.js';

type Run = <Result>(operation: () => Result) => Result;

export function protectClaudeCodePorts<Value>(guard: ClaudeCodeCredentialGuard | undefined, value: Value, run: Run): Value {
  const inContext: Run = (operation) => run(() => withClaudeCodeCredentials(guard, operation));
  const replace = <Entry>(entry: Entry): Entry => withClaudeCodeCredentials(guard, () => claudeCodePublication<Entry>(entry as ClaudeCodeDraft<Entry>));
  const failure = (error: unknown): never => { throw guard ? guard.protectError(error) : error; };
  const record = (candidate: object) => [Object.prototype, null].includes(Object.getPrototypeOf(candidate));

  function callback(fn: (...args: unknown[]) => unknown) {
    return function (this: unknown, ...args: unknown[]) { return Reflect.apply(fn, this, replace(args)); };
  }
  function input(entry: unknown): unknown {
    if (typeof entry === 'function') return callback(entry as (...args: unknown[]) => unknown);
    if (entry === null || typeof entry !== 'object' || !record(entry)) return entry;
    const entries = Object.entries(entry);
    if (!entries.some(([, item]) => typeof item === 'function')) return entry;
    return Object.fromEntries(entries.map(([key, item]) => [key, typeof item === 'function' ? callback(item as never) : item]));
  }
  function expose(output: unknown, key = ''): unknown {
    if (typeof output === 'function') {
      return function (this: unknown, ...args: unknown[]) {
        try { return expose(inContext(() => Reflect.apply(output, this, args.map(input)))); } catch (error) { return failure(error); }
      };
    }
    if (output instanceof Promise) return output.then((resolved) => expose(resolved), failure);
    if (typeof output === 'string' || isClaudeCodeFitted(output)) {
      return withClaudeCodeCredentials(guard, () => claudeCodePublishedField(output, key || undefined));
    }
    if (output === null || typeof output !== 'object') return output;
    const iterable = output as Partial<AsyncIterable<unknown>>;
    if (typeof iterable[Symbol.asyncIterator] === 'function') return {
      [Symbol.asyncIterator]() {
        const reader = inContext(() => iterable[Symbol.asyncIterator]!());
        const read = (action: () => unknown) => Promise.resolve().then(() => inContext(action)).then((next) => expose(next), failure);
        return {
          next: () => read(() => reader.next()),
          ...(reader.return ? { return: (result: unknown) => read(() => reader.return!(result)) } : {}), ...(reader.throw ? { throw: (error: unknown) => read(() => reader.throw!(error)) } : {}),
        };
      },
    };
    if (Array.isArray(output)) return output.map((entry) => expose(entry, key));
    // Published output (an event, a readiness result) and anything that is not a plain record go through the converter whole.
    if (!record(output) || claudeCodePublishedMark(output)) return replace(output);
    const exposed = {};
    // Field names are protocol values: never altered.
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(output))) {
      if (descriptor.get) {
        const get = descriptor.get;
        Object.defineProperty(exposed, name, { enumerable: descriptor.enumerable ?? true, get: () => expose(get.call(output), name) });
      } else {
        Object.defineProperty(exposed, name, { enumerable: descriptor.enumerable ?? true, value: expose(descriptor.value, name) });
      }
    }
    return Object.freeze(exposed);
  }
  return expose(value) as Value;
}
