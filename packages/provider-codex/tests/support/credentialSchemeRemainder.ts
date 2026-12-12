import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { logCredentialCases } from './credentialCaseLog.js';
import { publishedMessageBatch } from './credentialReferenceSources.js';
import { identity, lengths, fake, routes, variants, verify } from './credentialSchemeCases.js';
import { layers } from './redactedLayerReplay.js';

export function registerSchemeRemainder(): void {
  for (const route of routes.slice(2)) {
    test(`colliding opaque and scheme classifications through ${route.name} fields`, { timeout: 600_000 }, async (t) => {
      let probes = 0;
      for (const shape of ['Signature', 'PrivateToken', 'SCRAM-SHA-256'].flatMap((name) => lengths.map((length) => ({
        word: variants(name)[0]!, token: fake.slice(0, length), padding: '', separator: ' ',
      })))) {
        for (const opaque of ['inherited', 'declared'] as const) probes += await verify(t, 'collision', route, shape, opaque);
      }
      t.diagnostic(`30 colliding source pairs and ${probes} assistant publications`);
    });
  }

  for (const [label, place] of [
    ['literal HTTP headers', (fields: Record<string, string>) => ({
      mcp_servers: { fixture: { url: 'http://127.0.0.1:9', http_headers: fields } },
    })],
    ['literal process environment', (fields: Record<string, string>) => ({ shell_environment_policy: { set: fields } })],
  ] as const) {
    test('ASCII credential terms / ' + label, async () => {
      const pairs = [['ToKen', 'TOKEN'], ['ſecret', 'SECRET'], ['Key', 'KEY']] as const;
      const inputs = pairs.flatMap(([lookalike, ascii], index) => [
        { name: 'X-Fixture-' + lookalike, value: 'test-value-0000-ordinary-' + index, secret: false },
        { name: 'X-Fixture-' + ascii, value: 'test-value-0000-secret-' + index, secret: true },
      ]);
      const config = place(Object.fromEntries(inputs.map(({ name, value }) => [name, value])));
      const messages = inputs.map(({ value }) => 'Memo=' + value + '.');
      const expected = inputs.map(({ value, secret }) => 'Memo=' + (secret ? '[REDACTED]' : value) + '.');
      assert.deepEqual(await publishedMessageBatch(config, {}, messages), expected);
      logCredentialCases('scheme', ['credential terms', label], messages.map((value, index) => [value, expected[index]!]));
    });
  }

  for (const masked of [false, true]) {
    for (const encode of [identity, encodeURIComponent]) {
      test(`reference-only URL components / ${masked ? 'file-backed' : 'visible'} / ${encode.name}`, async (t) => {
        const reference = '${UNSET}';
        const written = encode(reference);
        const href = 'http://fixture:' + written + '@127.0.0.1:9/x?q=' + written + '&literal=test-value-0000';
        const file = '.codex/config.toml';
        const home = await layers(t, { [file]: '[model_providers.fixture]\nmodel_catalog_url = ' + JSON.stringify(href) });
        const config = { model_providers: { fixture: { name: 'fixture', model_catalog_url: masked ? '[redacted]' : href } } };
        const origins = { 'model_providers.fixture.model_catalog_url': { name: { type: 'user', file: join(home, file), profile: null } } };
        const messages = [href, reference, written, 'test-value-0000'].map((value) => 'Memo=' + value + '.');
        const expected = ['Memo=[REDACTED].', messages[1]!, messages[2]!, 'Memo=[REDACTED].'];
        assert.deepEqual(await publishedMessageBatch(config, { HOME: home, CODEX_HOME: join(home, '.codex') }, messages, origins), expected);
        logCredentialCases('scheme', ['URL references', masked, encode.name], messages.map((value, index) => [value, expected[index]!]));
      });
    }
  }

  for (const [label, assignment, samples] of [
    ['proxy password', 'HTTPS_PROXY="http://${PART_A}${PART_B}:test-value-0000\\$literal@127.0.0.1:9/?q=\\${UNSET}"',
      ['test-value-0000$literal', 'test-value-0000\\$literal', '${UNSET}']],
    ['scheme token', 'OPENAI_API_KEY="${PART_A}${PART_B} test-value-0000\\$literal"',
      ['test-value-0000$literal', 'test-value-0000\\$literal', 'Bearer']],
  ] as const) {
    test('adjacent dotenv substitutions preserve the authored span / ' + label, async (t) => {
      const home = await layers(t, { '.codex/.env': 'PART_A="Be"\nPART_B="arer"\n' + assignment + '\n' });
      const messages = samples.map((value) => 'Memo=' + value + '.');
      const expected = ['Memo=[REDACTED].', 'Memo=[REDACTED].', messages[2]!];
      assert.deepEqual(await publishedMessageBatch({}, { HOME: home, CODEX_HOME: join(home, '.codex') }, messages), expected);
      logCredentialCases('scheme', ['dotenv substitutions', label], messages.map((value, index) => [value, expected[index]!]));
    });
  }
}
