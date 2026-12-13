// ------------------------------------------------------------------------------------------------
//                runtimeReader.ts - The runtime's own reports of sign-in terminals its released readers never received
// ------------------------------------------------------------------------------------------------
// On the registry, a terminal the runtime pulled for a sign-in reader the application had already released is
// reported once by the runtime on its diagnostics channel, not by Cursor. A test that counts how each attempt's
// outcome was observed counts these too.

import { subscribe } from 'node:diagnostics_channel';

const reported: string[] = [];
subscribe('agen-ai:agent-runtime:authentication-reader', (message) => {
  const { attemptId } = message as { attemptId?: unknown };
  if (typeof attemptId === 'string') reported.push(attemptId);
});

/** How many times the runtime reported the attempt's unread terminal. */
export const runtimeTerminalReports = (attemptId: string) => reported.filter(id => id === attemptId).length;
