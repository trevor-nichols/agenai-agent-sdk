// ------------------------------------------------------------------------------------------------
//                blankValues.ts - A blank value is never protected on any route (checklist 6)
// ------------------------------------------------------------------------------------------------
// Each route planted with a whitespace-only value publishes exactly what a turn with no value publishes: every route with
// each of three blank values in the exhaustive lane, every route with one of them, taken in turn, in the default lane (the
// guard learns no text that is only whitespace, whichever route supplies it, so the three are alike to it).

import assert from 'node:assert/strict';
import test from 'node:test';

import { logCase } from './caseLog.js';
import { openTestInstance, openTestSession, runTestTurn } from './harness.js';
import { CREDENTIAL_ROUTES } from './routes.js';
import { upstreamEchoing } from './upstreamEcho.js';

const BLANKS = [' ', '\t ', '   '];

export function blankValueTest(lane: 'default' | 'exhaustive', title: string): void {
  test(title, { timeout: 120_000 }, async (t) => {
    const text = async (sentence: string, options: object) => {
      const { instance, directory } = await openTestInstance(t, [upstreamEchoing(sentence)], { ...options });
      const { session } = await openTestSession(instance, directory);
      const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
      await session.close({ reason: 'shutdown' });
      return turn.events.filter((event) => event.type === 'content.delta').map((event) => (event.payload as { delta: string }).delta).join('');
    };
    const spaced = 'the value  stays\there, with  spaces and\ttabs, a Bearer token and Basic text';
    const plain = await text(spaced, {});
    const routes = [...CREDENTIAL_ROUTES.map((route) => [route.name, route.options] as const),
      ['ANTHROPIC_CUSTOM_HEADERS x-api-key', (value: string) => ({ env: { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${value}\nAuthorization: Bearer ${value}` } })] as const,
      ['MCP headers', (value: string) => ({ mcpServers: { remote: { type: 'http', url: 'https://mcp.example.invalid', headers: { 'x-api-key': value, Authorization: `Bearer ${value}` } } } })] as const];
    for (const [index, [name, options]] of routes.entries()) {
      for (const blank of lane === 'exhaustive' ? BLANKS : [BLANKS[index % BLANKS.length]!]) {
        const route = options(blank) as { env?: Record<string, string> };
        const shown = await text(spaced, { ...route, env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!, ...route.env } });
        logCase('blank', { route: name, blank });
        assert.equal(shown, plain, `${name} with ${JSON.stringify(blank)}`);
      }
    }
    assert.ok((await text('a FAKE-padded-0001 b', { extraSecretValues: ['  FAKE-padded-0001  '] })).includes('upstream said a [REDACTED] b here'));
  });
}
