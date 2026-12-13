// ------------------------------------------------------------------------------------------------
//                urlPorts.ts - A URL value's units in every text Claude Code builds, and the port sweep (checklist 6)
// ------------------------------------------------------------------------------------------------
// `judged` fills a URL template with a value, learns its forms as the provider does and masks each text Claude builds from
// the URL with them (tests/credentialUrlUnits.test.ts). The port sweep plants a port at the value's start: every port, and
// every thirteenth with a leading zero, in the exhaustive lane; in the default lane each digit count's first and last port,
// the default ports and their neighbours, and every thirteenth port, with and without a leading zero. A port's twin varies
// its digits within its digit count, so the bounds of each count and the leading zero are the cases the twin rule turns on.

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeUrlSecrets, claudeCodeUrlTexts } from '../../src/node/credentialUrls.js';
import { claudeCodeLearnedText, claudeCodeDeclaredSecret } from '../../src/node/credentialVariables.js';
import { logCase } from './caseLog.js';

export const MASK = '[REDACTED]';

/** The definition `template` with its `${V}` filled by `value`, judged, and each text Claude builds from it, masked by what is learned. */
export function judged(template: string, value: string) {
  const raw = template.replace('${V}', () => value);
  let untraced = false;
  const forms: string[] = claudeCodeUrlSecrets(raw, [claudeCodeDeclaredSecret(value)], () => { untraced = true; }).map(claudeCodeLearnedText).sort((a, b) => b.length - a.length);
  const texts = Object.fromEntries([...claudeCodeUrlTexts(new URL(raw))].map(([role, text]) => [role, forms.reduce((masked, form) => masked.replaceAll(form, MASK), text)]));
  return { forms, texts, untraced };
}

const BOUNDS = new Set([1, 9, 10, 99, 100, 999, 1000, 9999, 10_000, 65_535, 79, 80, 81, 442, 443, 444]);

/** The port sweep in `lane`, one test. */
export function portSweep(lane: 'default' | 'exhaustive', title: string): void {
  test(title, () => {
    let checked = 0;
    for (const [scheme, standard] of [['http', 80], ['https', 443]] as const) {
      for (let port = 1; port <= 65_535; port++) {
        if (lane === 'default' && port % 13 !== 0 && !BOUNDS.has(port)) continue;
        for (const written of port % 13 === 0 ? [String(port), `0${port}`] : [String(port)]) {
          const { texts, untraced } = judged(`${scheme}://mcp.example.invalid:\${V}`, `${written}/fake-path-0000`);
          const expected = port === standard ? `${scheme}://mcp.example.invalid${MASK}` : `${scheme}://mcp.example.invalid:${MASK}`;
          if (untraced || texts.href !== expected) assert.fail(`${scheme} ${written}: ${JSON.stringify(texts)}`);
          logCase('port', { scheme, written });
          checked++;
        }
      }
    }
    assert.equal(checked, lane === 'exhaustive' ? 141_152 : 2 * (2 * Math.floor(65_535 / 13) + [...BOUNDS].filter((port) => port % 13 !== 0).length));
  });
}
