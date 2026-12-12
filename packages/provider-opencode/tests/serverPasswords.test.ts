// ------------------------------------------------------------------------------------------------
//                serverPasswords.test.ts - A spawned server's password stays replaced after its server stopped (D32, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';

import { createOpenCodeHarness } from './support/harness.js';

test('the password of a server that already stopped, printed by a later OpenCode, reaches the application\'s stderr callback replaced', { timeout: 30_000 },
  async () => {
    const passwords: string[] = [];
    const chunks: Buffer[] = [];
    // The second `opencode serve` fails at startup and prints what it holds in EARLIER_PASSWORD: the first server's password.
    const harness = await createOpenCodeHarness({ events: ['native-turn'], failStartupAfter: 1, credentialVariable: 'EARLIER_PASSWORD',
      noise: 'earlier password {secret}' }, { options: {
      stderr: (chunk) => chunks.push(Buffer.from(chunk)),
      spawn: (command, args, options) => {
        passwords.push(String(options?.env?.OPENCODE_PASSWORD));
        const env = passwords.length > 1 ? { ...options?.env, EARLIER_PASSWORD: passwords[0] } : options?.env;
        return spawn(command, [...args], { ...options, env });
      },
    } });
    try {
      const first = await harness.createSession();
      await first.close({ reason: 'idle' });
      await assert.rejects(harness.createSession());
      assert.equal(passwords.length, 2);
      assert.notEqual(passwords[0], passwords[1]);
      assert.equal(Buffer.concat(chunks).toString('utf8'), 'earlier password [REDACTED]\n');
    } finally {
      await harness.dispose();
    }
  });
