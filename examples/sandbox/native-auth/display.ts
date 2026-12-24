// ------------------------------------------------------------------------------------------------
//                display.ts - One short-lived device prompt on a private alternate terminal screen
// ------------------------------------------------------------------------------------------------

import type { CodexDeviceChallenge } from '@agen-ai/provider-codex/node';

interface Terminal {
  readonly isTTY?: boolean;
  readonly columns: number;
  readonly rows: number;
  write(text: string): unknown;
}

export function privateDisplay(terminal: Terminal) {
  function requireSpace() {
    if (!terminal.isTTY || !(terminal.columns >= 48 && terminal.rows >= 4)) throw new Error('Use a private 48x4 or larger terminal.');
  }
  requireSpace();
  return async ({ verificationUrl, userCode }: CodexDeviceChallenge, signal: AbortSignal) => {
    signal.throwIfAborted();
    requireSpace();
    const clear = '\x1b[2J\x1b[H';
    signal.addEventListener('abort', () => { terminal.write(clear + '\x1b[?1049l'); }, { once: true });
    terminal.write(`\x1b[?1049h${clear}Authorize this Codex guest\r\n${verificationUrl}\r\n${userCode}`);
  };
}
