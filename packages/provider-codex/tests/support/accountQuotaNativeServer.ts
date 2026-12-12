// ------------------------------------------------------------------------------------------------
//                accountQuotaNativeServer.ts - A scripted Codex process answering account-quota reads - Dependencies: testing
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

import type { CodexJsonObject, CodexJsonValue } from '../../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';

export const CODEX_ACCOUNT_QUOTA_FIXTURE = JSON.parse(
  readFileSync(new URL('../../fixtures/account-quota/codex.json', import.meta.url), 'utf8'),
) as {
  readonly examples: {
    readonly full: CodexJsonObject;
    readonly noMultiPool: CodexJsonObject;
    readonly sparse: CodexJsonObject;
    readonly unknownPool: CodexJsonObject;
  };
};

export interface CodexJsonRpcErrorAnswer {
  readonly code: number;
  readonly message: string;
}

/** How codex-cli 0.167.2's request decoder refuses a method or a parameter value it does not know, naming the ones it does. */
export function codexUnknownVariant(variant: string, expected: readonly string[]): CodexJsonRpcErrorAnswer {
  return {
    code: -32_600,
    message: `Invalid request: unknown variant \`${variant}\`, expected one of ${expected.map((known) => `\`${known}\``).join(', ')}`,
  };
}

/** How codex-cli 0.167.2 answers a request method it does not know (its list of known methods is shortened here). */
export function codexUnknownMethod(method: string): CodexJsonRpcErrorAnswer {
  return codexUnknownVariant(method, ['initialize', 'server/diagnostics', 'thread/start', 'account/read']);
}

/** How codex-cli 0.167.2 refuses `account/rateLimits/read` in a home without a Codex account. */
export const CODEX_RATE_LIMITS_SIGNED_OUT: CodexJsonRpcErrorAnswer = Object.freeze({
  code: -32_600, message: 'codex account authentication required to read rate limits',
});

/** How codex-cli 0.167.2 refuses an `account/read` whose params it cannot read. */
export const CODEX_ACCOUNT_READ_INVALID: CodexJsonRpcErrorAnswer = Object.freeze({
  code: -32_600, message: 'Invalid request: invalid type: string "yes", expected a boolean',
});

export interface CodexAccountQuotaNativeServerOptions {
  readonly version?: string;
  readonly account?: CodexJsonValue;
  /** The whole `account/read` result, replacing `account`. */
  readonly accountRead?: CodexJsonValue;
  readonly read?: () => Promise<CodexJsonValue>;
  /** Methods Codex answers with an error instead. */
  readonly refuse?: Readonly<Partial<Record<'account/read' | 'account/rateLimits/read', CodexJsonRpcErrorAnswer>>>;
}

export interface CodexAccountQuotaNativeServer {
  readonly process: ScriptedCodexProcess;
  readonly quotaRequested: Promise<void>;
}

/** Answers the opening reads and quota requests, using Codex's recorded rate-limit example. */
export function createCodexAccountQuotaNativeServer(
  options: CodexAccountQuotaNativeServerOptions = {},
): CodexAccountQuotaNativeServer {
  const quotaRequested = Promise.withResolvers<void>();
  const process = createScriptedCodexProcess([], (message, scripted) => {
    if (!('id' in message) || !('method' in message)) return;
    const refusal = options.refuse?.[message.method as 'account/read' | 'account/rateLimits/read'];
    if (message.method === 'account/rateLimits/read') quotaRequested.resolve();
    if (refusal) {
      scripted.push({ id: message.id, error: refusal });
    } else if (message.method === 'initialize') {
      scripted.push({ id: message.id, result: {
        userAgent: `codex_cli_rs/${options.version ?? '0.167.2'} (Ubuntu 24.4.0; x86_64) unknown`,
      } });
    } else if (message.method === 'config/read') {
      scripted.push({ id: message.id, result: { config: {} } });
    } else if (message.method === 'configRequirements/read') {
      scripted.push({ id: message.id, result: { requirements: null } });
    } else if (message.method === 'account/read') {
      scripted.push({ id: message.id, result: options.accountRead ?? {
        account: options.account === undefined ? { type: 'chatgpt', planType: 'pro' } : options.account,
        requiresOpenaiAuth: true,
      } });
    } else if (message.method === 'account/rateLimits/read') {
      void (options.read?.() ?? Promise.resolve(CODEX_ACCOUNT_QUOTA_FIXTURE.examples.full))
        .then((result) => scripted.push({ id: message.id, result }));
    }
  });
  return Object.freeze({ process, quotaRequested: quotaRequested.promise });
}
