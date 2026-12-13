import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { d56Reference } from './support/d56Reference.js';
import { layers } from './support/redactedLayerReplay.js';

const R = '[REDACTED]';
const auth = (value: string) => Buffer.from(value, 'utf8').toString('base64');
const probes = (text: string) => {
  const half = Math.ceil(text.length / 2);
  return [`Memo: ${text}.`, `Memo: ${text.slice(0, half - 1)}`, `Memo: ${text.slice(0, half)}`,
    [`Memo: ${text.slice(0, half)}`, text.slice(half) + '.'], text.slice(-half) + '! ordinary'] as const;
};
const expected = (text: string) => [`Memo: ${R}.`, probes(text)[1], `Memo: ${R}`, `Memo: ${R}.`, `${R}! ordinary`];

function projected(messages: readonly (string | readonly string[])[], spellings: readonly string[]) {
  return messages.map((message) => d56Reference((typeof message === 'string' ? [message] : message)
    .map((text) => ({ value: 0, text })), spellings).stream);
}

test('HTTP-like proxy URLs mask exact Basic tokens with lossy percent decoding and preserve ordinary spellings', async () => {
  const password = 'test+/ value=';
  const basic = 'Zml4dHVyZSBjbGllbnQrMTp0ZXN0Ky8gdmFsdWU9';
  assert.equal(basic, auth('fixture client+1:' + password));
  const bare = auth('fixture:test-value-0000-proxy');
  const lossy = auth(':test-value-0000-%�é&');
  const literal = 'Zml4dHVyZSUyMGNsaWVudCUyQjE6dGVzdCUyQiUyRiUyMHZhbHVlJTNE';
  assert.equal(literal, auth('fixture%20client%2B1:test%2B%2F%20value%3D'));
  const controls = [
    auth('fixture client+1:test-value-0000-proxy'),
    auth('fixture-socks:test-value-0000-proxy-socks'),
    auth('fixture-user-only:'),
    auth('fixture-empty-password:'),
    auth('fixture-npm:test-value-0000-proxy-npm'),
  ];
  const env = {
    HTTPS_PROXY: 'http://fixture%20client%2B1:test%2B%2F%20value%3D@proxy.example:3128',
    http_proxy: 'fixture:test-value-0000-proxy@proxy.42:3128',
    ALL_PROXY: 'https://:test-value-0000-%25%FF%C3%A9%26@proxy.example:3128',
    https_proxy: 'socks5://fixture-socks:test-value-0000-proxy-socks@proxy.example:3128',
    HTTP_PROXY: 'http://fixture-user-only@proxy.example:3128',
    all_proxy: 'http://fixture-empty-password:@proxy.example:3128',
    NPM_CONFIG_PROXY: 'http://fixture-npm:test-value-0000-proxy-npm@proxy.example:3128',
  };
  const messages = [...[basic, bare, lossy, literal].flatMap(probes), ...controls.map((value) => `Basic ${value}`), 'test-value-0000-proxy-socks'];
  const shown = await publishedMessageBatch({}, env, messages);
  assert.deepEqual(shown, [...[basic, bare, lossy, literal].flatMap(expected), ...controls.map((value) => `Basic ${value}`), R]);
  for (const value of [basic, bare, lossy, literal]) assert.equal(shown.join('\n').includes(value), false);
});

