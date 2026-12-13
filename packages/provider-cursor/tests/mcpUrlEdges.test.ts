// ------------------------------------------------------------------------------------------------
//                mcpUrlEdges.test.ts - A port at the start of a value in a non-HTTP URL is masked whole
// ------------------------------------------------------------------------------------------------

import test from 'node:test';
import { replayUrlEchoes } from './support/mcpUrlReplay.js';

test('a port at the start of a non-HTTP value is masked in the configured URL', async (t) => {
  const { reference, check } = await replayUrlEchoes(t);
  const template = 'wss://mcp.example.invalid:' + reference;
  const value = '12345/a c test-value-0000';
  // Cursor derives discovery URLs only from HTTP URLs, so the configured URL is the only echo.
  const href = new URL(template.replace(reference, () => value)).href;
  await check(template, value, [{ text: href, form: '12345/a%20c%20test-value-0000' }]);
});
