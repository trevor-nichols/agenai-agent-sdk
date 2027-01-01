// ------------------------------------------------------------------------------------------------
//                credentials.ts - Instance credential protection before public boundaries
// ------------------------------------------------------------------------------------------------

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import {
  AgentProviderSessionCleanupError, createAgentProviderSessionCleanupError, isAgentProviderSessionCleanupErrorFor,
  type AgentProviderAdapter, type AgentProviderCreateSessionInput,
} from '@agen-ai/agent-runtime';
import { GROK_BUILD_PROVIDER_KEY } from '../identity.js';

const storage = new AsyncLocalStorage<GrokBuildCredentialGuard | undefined>();
const REDACTED = '[REDACTED]';
export const GROK_BUILD_SIGN_IN_ENV_KEYS = ['XAI_API_KEY', 'GROK_AUTH_PROVIDER_COMMAND'] as const;
type GrokBuildPorts = { readonly adapter: Pick<AgentProviderAdapter, 'createSession'> };

export interface GrokBuildCredentialGuard {
  readonly register: (credential: string) => void;
  readonly aliasReference: (scope: string, native: string) => string;
  readonly redact: (text: string) => string;
  readonly redactData: <Value>(value: Value) => Value;
  readonly split: (text: string) => readonly [ready: string, retained: string];
  readonly verify: <Value>(value: Value) => Value;
  readonly protectError: (error: unknown) => unknown;
  readonly protectPorts: <Value extends GrokBuildPorts>(value: Value) => Value;
  readonly protectStderr: (callback: (chunk: Uint8Array) => void) => Readonly<{
    write: (chunk: Uint8Array) => void;
    finish: () => void;
  }>;
}

class GrokBuildPrivateCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrokBuildPrivateCredentialError';
  }
}

export function withGrokBuildCredentials<Value>(guard: GrokBuildCredentialGuard | undefined, operation: () => Value): Value {
  return storage.run(guard, operation);
}

export function grokBuildCredentialText(value: string): string {
  return storage.getStore()?.redact(value) ?? value;
}

export function splitGrokBuildCredentialText(value: string): readonly [string, string] {
  return storage.getStore()?.split(value) ?? [value, ''];
}

export function verifyGrokBuildCredentialPublication<Value>(value: Value): Value {
  return storage.getStore()?.verify(value) ?? value;
}

/** Own the alias at the public boundary while native routing continues to use the original identity. */
export function grokBuildReferenceId(scope: 'session' | 'tool' | 'request' | 'prompt' | 'workspace' | 'attempt', native: string): string {
  return storage.getStore()?.aliasReference(scope, native) ?? native;
}

function createRedactor(values: readonly string[]) {
  const ordered = [...values].sort((a, b) => b.length - a.length);
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = ordered.length ? new RegExp([...ordered, REDACTED].sort((a, b) => b.length - a.length).map(escape).join('|'), 'gu') : undefined;
  const redact = (text: string) => pattern ? text.replace(pattern, () => REDACTED) : text;
  function split(text: string): readonly [string, string] {
    if (!pattern) return [text, ''];
    let projected = '';
    let consumed = 0;
    for (const match of text.matchAll(pattern)) {
      const rest = text.slice(match.index);
      if (ordered.some((value) => value.length > rest.length && value.startsWith(rest))) break;
      projected += text.slice(consumed, match.index) + REDACTED;
      consumed = match.index + match[0].length;
    }
    const tail = text.slice(consumed);
    let retained = 0;
    for (const value of ordered) {
      for (let length = Math.min(tail.length, value.length - 1); length > retained; length -= 1) {
        if (tail.endsWith(value.slice(0, length))) { retained = length; break; }
      }
    }
    return [projected + tail.slice(0, tail.length - retained), tail.slice(tail.length - retained)];
  }
  return { redact, split };
}

