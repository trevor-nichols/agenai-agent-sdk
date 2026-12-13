// ------------------------------------------------------------------------------------------------
//                authorizationCuts.test.ts - Review 33 B P1: under Authorization a long first word is no scheme, cut anywhere (item 6, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const LITERAL = 'tv0000mixed-value-0040';
const VALUE = `${LITERAL} \${ACME_KEY}`;
/**
 * The model's text with the project's MCP `Authorization` value in it, whole or cut, and what is published: the value
 * whole and its first word alone are protected, and with no scheme prefix D56 holds a run past half the whole value.
 */
const CASES: readonly (readonly [string, string, string, string?])[] = [
  ['the value whole, then text', `header: ${VALUE} is set`, 'header: [REDACTED] is set'],
  ['ending inside the reference', `header: ${VALUE.slice(0, 28)}`, 'header: [REDACTED]'],
  ['ending right after the first word and its space', `header: ${LITERAL} `, 'header: [REDACTED]'],
  ['ending with the first word', `header: ${LITERAL}`, 'header: [REDACTED]'],
  ['the first word followed by other text', `header: ${LITERAL} is the raw token`, 'header: [REDACTED] is the raw token'],
  ['ending before half a repeated scheme word in the token position', 'header: Signature\tSi', 'header: Signature\tSi', 'Signature\tSignature'],
  ['ending after half a repeated scheme word in the token position', 'header: Signature\tSigna', 'header: [REDACTED]', 'Signature\tSignature'],
];

for (const [name, text, expected, value = VALUE] of CASES) {
  test(`Authorization ${JSON.stringify(value)}: ${name}`, { timeout: 60_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-authorization-cut-')));
    const [home, workspace] = [join(root, 'home'), join(root, 'work', 'proj')];
    for (const directory of [join(home, '.config', 'opencode'), workspace]) mkdirSync(directory, { recursive: true });
    const config = { mcp: { search: { type: 'remote', url: 'https://search.invalid/mcp', headers: { Authorization: value } } } };
    writeFileSync(join(workspace, 'opencode.json'), JSON.stringify(config));
    const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_authorization_cut', ordinal: 0 };
    const harness = await createOpenCodeHarness({ config: [{ type: 'document', path: join(workspace, 'opencode.json'), info: config }], events: [openCodeSyntheticTurn([
      { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
      { event: { type: 'session.text.ended', data: { ...message, text } } },
    ])] }, { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config') } } });
    try {
      const { events } = await collectOpenCodeTurn(await harness.createSession(undefined, workspace), openCodeTurn('Show the header'));
      assert.equal(events.flatMap((event) => (event.type === 'content.delta' ? [event.payload.delta] : [])).join(''), expected);
    } finally {
      await harness.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
