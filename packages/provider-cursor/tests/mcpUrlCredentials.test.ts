// ------------------------------------------------------------------------------------------------
//                mcpUrlCredentials.test.ts - An unusable MCP URL and its sibling credential stay protected
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { replayUrlEchoes } from './support/mcpUrlReplay.js';

test('an unusable URL keeps its raw value and its sibling credential protected', async (t) => {
  const { reference, check } = await replayUrlEchoes(t);
  const value = 'https://[unparseable-fixture/test-value-0000-credential';
  assert(!URL.canParse(value + '/mcp'));
  await check(reference + '/mcp', value, [{ text: value, form: value }], true);
});
