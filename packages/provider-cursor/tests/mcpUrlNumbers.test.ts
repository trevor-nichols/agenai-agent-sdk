// ------------------------------------------------------------------------------------------------
//                mcpUrlNumbers.test.ts - Numeric URL fields and their structure-keeping twins
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { serializedCursorMcpUrlForms } from '../src/node/mcpUrlCredential.js';
import { defaults, password, representativePorts, sweepPorts, twinPorts } from './support/mcpUrlPorts.js';

test('every IPv4 octet at every position has a structure-keeping twin', () => {
  const base = [192, 168, 1, 10];
  let checked = 0;
  for (const position of base.keys()) for (let octet = 0; octet <= 255; octet++) {
    const dotted = base.map((part, index) => index === position ? octet : part).join('.');
    for (const host of [dotted, `[::ffff:${dotted}]`]) {
      const serialized = new URL(`https://${host}/`).hostname;
      for (const [template, value, form] of [
        ['https://${V}/mcp', password + host + '/api', password + serialized],
        ['https://admin:hunter2@${V}/mcp', host, serialized],
      ] as const) {
        const raw = template.replace('${V}', value);
        const { forms, untraced } = serializedCursorMcpUrlForms(raw, template.indexOf('${V}'), value);
        if (untraced || !forms.includes(form)) assert.fail(`${raw}: ${JSON.stringify(forms)}`);
        checked++;
      }
    }
  }
  assert.equal(checked, 4096);
});

test('IPv4 radix and shorthand forms keep each part in range', () => {
  for (const host of ['0300.0250.1.012', '0xc0.0xA8.0x1.0xa', '3232235786', '192.11010058', '192.168.266', '0xC0A8010A', '192.168.1.10.']) {
    const value = password + host;
    const { forms, untraced } = serializedCursorMcpUrlForms(`https://${value}/api`, 8, value);
    assert.equal(untraced, false, host);
    assert(forms.includes(new URL(`https://${host}/`).hostname), host);
  }
});

// Every port of both schemes runs in tests/exhaustive/mcpUrlNumbers.test.ts.
test('representative ports of each special scheme have a structure-keeping twin, mid-value and at the value\'s start', (t) => {
  assert.equal(sweepPorts(t, representativePorts()), 4 * representativePorts().length);
});

// Under some variant each port's first twin is its scheme's default port, which the URL parser drops,
// so that variant must choose another twin of the same length.
test('a port whose first twin is the scheme\'s default port gets another twin, mid-value and at the value\'s start', () => {
  for (const [scheme, ports] of [['http', [13, 57, 79, 91]], ['https', [110, 332, 554, 776]]] as const) {
    for (const port of ports) for (const position of ['mid', 'leading'] as const) {
      const twins = twinPorts(scheme, port, position);
      assert.equal(twins.length, 4, `${scheme} ${port} ${position}: ${twins.join()}`);
      for (const twin of twins) assert(twin.length === String(port).length && Number(twin) !== defaults[scheme], `${scheme} ${port} ${position}: ${twins.join()}`);
    }
  }
});

// Under some variant each port's first twin is above 65,535 (from a leading or a later digit) or is
// exactly 65,535 or 65,536, so that variant must prune the candidates above the range.
test('a port whose first twin leaves the port range gets one inside it, mid-value and at the value\'s start', () => {
  for (const scheme of ['http', 'https'] as const) {
    for (const port of [10_000, 32_202, 32_203, 33_333, 54_424, 54_425, 55_555, 65_535]) for (const position of ['mid', 'leading'] as const) {
      const twins = twinPorts(scheme, port, position);
      assert.equal(twins.length, 4, `${scheme} ${port} ${position}: ${twins.join()}`);
      for (const twin of twins) assert(twin.length === 5 && Number(twin) <= 65_535, `${scheme} ${port} ${position}: ${twins.join()}`);
    }
  }
});
