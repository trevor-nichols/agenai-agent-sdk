// ------------------------------------------------------------------------------------------------
//                mcpUrlPorts.ts - Structure-keeping twins of a special scheme's explicit ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { serializedCursorMcpUrlForms } from '../../src/node/mcpUrlCredential.js';
import { cursorMcpUrlLayout } from '../../src/node/mcpUrlLayout.js';
import { cursorMcpUrlTwins } from '../../src/node/mcpUrlTwin.js';
import { logCell } from './caseLog.js';

export const password = 'admin:test-value-0000-pass@';

// The twin search orders its candidates from a port's own digits, rejects the scheme's default port
// and prunes candidates above 65,535. The default lane runs each digit count's bounds, both default
// ports and their neighbours, the highest port and a fixed seeded sample here, and, in their own
// tests, every port whose first twin is a default port and the ports whose first twin reaches
// 65,535. A regression confined to other digit patterns is caught only by the exhaustive sweep,
// which a change to the URL code runs before merge.
export function representativePorts() {
  const ports = new Set([1, 9, 10, 99, 100, 999, 1_000, 9_999, 10_000, 65_535, 79, 80, 81, 442, 443, 444]);
  let seed = 0x2545f491;
  while (ports.size < 80) {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    ports.add(1 + (seed % 65_535));
  }
  return [...ports].sort((left, right) => left - right);
}

export const defaults = { http: 80, https: 443 } as const;

// The explicit port of each twin the URL code builds for a port written mid-value or at the value's
// start, or 'invalid' for a twin the URL parser rejects.
export function twinPorts(scheme: keyof typeof defaults, port: number, position: 'mid' | 'leading') {
  const value = position === 'mid' ? `${password}mcp.example.invalid:${port}/api` : `${port}/tail-x`;
  const raw = position === 'mid' ? `${scheme}://${value}/mcp` : `${scheme}://mcp.example.invalid:${value}`;
  const twins = cursorMcpUrlTwins(raw, position === 'mid' ? scheme.length + 3 : scheme.length + 23, value, new URL(raw), cursorMcpUrlLayout(raw));
  return twins.map((twin) => URL.canParse(twin) ? new URL(twin).port : 'invalid');
}

// Checks each port of each scheme mid-value and at the value's start, and returns the cell count.
export function sweepPorts(t: TestContext, ports: Iterable<number>, schemes: readonly (keyof typeof defaults)[] = ['http', 'https']) {
  let checked = 0;
  for (const [scheme, standard] of schemes.map((scheme) => [scheme, defaults[scheme]] as const)) {
    for (const port of ports) {
      const value = `${password}mcp.example.invalid:${port}/api`;
      const mid = serializedCursorMcpUrlForms(`${scheme}://${value}/mcp`, scheme.length + 3, value);
      const authority = password + 'mcp.example.invalid' + (port === standard ? '' : ':' + port);
      if (mid.untraced || !mid.forms.includes(authority)) assert.fail(`${scheme} port ${port}: ${JSON.stringify(mid.forms)}`);
      logCell(t, { scheme, port, position: 'mid' });
      // A short tail keeps the whole port inside the protected form.
      const start = `${port}/tail-x`;
      const leading = serializedCursorMcpUrlForms(`${scheme}://mcp.example.invalid:${start}`, scheme.length + 23, start);
      if (leading.untraced || (port !== standard && !leading.forms.includes(start))) assert.fail(`${scheme} leading port ${port}: ${JSON.stringify(leading.forms)}`);
      logCell(t, { scheme, port, position: 'leading' });
      checked += 2;
    }
  }
  return checked;
}
