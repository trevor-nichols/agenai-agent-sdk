// ------------------------------------------------------------------------------------------------
//                mcpCaseLabels.test.ts - The case-label grammar the MCP loader census reads a loader with
// ------------------------------------------------------------------------------------------------
// The census of Claude Code's MCP loaders takes a file loader's scopes as its string-literal case labels (support/caseLabels.ts).
// This pins how those labels are read, on a hand-written loader, so the grammar holds without any Claude Code release.

import assert from 'node:assert/strict';
import test from 'node:test';

import { caseLabels } from './support/caseLabels.js';

test('the census takes every string-literal case label by the literal grammar: any quotes, escapes decoded, a lone $ literal', () => {
  const loader = String.raw`switch(e){case"project":{a();break}case"userSettings":break;case'it\'s':case${'`'}future$policy${'`'}:` +
    String.raw`case${'`'}esc\u0061ped${'`'}:case ${'`'}x${'$'}{y}${'`'}:case "spaced" :case/* note */"commented":case"a\x2db":default:case x:}` +
    String.raw`const s="case\"inside\":";` +
    // JavaScript's own separators: a non-breaking space after `case`, and line comments ended by CR, U+2028 and U+2029.
    'switch(f){case\u00a0"nbsp":// note\rcase"after-cr":// note\u2028case"after-ls":// note\u2029case"after-ps":}';
  assert.deepEqual(caseLabels(loader), ['project', 'userSettings', 'it\'s', 'future$policy', 'escaped', 'spaced', 'commented', 'a-b',
    'nbsp', 'after-cr', 'after-ls', 'after-ps']);
});
