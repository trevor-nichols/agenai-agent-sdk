// ------------------------------------------------------------------------------------------------
//                credentialSchemeProvenance.test.ts - Public credential learning from MCP entries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CursorProviderOptions } from '../src/node/index.js';
import { collect, events, open, turn } from './support.js';
import { local } from './support/installed.js';

const url = 'http://127.0.0.1:1/mcp';

async function published(t: TestContext, text: string, options: CursorProviderOptions, project?: string) {
  const app = await local(t, async (send) => { await send({ type: 'text-delta', text }); });
  if (project !== undefined) {
    const directory = join(app.input.workingDirectory, '.cursor');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'mcp.json'), project);
  }
  const { registry, instance } = await open({ ...options, sdk: app.sdk, settingSources: project === undefined ? [] : ['project'] });
  try {
    const session = await instance.adapter.createSession(app.input);
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(app.sent.length, 1);
    return rows.flatMap((row) => row.type === 'content.delta' && row.payload.streamKind === 'assistant_text'
      ? [row.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

const header = (name: string, value: string) => ({ relay: { url, headers: { [name]: value } } });

test('an ordinary header cannot weaken a declared value', async (t) => {
  const value = 'Bearer abcdef';
  const text = 'note: Bearer a';
  const declared = { extraSecretValues: [value] };
  const ordinary = { mcpServers: header('X-Note', value) };
  assert.equal(await published(t, text, declared), 'note: [REDACTED]');
  assert.equal(await published(t, text, ordinary), text);
  assert.equal(await published(t, text, { ...ordinary, ...declared }), 'note: [REDACTED]');
});

test('an independently learned scheme value and its declaration both retain their protection', async (t) => {
  const value = 'Bearer abcdef';
  const mcp = { mcpServers: header('Authorization', value) };
  const prefix = 'note: Bearer a';
  const middle = 'abc in the inventory';
  assert.equal(await published(t, prefix, mcp), prefix);
  assert.equal(await published(t, middle, mcp), '[REDACTED] in the inventory');
  const both = { ...mcp, extraSecretValues: [value] };
  assert.equal(await published(t, prefix, both), 'note: [REDACTED]');
  assert.equal(await published(t, middle, both), '[REDACTED] in the inventory');
});

test('Authorization first words retain base64 padding even when more words follow', async (t) => {
  const padded = 'test-value-0000==';
  const text = 'say ' + padded + ' today.';
  for (const name of ['Authorization', 'Proxy-Authorization']) {
    for (const tail of ['', ' ${MS010_FIXTURE_UNSET}', ' fixture-one', ' fixture-one fixture-two']) {
      await t.test(name + tail, async (row) => {
        assert.equal(await published(row, text, { mcpServers: header(name, padded + tail) }), 'say [REDACTED] today.');
      });
    }
  }
});

test('escaped padding does not contribute to a scheme token', async (t) => {
  const text = '\\t denotes a tab.';
  for (const value of ['Signature t', 'Signature x\t', 'Signature t\t', '\tSignature t\t']) {
    await t.test(JSON.stringify(value), async (row) => {
      assert.equal(await published(row, text, { mcpServers: header('Authorization', value) }), text);
    });
  }
  const options = { mcpServers: header('Authorization', '\tSignature t\t') };
  assert.equal(await published(t, 'note: \\tSignature t', options), 'note: [REDACTED]');
});

test('unregistered single-token words need the longer token threshold outside Authorization', async (t) => {
  const text = 'Check inventory today.';
  const ordinary = 'inventory-control-0000';
  const note = 'Check [REDACTED] today.';
  for (const scheme of ['Token', 'ApiKey', 'Api-Key', 'Api-Token']) {
    await t.test('credential name: ' + scheme, async (row) => {
      assert.equal(await published(row, text, { mcpServers: header('X-Auth-Mode', scheme + ' inventory') }), text);
    });
    await t.test('ordinary name: ' + scheme, async (row) => {
      assert.equal(await published(row, note, { mcpServers: header('X-Note', scheme + ' ' + ordinary) }), note);
    });
  }
  for (const [name, scheme] of [['X-Auth-Mode', 'Signature'], ['Authorization', 'Api-Token']] as const) {
    assert.equal(await published(t, text, { mcpServers: header(name, scheme + ' inventory') }), 'Check [REDACTED] today.');
  }
});

test('substituted bytes cannot complete reference syntax in a project MCP header', async (t) => {
  const variable = 'MS010_REFERENCE_FRAGMENT';
  process.env[variable] = '{LABEL:-inventory}';
  t.after(() => { delete process.env[variable]; });
  for (const prefix of ['x', '$']) {
    await t.test('prefix ' + prefix, async (row) => {
      const mcpServers = header('X-Auth-Mode', prefix + '${' + variable + '}');
      const text = 'Please check inventory today. Header: ' + prefix + '{LABEL:-inventory}.';
      assert.equal(await published(row, text, {}, JSON.stringify({ mcpServers })),
        'Please check inventory today. Header: [REDACTED].');
    });
  }
});

test('an OAuth client secret leaves a genuine scheme default public', async (t) => {
  const variable = 'MS010_OAUTH_UNSET';
  const text = String.raw`Please use Negotiate or N\u0065gotiate today. Secret: fixture-Negotiate.`;
  const shown = String.raw`Please use Negotiate or N\u0065gotiate today. Secret: [REDACTED].`;
  for (const clientSecret of ['fixture-Negotiate', 'fixture-${' + variable + ':-Negotiate}']) {
    await t.test(clientSecret, async (row) => {
      const mcpServers = { relay: { url, auth: { CLIENT_ID: 'fixture-client', CLIENT_SECRET: clientSecret } } };
      const project = JSON.stringify({ mcpServers }).replace('Negotiate', String.raw`N\u0065gotiate`);
      assert.equal(await published(row, text, {}, project), shown);
    });
  }
});

test('Authorization recognizes the literal first word after an empty default or within a default', async (t) => {
  const first = 'fixture-first-value-0000==';
  const value = first + ' fixture-second-word';
  for (const name of ['Authorization', 'Proxy-Authorization']) for (const entry of [
    '${MS010_FIRST_WORD_UNSET:-}' + value, '${MS010_FIRST_WORD_UNSET:-' + value + '}',
  ]) {
    await t.test(name + ': ' + entry, async (row) => {
      const project = JSON.stringify({ mcpServers: header(name, entry) });
      assert.equal(await published(row, 'Use ' + first + ' today.', {}, project), 'Use [REDACTED] today.');
    });
  }
});

test('a default Cursor leaves written out protects its scheme token and JSON spelling', async (t) => {
  const token = 'fixture/abcdefghijk';
  const spelling = String.raw`fixture\u002fabcdefghijk`;
  for (const name of ['Authorization', 'X-Auth-Mode', 'X-Note']) {
    const servers = header(name, '${MS010_DEFAULT_UNSET-Bearer ' + token + '}');
    await t.test('inline ' + name, async (row) => {
      assert.equal(await published(row, 'Use ' + token + ' today.', { mcpServers: servers }), 'Use [REDACTED] today.');
    });
    await t.test('project ' + name, async (row) => {
      const project = JSON.stringify({ mcpServers: servers }).replace(token, spelling);
      assert.equal(await published(row, `Use ${token} or ${spelling} today.`, {}, project), 'Use [REDACTED] or [REDACTED] today.');
    });
  }
});

test('an uppercase bare dollar value is literal in OAuth and header configuration', async (t) => {
  const literal = '$MS010_FIXTURE_LABEL';
  const text = 'Use ' + literal + ' today.';
  process.env.MS010_FIXTURE_LABEL = 'fixture-expanded-label';
  t.after(() => { delete process.env.MS010_FIXTURE_LABEL; });
  for (const entry of [literal, '${MS010_DEFAULT_UNSET:-' + literal + '}', '${MS010_DEFAULT_UNSET-' + literal + '}']) {
    await t.test(entry, async (row) => {
      const oauth = { relay: { url, auth: { CLIENT_ID: 'fixture-client', CLIENT_SECRET: entry } } };
      for (const [mcpServers, ordinary] of [[oauth, false], [header('X-Auth-Mode', entry), false], [header('X-Note', entry), true]] as const) {
        const project = JSON.stringify({ mcpServers });
        const unchanged = 'Use fixture-expanded-label today.';
        assert.equal(await published(row, text + unchanged, {}, project),
          (ordinary ? text : 'Use [REDACTED] today.') + unchanged);
      }
    });
  }
  const project = JSON.stringify({ mcpServers: header('X-Note', '${MS010_DEFAULT_UNSET_TOKEN:-' + literal + '}') });
  assert.equal(await published(t, text, {}, project), 'Use [REDACTED] today.');
});

test('D56 counts only the token after a scheme in an authored default', async (t) => {
  const value = 'Signature abcdefgh';
  const entry = '${MS010_DEFAULT_UNSET:-' + value + '}';
  const project = JSON.stringify({ mcpServers: header('Authorization', entry) }).replace('Signature', String.raw`Signa\u0074ure`);
  for (const scheme of ['Signature', String.raw`Signa\u0074ure`]) {
    for (const prefix of [scheme + ' ', scheme + ' abc', scheme + ' abcd']) {
      await t.test(prefix, async (row) => {
        const text = 'Use ' + prefix;
        assert.equal(await published(row, text, {}, project), prefix.endsWith('abcd') ? 'Use [REDACTED]' : text);
      });
    }
  }
});

test('authored JSON escapes follow the effective scheme across a default boundary', async (t) => {
  const token = 'fixture/default-token-0000';
  const config = 'Signature ${MS010_DEFAULT_UNSET:-' + token + '}';
  const project = JSON.stringify({ mcpServers: header('Authorization', config) })
    .replace('Signature', String.raw`Signa\u0074ure`).replace(token, String.raw`fixture\u002fdefault-token-0000`);
  const prefix = String.raw`Use Signa\u0074ure `;
  assert.equal(await published(t, prefix, {}, project), prefix);
  assert.equal(await published(t, prefix + String.raw`fixture\u002fdefault-token-0000 today.`, {}, project), 'Use [REDACTED] today.');
});