interface ProxyCase {
  readonly label: string;
  readonly value: string;
  readonly decoded: string;
  readonly raw: string;
  readonly literalBasic?: true;
  readonly decodedBasic?: false;
  readonly rejected?: true;
  readonly otherBasic?: string;
}
const proxyGrammar: readonly ProxyCase[] = [
  { label: 'numeric final host label', value: 'http://fixture:test-value-%30%30-regname@proxy.42:3128', decoded: 'test-value-00-regname', raw: 'test-value-%30%30-regname', literalBasic: true },
  { label: 'IPv4', value: 'https://fixture:test-value-%30%30-ipv4@127.0.0.1:9', decoded: 'test-value-00-ipv4', raw: 'test-value-%30%30-ipv4', literalBasic: true },
  { label: 'IPv6', value: 'http://fixture:test-value-%30%30-ipv6@[::1]:9', decoded: 'test-value-00-ipv6', raw: 'test-value-%30%30-ipv6', literalBasic: true },
  { label: 'UTF-8 path', value: 'http://fixture:test-value-%30%30-path@proxy.invalid/café', decoded: 'test-value-00-path', raw: 'test-value-%30%30-path' },
  { label: 'query and fragment', value: 'http://fixture:test-value-%30%30-query@proxy.invalid?zone=東京#public', decoded: 'test-value-00-query', raw: 'test-value-%30%30-query' },
  { label: 'empty port', value: 'http://fixture:test-value-%30%30-port@proxy.invalid:', decoded: 'test-value-00-port', raw: 'test-value-%30%30-port' },
  { label: 'implicit HTTP authority', value: 'fixture:test-value-%30%30-bare@proxy.invalid:9', decoded: 'test-value-00-bare', raw: 'test-value-%30%30-bare', literalBasic: true },
  { label: 'lossy percent and malformed escape', value: 'http://fixture:test-value-%FF%ZZ@proxy.invalid', decoded: 'test-value-�%ZZ', raw: 'test-value-%FF%ZZ', literalBasic: true },
  { label: 'SOCKS', value: 'socks5://fixture:test-value-%30%30-socks@proxy.invalid:9', decoded: 'test-value-00-socks', raw: 'test-value-%30%30-socks', decodedBasic: false },
  { label: 'uppercase SOCKS', value: 'SOCKS5://fixture:test-value-%30%30-upper@proxy.invalid:9', decoded: 'test-value-00-upper', raw: 'test-value-%30%30-upper', decodedBasic: false },
  { label: 'path with a space', value: 'http://fixture:test-value-%30%30-suffix@proxy.invalid/bad path', decoded: 'test-value-00-suffix', raw: 'test-value-%30%30-suffix' },
  { label: 'Unicode padding', value: '\u0085http://fixture:test-value-%30%30-padded@proxy.invalid:9\u0085', decoded: 'test-value-00-padded', raw: 'test-value-%30%30-padded', literalBasic: true },
  { label: 'multiple at signs with a numeric final host label', value: 'http://fixture:test-value-%30%30-first@route@proxy.42:9', decoded: 'test-value-00-first@route', raw: 'test-value-%30%30-first@route', otherBasic: 'fixture:test-value-00-first' },
  { label: 'rejected host', value: 'http://fixture:test-value-%30%30-invalid@bad host', decoded: 'test-value-00-invalid', raw: 'test-value-%30%30-invalid', rejected: true, decodedBasic: false },
];

for (const { label, value, decoded, raw, decodedBasic, literalBasic, otherBasic, rejected } of proxyGrammar) {
  test(`proxy ${label} masks the forms its consumers use`, async () => {
    const basic = auth('fixture:' + decoded);
    const literal = 'Basic ' + auth('fixture:' + raw);
    const control = 'Basic ' + auth('another-user:' + decoded);
    const pairs = otherBasic === undefined ? [] : [['Basic ' + auth(otherBasic), 'Basic ' + R]];
    assert.deepEqual(await publishedMessageBatch({}, { HTTPS_PROXY: value }, [
      decoded, raw, value, basic, 'Basic ' + basic, literal, ...pairs.map(([input]) => input!), control,
    ]), [
      rejected ? decoded : R, rejected ? raw : R, rejected ? value : value.replace(raw, R),
      decodedBasic === false ? basic : R, 'Basic ' + (decodedBasic === false ? basic : R),
      literalBasic ? 'Basic ' + R : literal, ...pairs.map(([, expected]) => expected!), control,
    ]);
  });
}

test('Rama masks an eligible literal password whose decoded value is below the floor', async () => {
  const literal = '%37%58%71%33';
  const basic = auth('fixture:' + literal);
  const controls = ['7Xq3', auth('fixture:7Xq3'), 'proxy.example'];
  const shown = await publishedMessageBatch({}, { HTTP_PROXY: `http://fixture:${literal}@proxy.example:9` },
    [...probes(literal), ...probes(basic), ...controls]);
  assert.deepEqual(shown, [...expected(literal), ...expected(basic), ...controls]);
});

