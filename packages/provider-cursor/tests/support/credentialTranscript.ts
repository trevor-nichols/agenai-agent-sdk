// ------------------------------------------------------------------------------------------------
//                credentialTranscript.ts - Transcripts and public text for the credential route tests
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createScriptedCursorSdk, loadCursorFixture, type CursorFixture } from '../../src/testing/index.js';
import type { CursorProviderOptions } from '../../src/node/index.js';
import { collect, events, nativeOptions, open, sessionInput, turn } from '../support.js';

export const fixture = await loadCursorFixture();
export const ordinary = 'public-fixture-value';
export const injected = 'CURSOR_ADDITIONAL_ROUTE_SECRET_NOT_REAL_6718';
export const headers = (scheme: string, value: string) => ({
  docs: { url: 'https://example.invalid/mcp', headers: { Authorization: `${scheme} ${value}`, 'X-Team': ordinary } },
});
export const shell = (text: string): CursorFixture['rows'][number] => ({
  source: 'delta', payload: { type: 'tool-call-completed', callId: 'shell', modelCallId: 'model', toolCall: {
    type: 'shell', args: { command: 'printf fixture' },
    result: { status: 'success', value: { exitCode: 0, signal: '', stdout: text, stderr: '', executionTime: 12 } },
  } },
});

export function transcript(key: string): CursorFixture {
  const text = `before ${key} after ${ordinary}\n`;
  return { ...fixture, rows: [
    shell(text),
    { source: 'delta', payload: { type: 'text-delta', text } },
  ], result: { id: 'run-fixture', status: 'error', error: { message: text.trimEnd() } } };
}

export async function publicText(value: string, options: CursorProviderOptions = {}, loginKey?: string) {
  const sdk = createScriptedCursorSdk(transcript(value));
  let signedIn = false;
  const displayed: string[] = [];
  const { registry, instance } = await open({ ...options, sdk: async () => loginKey === undefined ? sdk : {
    ...sdk, getDefaultSdkAuthPath: () => '/cursor-fixture/credential-form.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() {
        return signedIn ? { status: 'logged-in', backendUrl: process.env.CURSOR_BACKEND_URL ?? 'https://api2.cursor.sh' }
          : { status: 'logged-out' };
      },
      async login() { signedIn = true; return { apiKey: loginKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; },
      async logout() { signedIn = false; },
    } },
  },
    displayPolicy(text) { displayed.push(text); return text; } });
  try {
    if (loginKey !== undefined) {
      const auth = instance.adapter.authentication;
      assert(auth.kind === 'supported');
      assert((await collect(auth.start({ attemptId: 'attempt:credential-form', flow: 'browser' })))
        .some((output) => output.kind === 'authentication' && output.progress.status === 'completed'));
    }
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = events(await collect(session.startTurn(turn).outputs));
    return {
      display: displayed,
      assistant: outputs.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'assistant_text'
        ? [event.payload.delta] : []).join(''),
      shell: outputs.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
        ? [event.payload.delta] : []).join(''),
      failure: outputs.find((event) => event.type === 'runtime.error')?.payload.error.message,
      native: { create: sdk.calls.create.map(nativeOptions), send: sdk.calls.send },
    };
  } finally { await registry.dispose(); }
}

export function parity(result: Awaited<ReturnType<typeof publicText>>, marker: string) {
  const { native, ...published } = result;
  return { native, published: JSON.stringify(published).replaceAll(marker, '[REDACTED]') };
}
