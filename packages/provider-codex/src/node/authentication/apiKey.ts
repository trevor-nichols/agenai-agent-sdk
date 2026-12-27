// ------------------------------------------------------------------------------------------------
//                apiKey.ts - Codex's own API-key login inside each app-server process
// ------------------------------------------------------------------------------------------------

import { CodexAppServerRequestError } from '../client/contracts.js';
import { codexMethodUnoffered, codexLoginVariantUnoffered } from '../client/unoffered.js';
import type { CodexAppServerInboundMessage, CodexJsonValue } from '../protocol.js';
import { codexRecord, isCodexAppServerNotification } from '../protocol.js';

const CODEX_API_KEY_REFUSED = 'codex_api_key_login_refused';

/** A Codex without `account/login/start`, or without its `apiKey` type, cannot take an API key from its app-server client. */
export function codexApiKeyLoginUnoffered(error: unknown): boolean {
  return codexMethodUnoffered(error, 'account/login/start') || codexLoginVariantUnoffered(error, 'apiKey');
}

/** Codex answered the API-key login and did not accept the key, as opposed to failing to answer or not offering it. */
export function codexApiKeyRefused(error: unknown): boolean {
  return error instanceof CodexAppServerRequestError
    ? error.method === 'account/login/start' && !codexApiKeyLoginUnoffered(error)
    : error instanceof Error && error.message === CODEX_API_KEY_REFUSED;
}

/** Codex's app server signs in with an API key only through its own `account/login/start`, never from the environment. */
export async function initializeCodexApiKey(input: {
  readonly apiKey: string;
  readonly verified?: boolean;
  readonly signal?: AbortSignal;
  readonly login: (apiKey: string, signal: AbortSignal) => Promise<CodexJsonValue>;
  readonly read: (signal: AbortSignal) => Promise<CodexAppServerInboundMessage>;
  readonly restore: (messages: readonly CodexAppServerInboundMessage[]) => void;
}): Promise<void> {
  const signal = input.signal ?? new AbortController().signal;
  const deferred: CodexAppServerInboundMessage[] = [];
  try {
    if (codexRecord(await input.login(input.apiKey, signal)).type !== 'apiKey') {
      throw new Error('codex_api_key_login_response_invalid');
    }
    while (true) {
      signal.throwIfAborted();
      const message = await input.read(signal);
      if (isCodexAppServerNotification(message) && message.method === 'account/login/completed'
        && (!input.verified || message.params?.loginId === null)) {
        const { success, error } = codexRecord(message.params);
        if (input.verified && success === true && error != null) throw new Error('codex_api_key_login_completion_invalid');
        if (success === true) return;
        throw new Error(success === false ? CODEX_API_KEY_REFUSED : 'codex_api_key_login_completion_invalid');
      }
      deferred.push(message);
      if (deferred.length > 64) throw new Error('codex_api_key_login_notification_capacity');
    }
  } finally {
    input.restore(deferred);
  }
}