test('an invalid escape in the final-only userinfo leaves its would-be Basic visible', async () => {
  const first = 'test-value-00-firstx';
  const raw = 'test-value-%30%30-firstx';
  const rejected = 'route%ZZ';
  const final = auth(`fixture:${first}@${rejected}`);
  const control = 'proxy.42';
  assert.deepEqual(await publishedMessageBatch({}, { HTTPS_PROXY: `http://fixture:${raw}@${rejected}@${control}:9` }, [
    `Basic ${auth('fixture:' + first)}`, `Basic ${final}`, raw, rejected, control,
  ]), [`Basic ${R}`, `Basic ${final}`, R, rejected, control]);
});

test('MCP and enterprise OAuth derive only the RFC 6749 Basic and form spellings from each configured pair', async () => {
  const id = 'fixture client+1';
  const secret = 'test+/ value=';
  const basic = 'Zml4dHVyZStjbGllbnQlMkIxOnRlc3QlMkIlMkYrdmFsdWUlM0Q=';
  const form = 'test%2B%2F+value%3D';
  assert.equal(basic, auth('fixture+client%2B1:' + form));
  const adjacent = 'fixture%2Fsecond%26%C3%A9';
  const adjacentForm = 'test-value-0000-adjacent%25%26%C3%A9%2B';
  const enterpriseId = 'fixture+organization%25';
  const enterpriseForm = 'test-value-0000-idp%26%2F+%C3%A9';
  const secrets = [basic, form, auth(adjacent + ':' + adjacentForm), adjacentForm, auth(enterpriseId + ':' + enterpriseForm), enterpriseForm];
  const controls = [auth(id + ':' + secret), auth(adjacent + ':' + form), auth(':' + form),
    auth(':test-value-0000-no-id%2B'), auth(':test-value-0000-empty-id%2B'), 'https://fixture.invalid/mcp'].map((value) => `Public: ${value}.`);
  const server = (oauth: object) => ({ url: 'https://fixture.invalid/mcp', oauth });
  const config = {
    mcp_servers: {
      first: server({ client_id: id, client_secret: secret }),
      adjacent: server({ client_id: 'fixture/second&é', client_secret: 'test-value-0000-adjacent%&é+' }),
      noId: server({ client_secret: 'test-value-0000-no-id+' }),
      emptyId: server({ client_id: '', client_secret: 'test-value-0000-empty-id+' }),
      noSecret: server({ client_id: 'public-client' }),
      emptySecret: server({ client_id: 'public-client', client_secret: '' }),
    },
    mcp_enterprise_managed_auth: { idp: {
      issuer: 'https://fixture.invalid', client_id: 'fixture organization%', client_secret: 'test-value-0000-idp&/ é',
    } },
  };
  const messages = secrets.flatMap(probes);
  const shown = await publishedMessageBatch(config, {}, [...messages, ...controls, 'test-value-0000-no-id+', 'test-value-0000-empty-id+']);
  const raw = [secret, 'test-value-0000-adjacent%&é+', 'test-value-0000-idp&/ é', 'test-value-0000-no-id+', 'test-value-0000-empty-id+'];
  assert.deepEqual(shown, [...projected(messages, [...secrets, ...raw]), ...controls, R, R]);
  for (const value of secrets) assert.equal(shown.join('\n').includes(value), false);
});

