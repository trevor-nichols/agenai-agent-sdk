// ------------------------------------------------------------------------------------------------
//                mcpUrlSweep.test.ts - URL forms of a value that reaches a Latin-1 host
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { serializedCursorMcpUrlForms } from '../src/node/mcpUrlCredential.js';

test('a value reaching a host with a Latin-1 character keeps its forms once Node has optimized URL.canParse', () => {
  // Node 22's optimized URL.canParse rejects these URLs, which the parser itself accepts.
  for (let round = 0; round < 200_000; round++) URL.canParse(round % 2 ? 'https://example.invalid/' : 'not a url');
  const formsOf = (raw: string, length: number) => serializedCursorMcpUrlForms(raw, 0, raw.slice(0, length)).forms;
  assert.deepEqual([formsOf('https://tëst.example.invalid/mcp', 9), formsOf('https://mcp\u00ADtv.example.invalid/x', 16)],
    [['xn--tst-jma'], ['mcptv.example']]);
});
