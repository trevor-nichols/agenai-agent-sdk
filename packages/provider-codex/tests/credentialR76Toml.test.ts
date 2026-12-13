// ------------------------------------------------------------------------------------------------
//                credentialR76Toml.test.ts - Review 53 B's TOML findings through the public driver: a byte-order mark, a leap second, http::Uri - Dependencies: credentialReferenceSources, redactedLayerReplay
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const sample = 'test-value-0000-r76-bearer';
const marker = '[REDACTED]';
const BOM = '\ufeff';
const messages = (values: readonly string[]) => values.map((value) => '<' + value + '>');
const environment = (home: string) => ({ HOME: home, CODEX_HOME: join(home, '.codex') });

// ------------------------------------------------------------------------------------------------
//                Every TOML Source: a Leading Byte-Order Mark and a Leap Second
// ------------------------------------------------------------------------------------------------

/** The two readers and the layers whose files Codex reads with toml_parser, which skips one leading mark. */
const sources = {
  'environments.toml': async (t: test.TestContext, prefix: string, suffix: string) => {
    const home = await layers(t, { '.codex/environments.toml': prefix + '[[environments]]\nid = "cloud"\nurl = "wss://127.0.0.1:9"\n'
      + 'auth_bearer_token = "' + sample + '"\n' + suffix });
    return publishedMessageBatch({}, environment(home), messages([sample]));
  },
  ...Object.fromEntries((['user', 'project'] as const).map((layer) => [layer + ' config.toml', async (t: test.TestContext, prefix: string, suffix: string) => {
    const file = layer === 'user' ? '.codex/config.toml' : 'project/.codex/config.toml';
    const home = await layers(t, { [file]: prefix + '[otel.exporter.otlp-http.headers]\nx-api-key = "' + sample + '"\n' + suffix });
    const name = layer === 'user' ? { type: 'user', file: join(home, file) } : { type: 'project', dotCodexFolder: join(home, 'project/.codex') };
    const config = { otel: { exporter: { 'otlp-http': { headers: { 'x-api-key': '[redacted]' } } } } };
    return publishedMessageBatch(config, environment(home), messages([sample]), { 'otel.exporter.otlp-http.headers.x-api-key': { name } });
  }])),
};

// TOML 1.1, Offset Date-Time (RFC 3339 section 5.6): time-second runs to 60. environments.toml admits no date anywhere.
const leap = '[notes]\nrotated = 1990-12-31T23:59:60Z\nlocal = 23:59:60.5\n';
for (const [label, source] of Object.entries(sources)) test('a TOML source with a leading byte-order mark or a leap second / ' + label, async (t) => {
  const config = label !== 'environments.toml';
  for (const [name, prefix, suffix, expected] of [
    ['control', '', '', marker],
    ['leading byte-order mark', BOM, '', marker],
    ['control: misplaced byte-order mark', '# note\n' + BOM, '', sample],
    ['control: two byte-order marks', BOM + BOM, '', sample],
    ...config ? [
      ['leap second', '', leap, marker],
      ['leading byte-order mark and leap second', BOM, leap, marker],
      ['control: second 61', '', leap.replace(':60Z', ':61Z'), sample],
      ['control: leap minute', '', leap.replace('23:59:60Z', '23:60:00Z'), sample],
    ] as const : [],
  ] as const) await t.test(name, async (t) => {
    assert.deepEqual(await source(t, prefix, suffix), messages([expected]));
  });
});

// ------------------------------------------------------------------------------------------------
//                environments.toml: the WebSocket URL as http::Uri and tungstenite Read It
// ------------------------------------------------------------------------------------------------

test('environments.toml learns a bearer only where http::Uri and tungstenite take its URL', async (t) => {
  const cases = [
    ['control: valid request URI', 'wss://127.0.0.1:9/valid', marker],
    ['space in the path', 'wss://127.0.0.1:9/an invalid', sample],
    ['percent-encoded host', 'wss://%31%32%37.0.0.1:9/', sample],
    ['angle bracket in the path', 'wss://127.0.0.1:9/a<b', sample],
    ['space in the query', 'wss://127.0.0.1:9/?a b', sample],
    ['control: two port colons', 'wss://127.0.0.1:9:10/', sample],
    ['control: nothing after the userinfo', 'wss://user@/', sample],
    ['control: unclosed bracket', 'wss://[::1:9/', sample],
    ['control: no authority', 'ws://', sample],
    // The reverse: forms WHATWG refuses or rewrites that http::Uri keeps, so Codex sends the bearer.
    ['out-of-range port', 'wss://127.0.0.1:99999/', marker],
    ['port only', 'wss://:9/', marker],
    ['unchecked bracketed host', 'wss://[zz]/', marker],
    ['non-numeric port', 'wss://127.0.0.1:port/', marker],
    ['control: UTF-8 in the path', 'wss://127.0.0.1:9/\u00e9t\u00e9', marker],
    ['control: quote and braces in the path', 'wss://127.0.0.1:9/a"b{c}', marker],
    ['control: percent in the userinfo', 'wss://u%41@127.0.0.1:9/', marker],
    ['zone identifier', 'wss://[fe80::1%25en0]:9/', marker],
    ['control: unchecked fragment', 'wss://127.0.0.1:9/#a b', marker],
    ['control: surrounding Unicode whitespace', '\u2003wss://127.0.0.1:9/\u00a0', marker],
  ] as const;
  for (const [label, url, expected] of cases) await t.test(label, async (t) => {
    const home = await layers(t, { '.codex/environments.toml': '[[environments]]\nid = "cloud"\nurl = ' + JSON.stringify(url)
      + '\nauth_bearer_token = "' + sample + '"\n' });
    assert.deepEqual(await publishedMessageBatch({}, environment(home), messages([sample])), messages([expected]));
  });
});