export function createGrokBuildCredentialGuard(env: Readonly<Record<string, string>>,
  credentialEnvKeys: readonly string[] = [], runtimeCredential = false): GrokBuildCredentialGuard | undefined {
  const values = new Set([...GROK_BUILD_SIGN_IN_ENV_KEYS, ...credentialEnvKeys]
    .flatMap((name) => env[name] ? [env[name]] : []));
  if (values.size === 0 && !runtimeCredential) return undefined;

  const aliasKey = randomBytes(32);
  let strings = createRedactor([...values]);
  const byteString = (value: string) => Buffer.from(value, 'utf8').toString('latin1');
  let bytes = createRedactor([...values].map(byteString));
  const redact = (text: string) => strings.redact(text);
  const split = (text: string) => strings.split(text);
  function register(credential: string): void {
    if (!credential || values.has(credential)) return;
    values.add(credential);
    strings = createRedactor([...values]);
    bytes = createRedactor([...values].map(byteString));
  }

  function redactData<Value>(value: Value): Value {
    function project(entry: unknown): unknown {
      if (typeof entry === 'string') return redact(entry);
      if (Array.isArray(entry)) return entry.map(project);
      if (entry !== null && typeof entry === 'object') {
        return Object.fromEntries(Object.entries(entry).map(([key, item]) => [redact(key), project(item)]));
      }
      return entry;
    }
    return project(value) as Value;
  }

  const refusal = () => {
    const error = new GrokBuildPrivateCredentialError(redact('A Grok result contained a private credential.'));
    error.name = redact(error.name);
    if (error.stack) error.stack = redact(error.stack);
    return error;
  };
  function verify<Value>(value: Value): Value {
    const seen = new WeakSet<object>();
    function check(entry: unknown): void {
      if (typeof entry === 'string') {
        if (redact(entry) !== entry) throw refusal();
      } else if (entry !== null && typeof entry === 'object' && !ArrayBuffer.isView(entry)) {
        if (seen.has(entry)) return;
        seen.add(entry);
        const properties = entry instanceof Error ? Object.getOwnPropertyNames(entry) : Object.keys(entry);
        for (const key of properties) {
          check(key);
          const property = Object.getOwnPropertyDescriptor(entry, key);
          if (property && 'value' in property) check(property.value);
        }
      }
    }
    check(value);
    return value;
  }

  function protectedCleanup(error: AgentProviderSessionCleanupError) {
    return {
      providerKey: error.providerKey,
      errors: error.errors.map(protectError),
      retryCleanup: () => error.retryCleanup().catch((failure: unknown) => { throw protectError(failure); }),
    };
  }

  function protectError(error: unknown): unknown {
    try { return verify(error); } catch {
      if (error instanceof AgentProviderSessionCleanupError) {
        return new AgentProviderSessionCleanupError(protectedCleanup(error));
      }
      return refusal();
    }
  }

  /** Cover all instance and session ports, including methods added later. Native transport hooks retain wire authority. */
  function protectPorts<Value extends GrokBuildPorts>(value: Value): Value {
    const { adapter } = value;
    const record = (candidate: object) => [Object.prototype, null].includes(Object.getPrototypeOf(candidate));
    const protectFailure = (error: unknown): never => { throw protectError(error); };
    function wrapCallback(callback: (...args: unknown[]) => unknown) {
      return function (this: unknown, ...args: unknown[]) {
        return Reflect.apply(callback, this, verify(args));
      };
    }
    function protectInput(input: unknown): unknown {
      if (typeof input === 'function') return wrapCallback(input as (...args: unknown[]) => unknown);
      if (input === null || typeof input !== 'object' || !record(input)) return input;
      const entries = Object.entries(input);
      if (!entries.some(([, entry]) => typeof entry === 'function')) return input;
      return Object.fromEntries(entries.map(([key, entry]) =>
        [key, typeof entry === 'function' ? wrapCallback(entry as (...args: unknown[]) => unknown) : entry]));
    }
    // Wrapping onBindingCreated copies the opening context. Only the exact delegated
    // opening can return cleanup to its caller, even when the error needs no masking.
    async function createSession(openingInput: AgentProviderCreateSessionInput) {
      let delegated: AgentProviderCreateSessionInput | undefined;
      try {
        delegated = protectInput(openingInput) as AgentProviderCreateSessionInput;
        return expose(await adapter.createSession(delegated));
      } catch (error) {
        if (delegated && isAgentProviderSessionCleanupErrorFor(error, delegated) && error.providerKey === GROK_BUILD_PROVIDER_KEY) {
          throw createAgentProviderSessionCleanupError({ openingInput, ...protectedCleanup(error) });
        }
        return protectFailure(error);
      }
    }
    function expose(output: unknown): unknown {
      if (typeof output === 'function') {
        return function (this: unknown, ...args: unknown[]) {
          try { return expose(Reflect.apply(output, this, args.map(protectInput))); }
          catch (error) { return protectFailure(error); }
        };
      }
      if (output instanceof Promise) return output.then(expose, protectFailure);
      if (output === null || typeof output !== 'object') return verify(output);
      const iterable = output as Partial<AsyncIterable<unknown>>;
      if (typeof iterable[Symbol.asyncIterator] === 'function') return {
        [Symbol.asyncIterator]() {
          const reader = iterable[Symbol.asyncIterator]!();
          const read = (action: () => unknown) => Promise.resolve().then(action).then(expose, protectFailure);
          return {
            next: () => read(() => reader.next()),
            ...(reader.return ? { return: (result: unknown) => read(() => reader.return!(result)) } : {}),
          };
        },
      };
      if (!record(output)) return verify(output);
      let changed = false;
      const entries = Object.entries(output).map(([key, entry]) => {
        const next = output === adapter && key === 'createSession' ? createSession : expose(entry);
        changed ||= next !== entry;
        return [verify(key), next];
      });
      return changed ? Object.freeze(Object.fromEntries(entries)) : output;
    }
    return expose(value) as Value;
  }

  return {
    register, redact, redactData, split, verify, protectError, protectPorts,
    aliasReference(scope, native) {
      if (redact(native) === native) return native;
      // As for local ids: a lone surrogate would become U+FFFD, so such ids are keyed by JSON text after a NUL.
      const input = native.isWellFormed() ? `${scope}\0${native}` : `\0utf16\0${scope}\0${JSON.stringify(native)}`;
      const digest = createHmac('sha256', aliasKey).update(input).digest('hex').slice(0, 24);
      return `grok-private-${scope}-${digest}`;
    },
    protectStderr(callback) {
      let carry = '';
      const push = (value: string) => { if (value) callback(Buffer.from(value, 'latin1')); };
      return {
        write: (chunk) => {
          const [safe, held] = bytes.split(carry + Buffer.from(chunk).toString('latin1'));
          carry = held;
          push(safe);
        },
        finish: () => { const held = carry; carry = ''; push(bytes.redact(held)); },
      };
    },
  };
}
