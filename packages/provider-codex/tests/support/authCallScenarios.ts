import type { TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { createCodexLoginTestInstance, createScriptedCodexLogin, outcome } from './authLogin.js';

/** True marks an application caller that leaves after the native write and after every caller has joined. */
type Callers = readonly [boolean] | readonly [boolean, boolean];

export type AuthCallScenario = Readonly<{ outcome: 'acknowledge' | 'refuse' | 'exit' }> & (
  | { operation: 'account/logout' | 'account/login/cancel'; abort: Callers; startAbort?: false }
  | { operation: 'account/login/cancel'; abort: readonly [] | Callers; startAbort: true; afterRpcGrace?: boolean }
);

export async function runAuthCallScenario(t: TestContext, scenario: AuthCallScenario) {
  const { operation } = scenario;
  const login = createScriptedCodexLogin({
    hold: [operation],
    ...(scenario.outcome === 'refuse' ? { refuse: { [operation]: { code: -32603, message: 'Scripted refusal' } } } : {}),
  });
  const diagnostics: string[] = [];
  const { authentication, harness, read } = await createCodexLoginTestInstance(t, {
    logins: [login],
    options: {
      limits: { cancelGraceMs: 500 },
      onDiagnostic(event) { if (event.operation === operation) diagnostics.push(event.reasonCode); },
    },
  });
  const attemptId = 'joined-call';
  const start = scenario.startAbort ? new AbortController() : undefined;
  const attempt = operation === 'account/login/cancel' ? read(authentication.start({ attemptId, flow: 'browser', ...(start && { signal: start.signal }) })) : undefined;
  if (attempt) await attempt.untilAwaitingUser();
  let readerError: string | undefined;
  const ending = attempt?.rest().catch((error: unknown) => {
    if (!(error instanceof Error) || error.name !== 'AbortError' || !start?.signal.aborted) throw error;
    readerError = error.name;
    return [];
  });
  const call = (signal: AbortSignal) => operation === 'account/logout'
    ? authentication.signOut!({ signal }) : authentication.cancel({ attemptId, signal });
  const controllers = scenario.abort.map(() => new AbortController());
  if (start) {
    start.abort();
    await login.received(operation);
  }
  const calls = controllers.slice(0, 1).map((controller) => call(controller.signal));
  await login.received(operation);
  if (controllers[1]) calls.push(call(controllers[1].signal));
  for (const [index, leaves] of scenario.abort.entries()) if (leaves) controllers[index]!.abort();
  // Observe the provisional receipts before letting the peer settle the native write.
  await Promise.all(calls.filter((_, index) => scenario.abort[index]));
  if (scenario.startAbort && scenario.afterRpcGrace) await delay(550);
  const closed = new Promise<void>((resolve) => login.codex.process.once('close', () => resolve()));
  if (scenario.outcome === 'exit') login.codex.exit(1);
  else login.answer(operation);
  const receipts = await Promise.all(calls);
  const progress = (await ending)?.map(outcome) ?? [];
  await closed;
  // With no reader left to read it, the attempt ends after the fresh account read; the disposal, joining only after
  // every departure, waits for that end.
  if (scenario.startAbort) await harness.dispose();
  await setImmediate();
  return {
    receipts, progress, diagnostics, readerError,
    writes: login.codex.sentMessages.filter((message) => 'method' in message && message.method === operation),
  };
}