test('MCP and enterprise account refresh tokens mask the forms Codex sends in token requests', async (t) => {
  const accountRefresh = 'test-value-0000-account+/= &é';
  const mcpRefresh = 'test-value-0000-mcp+/%=&é';
  const secondRefresh = 'test-value-0000-mcp-second&+';
  const account = 'fixture-workspace';
  const idToken = 'eyJhbGciOiJFUzI1NiJ9.' + Buffer.from(JSON.stringify({
    iss: 'https://fixture.invalid', sub: 'fixture-user', aud: 'fixture-account', exp: 1,
    'https://api.openai.com/auth': { chatgpt_user_id: 'fixture-user', chatgpt_account_id: account },
  })).toString('base64url') + '.signature';
  const home = await layers(t, {
    '.codex/auth.json': JSON.stringify({ auth_mode: 'chatgpt', tokens: {
      id_token: idToken, access_token: 'test-value-0000-access', refresh_token: accountRefresh,
      account_id: account, login_owner_id: 'fixture-completed-login',
      oauth_provenance: { issuer: 'https://fixture.invalid', client_id: 'fixture-account' },
    } }),
    '.codex/.credentials.json': JSON.stringify({
      first: { server_name: 'first', client_id: 'fixture-client', refresh_token: mcpRefresh },
      second: { server_name: 'second', refresh_token: secondRefresh },
    }),
  });
  const config = {
    cli_auth_credentials_store: 'file', mcp_oauth_credentials_store: 'file',
    mcp_enterprise_managed_auth: { idp: { issuer: 'https://fixture.invalid', client_id: 'fixture-account' } },
    mcp_servers: { first: { url: 'https://fixture.invalid/mcp', auth: 'ema_auth',
      oauth: { client_id: 'fixture-client', authorization_server_issuer: 'https://fixture.invalid' } } },
  };
  const forms = ['test-value-0000-account%2B%2F%3D+%26%C3%A9', 'test-value-0000-mcp%2B%2F%25%3D%26%C3%A9', 'test-value-0000-mcp-second%26%2B'];
  const messages = forms.flatMap(probes);
  const shown = await publishedMessageBatch(config, { HOME: home, CODEX_HOME: join(home, '.codex') }, [...messages, account]);
  assert.deepEqual(shown, [...projected(messages, [...forms, accountRefresh, mcpRefresh, secondRefresh]), account]);
  for (const value of forms) assert.equal(shown.join('\n').includes(value), false);
});

test('file-mode gateway OAuth refresh tokens mask the WHATWG form representation', async (t) => {
  const home = await layers(t, { '.codex/secrets/gateway_oauth.json': JSON.stringify({
    first: { authorization_id: 'fixture-one', refresh_token: 'test-value-0000-gateway+/= &é' },
    second: { refresh_token: 'test-value-0000-gateway-second&+=/' },
  }) });
  const config = { model_providers: { fixture: {
    name: 'Fixture gateway', gateway_oauth: { credentials_store: 'file', client_id: 'fixture-client',
      authorization_url: 'https://fixture.invalid/authorize', token_url: 'https://fixture.invalid/token' },
  } } };
  const forms = ['test-value-0000-gateway%2B%2F%3D+%26%C3%A9', 'test-value-0000-gateway-second%26%2B%3D%2F'];
  const messages = forms.flatMap(probes);
  const shown = await publishedMessageBatch(config, { HOME: home, CODEX_HOME: join(home, '.codex') },
    [...messages, 'fixture-one', 'test-value-0000-ordinary%26%2B']);
  assert.deepEqual(shown, [...projected(messages, [...forms, 'test-value-0000-gateway+/= &é', 'test-value-0000-gateway-second&+=/']),
    'fixture-one', 'test-value-0000-ordinary%26%2B']);
  for (const value of forms) assert.equal(shown.join('\n').includes(value), false);
});

test('Google authorized-user RAPT tokens mask the quote_plus spelling in a refresh body', async (t) => {
  const text = 'test-value-0000-rapt+/= &é';
  const form = 'test-value-0000-rapt%2B%2F%3D+%26%C3%A9';
  const home = await layers(t, { 'account.json': JSON.stringify({ type: 'authorized_user', client_id: 'fixture',
    client_secret: 'test-value-0000-google-client', refresh_token: 'test-value-0000-google-refresh', rapt_token: text }) });
  const ordinary = 'resource%2Bdescriptor';
  const shown = await publishedMessageBatch({}, { HOME: home, CODEX_HOME: join(home, '.codex'), GOOGLE_APPLICATION_CREDENTIALS: join(home, 'account.json') },
    [text, ...probes(form), ordinary]);
  assert.deepEqual(shown, [R, ...projected(probes(form), [text, form]), ordinary]);
  assert.equal(shown.join('\n').includes(form), false);
});
