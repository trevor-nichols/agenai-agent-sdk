import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { codexRecord } from '../src/node/protocol.js';
import { replay } from './support/credentialDifferential.js';
import { type PlantingInstanceInput, withPlantingInstance } from './support/displayPlanting.js';
import { configRead, messageTurn, piece, scriptedTurn, streams } from './support/displayScriptedTurns.js';
import { codexFixtureHostPath } from './support/hostInputs.js';
import { playTurn } from './support/plantedTurns.js';
import { layers } from './support/redactedLayerReplay.js';
import { createSeamsInstance, recordedCodex, sentRequests } from './support/seamsInstance.js';

async function echo(input: PlantingInstanceInput, pieces: readonly string[], expected: string, secrets: readonly string[], tool = false,
  project?: string) {
  const turn = tool ? scriptedTurn(pieces.map((delta) => piece('item/commandExecution/outputDelta', { itemId: 'fixture-command', delta })))
    : messageTurn(pieces);
  const run = await replay({ harnessLogin: true, withoutCredentials: true, policy: true, ...input, turnsByPrompt: { echo: turn } },
    async (codex) => {
      if (project !== undefined) await writeFile(join(codex.workingDirectory, '.codex/config.toml'), project);
      const turn = await playTurn(codex, 'echo');
      assert.equal(turn.failure, undefined);
      return turn.published;
    });
  assert.equal(Object.values(streams(run.published)).join(''), expected);
  for (const secret of secrets) assert.equal(JSON.stringify([run.published, run.callbacks, run.stderr]).includes(secret), false);
}

const refusal = ({ id }: { id: string | number }) => ({ id, error: { code: -32603, message: 'Invalid configuration type' } });

async function requirements(t: TestContext, document: string) {
  const path = codexFixtureHostPath('/etc/codex/requirements.toml')!;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, document);
  t.after(() => rm(path, { force: true }));
}

async function untraced(input: PlantingInstanceInput, expected: string) {
  await withPlantingInstance({ withoutCredentials: true, harnessLogin: true, ...input }, async (codex) => {
    const result = await codex.instance.checkReadiness();
    assert.equal(result.status, 'ready');
    const protection = codexRecord(codexRecord(result.diagnostics?.data).outputProtection);
    assert.equal(protection.status, 'partial');
    assert.ok(Array.isArray(protection.sites) && protection.sites.includes(expected), JSON.stringify(protection));
  });
}

test('browser use request headers are masked on the first fresh turn at the named-map floor', async () => {
  const secret = 'test-value-0000-browser-header';
  const names = ['x-company-token', 'Accept-Language', 'X-Short'];
  const values = [secret, 'en-US,en;q=0.9', 'en-US'];
  const neighbour = 'test-value-0000-browser-neighbour';
  const pairs = names.map((name, index) => ({ name, value: values[index]! }));
  await echo({ answers: {
    'configRequirements/read': ({ id }) => ({ id, result: { requirements: {
      browserUse: { extension: { requestHeaders: pairs }, origins: { [neighbour]: { access: 'allow' } } },
    } } }),
  } }, [`${names[0]}=${values[0]}; ${names[1]}=${values[1]}; ${names[2]}=${values[2]}; Origin=${neighbour}.`],
  `${names[0]}=[REDACTED]; ${names[1]}=[REDACTED]; ${names[2]}=${values[2]}; Origin=${neighbour}.`, values.slice(0, 2));
});

test('readable browser requirements mask the authored spelling of an effective header', async (t) => {
  const secret = 'test-value-0000-authored-browser';
  const authored = String.raw`test\u002dvalue-0000-authored-browser`;
  const control = 'test-value-0000-public-neighbour';
  const document = `[[browser_use.extension.request_headers]]\nname = "x-company-token"\nvalue = "${authored}"\n`
    + `[config_server]\nurl = "https://${control}.invalid"\n`;
  await requirements(t, document);
  await echo({ answers: { 'configRequirements/read': ({ id }) => ({ id, result: { requirements: {
    browserUse: { extension: { requestHeaders: [{ name: 'x-company-token', value: secret }] } },
  } } }) } }, [document + secret], document.replace(authored, '[REDACTED]') + '[REDACTED]', [secret, authored], true);
});

test('a lowercase marker-shaped browser header and its TOML escape are both credentials', async (t) => {
  const literal = '[redacted]';
  const authored = String.raw`\u005bredacted]`;
  const document = `[[browser_use.extension.request_headers]]\nname = "x-company-token"\nvalue = "${authored}"\n`
    + '[config_server]\nurl = "https://fixture.invalid"\n';
  await requirements(t, document);
  await echo({ answers: { 'configRequirements/read': ({ id }) => ({ id, result: { requirements: {
    browserUse: { extension: { requestHeaders: [{ name: 'x-company-token', value: literal }] } },
  } } }) } }, [document + literal], document.replace(authored, '[REDACTED]') + '[REDACTED]', [literal, authored], true);
});

for (const method of ['config/read', 'configRequirements/read']) {
  test(`readable requirements mask browser, network and OAuth values when ${method} is refused`, async (t) => {
    const browser = 'test-value-0000-local-browser';
    const network = 'test-value-0000-local-network';
    const oauth = 'test-value-0000-local-oauth';
    const document = `[[browser_use.extension.request_headers]]\nname = "x-browser"\nvalue = "${browser}"\n`
      + `[[network_proxy.header_injections]]\nhost = "fixture.invalid"\n[network_proxy.header_injections.headers]\nx-network = "${network}"\n`
      + `[config_server.oauth]\ntoken_url = "https://fixture.invalid/token?client_assertion=${oauth}"\n`;
    await requirements(t, document);
    await echo({ answers: { [method]: refusal } }, [document], [browser, network, oauth]
      .reduce((text, secret) => text.replace(secret, '[REDACTED]'), document), [browser, network, oauth], true);
  });
}

test('the probe stderr callback masks a wire requirements header printed during startup', async () => {
  const secret = 'test-value-0000-probe-browser';
  let sent = false;
  const received: string[] = [];
  await withPlantingInstance({ withoutCredentials: true, harnessLogin: true,
    onStderr: (chunk) => { received.push(Buffer.from(chunk).toString()); },
    react: (message, peer) => {
      if (!sent && 'method' in message && message.method === 'config/read') {
        sent = true;
        peer.writeStderr(`Probe startup x-browser: ${secret}.\n`);
      }
      return undefined;
    },
    answers: { 'configRequirements/read': ({ id }) => ({ id, result: { requirements: {
      browserUse: { extension: { requestHeaders: [{ name: 'x-browser', value: secret }] } },
    } } }) },
  }, async (codex) => { assert.equal((await codex.instance.checkReadiness()).status, 'ready'); });
  assert.equal(received.join(''), 'Probe startup x-browser: [REDACTED].\n');
});

for (const path of ['network_proxy', 'experimental_network', 'permissions.network']) {
  test(`readable ${path} requirements mask injected headers and keep the five-character value and host`, async (t) => {
    const secret = 'test-value-0000-managed-injection';
    const host = 'managed-proxy.example.invalid';
    const escaped = String.raw`test\u002dvalue-0000-managed-injection`;
    await requirements(t, `[[${path}.header_injections]]\nhost = "${host}"\nmethods = ["POST"]\npath_prefixes = ["/console/v1"]\n`
      + `[${path}.header_injections.headers]\nx-company-token = "${escaped}"\nx-statsig-change-source = "codex"\n`);
    await echo({}, [`Header x-company-token: ${secret}. File: ${escaped}. x-statsig-change-source: codex. Host: ${host}.`],
      `Header x-company-token: [REDACTED]. File: [REDACTED]. x-statsig-change-source: codex. Host: ${host}.`, [secret, escaped]);
  });
}

test('readiness names the untraced managed header injection when requirements are unavailable', async () => {
  await untraced({ answers: { 'configRequirements/read': ({ id }) => ({ id, result: { requirements: { network: { enabled: true } } } }) } },
    'requirements.network.header_injections[].headers');
});

test('readiness names config-server OAuth credentials as untraced when the local requirements configure sign-in', async (t) => {
  await requirements(t, '[config_server]\nurl = "https://fixture.invalid/bundle"\n[config_server.oauth]\n'
    + 'authorization_url = "https://fixture.invalid/authorize"\ntoken_url = "https://fixture.invalid/token"\nclient_id = "fixture"\n');
  await untraced({}, 'requirements.config_server.oauth (keyring)');
});

test('readiness names the default gateway OAuth keyring as untraced', async () => {
  await untraced({ answers: { 'config/read': configRead(() => ({ model_providers: { fixture: {
    name: 'Fixture gateway', gateway_oauth: {
      authorization_url: 'https://fixture.invalid/authorize', token_url: 'https://fixture.invalid/token', client_id: 'fixture',
    },
  } } })) } }, 'model_providers.*.gateway_oauth (keyring)');
});

test('a failed config/read masks an authored literal from a parsable project layer on the first turn', async (t) => {
  const secret = 'test-value-0000-rejected-layer';
  const document = `model = 5\n[mcp_servers.fixture]\nurl = "https://fixture.invalid/mcp"\n[mcp_servers.fixture.http_headers]\nX-Api-Key = "${secret}"\n`;
  await echo({ env: { CODEX_HOME: await layers(t, {}) }, answers: { 'config/read': refusal } }, [document], document.replace(secret, '[REDACTED]'),
    [secret], true, document);
});

test('a successful config/read leaves an overridden project layer literal visible', async (t) => {
  const old = 'test-value-0000-overridden-layer';
  const current = 'test-value-0000-effective-layer';
  const document = `[mcp_servers.fixture]\nurl = "https://fixture.invalid/mcp"\n[mcp_servers.fixture.http_headers]\nX-Api-Key = "${old}"\n`;
  await echo({ env: { CODEX_HOME: await layers(t, {}) }, answers: {
    'config/read': (request, cwd) => configRead(() => ({ mcp_servers: { fixture: {
      url: 'https://fixture.invalid/mcp', http_headers: { 'X-Api-Key': current },
    } } }), {
      'mcp_servers.fixture.http_headers.X-Api-Key': { name: { type: 'project', dotCodexFolder: join(cwd, '.codex') }, version: 'project' },
    })(request, cwd),
  } }, [`File: ${old}. Config: ${current}.`], `File: ${old}. Config: [REDACTED].`, [current], false, document);
});

for (const marker of ['repository directory with HEAD', 'worktree file', 'absolute marker and an outer Git root', 'relative marker']) {
  test(`a refused config read masks an enclosing project layer found using ${marker}`, async (t) => {
    const secret = 'test-value-0000-enclosing-project-literal';
    const policy = `[mcp_servers.fixture]\nurl = "https://fixture.invalid/mcp"\n[mcp_servers.fixture.http_headers]\nX-Api-Key = "${secret}"\n`;
    const markers = marker === 'absolute marker and an outer Git root' ? ['/package.json', '.git']
      : marker === 'relative marker' ? ['package.json', '.git'] : undefined;
    const root = await layers(t, markers === undefined ? {} : { 'config.toml': `project_root_markers = ${JSON.stringify(markers)}\n` });
    const tool = scriptedTurn([piece('item/commandExecution/outputDelta', { itemId: 'fixture-command', delta: policy })]);
    const run = await replay({ withoutCredentials: true, harnessLogin: true, env: { CODEX_HOME: root },
      turnsByPrompt: { nested: tool }, answers: { 'config/read': refusal } }, async (codex) => {
      const outer = join(codex.workingDirectory, 'repository');
      const inner = join(outer, 'nested');
      await mkdir(join(inner, '.git'), { recursive: true });
      if (markers !== undefined) {
        await writeFile(join(marker === 'relative marker' ? outer : inner, 'package.json'), '{}');
      }
      await mkdir(join(outer, '.codex'));
      if (marker === 'worktree file') {
        await writeFile(join(outer, '.git'), 'gitdir: /fixture/worktrees/nested\n');
      } else {
        await mkdir(join(outer, '.git'));
        await writeFile(join(outer, '.git/HEAD'), 'ref: refs/heads/main\n');
      }
      await writeFile(join(outer, '.codex/config.toml'), policy);
      const turn = await playTurn({ ...codex, workingDirectory: inner }, 'nested');
      assert.equal(turn.failure, undefined);
      return turn.published;
    });
    assert.equal(Object.values(streams(run.published)).join(''), policy.replace(secret, '[REDACTED]'));
  });
}

test('a reference-only MCP Authorization header and a short ordinary variable stay visible', async () => {
  const reference = 'Bearer ${SHORT}';
  const secret = 'test-value-0000-auth-control';
  await echo({ env: { SHORT: 'short-ordinary' }, answers: {
    'config/read': configRead(() => ({ mcp_servers: { fixture: {
      url: 'https://fixture.invalid/mcp', http_headers: { Authorization: reference, 'X-Api-Key': secret },
    } } })),
  } }, [`Header: ${reference}. Variable: short-ordinary. Control: ${secret}.`],
  `Header: ${reference}. Variable: short-ordinary. Control: [REDACTED].`, [secret]);
});

const OAUTH_QUERY = 'test-value-0000-oauth-query';
const OAUTH_ISSUER = 'https://fixture.invalid/authorize';
const OAUTH_ENDPOINT = 'https://fixture.invalid/token?client_assertion=';

test('a gateway OAuth endpoint echo masks its query value and retains the public URLs', async () => {
  await echo({ answers: { 'config/read': configRead(() => ({ model_providers: { fixture: {
    name: 'Fixture gateway',
    gateway_oauth: { authorization_url: OAUTH_ISSUER, token_url: OAUTH_ENDPOINT + OAUTH_QUERY, client_id: 'fixture' },
  } } })) } }, [`Issuer: ${OAUTH_ISSUER}. Token: ${OAUTH_ENDPOINT + OAUTH_QUERY}.`],
  `Issuer: ${OAUTH_ISSUER}. Token: ${OAUTH_ENDPOINT}[REDACTED].`, [OAUTH_QUERY], true);
});

test('config-server OAuth endpoints in readable requirements mask the query value and retain the public URLs', async (t) => {
  await requirements(t, `[config_server]\nurl = "https://fixture.invalid"\n[config_server.oauth]\nclient_id = "fixture"\n`
    + `authorization_url = "${OAUTH_ISSUER}"\ntoken_url = "${OAUTH_ENDPOINT + OAUTH_QUERY}"\n`);
  await echo({}, [`Issuer: ${OAUTH_ISSUER}. Token: ${OAUTH_ENDPOINT + OAUTH_QUERY}.`],
    `Issuer: ${OAUTH_ISSUER}. Token: ${OAUTH_ENDPOINT}[REDACTED].`, [OAUTH_QUERY], true);
});

test('readiness names config-server OAuth endpoint credentials when the system requirements cannot be parsed', async (t) => {
  await requirements(t, '[config_server.oauth\n');
  await untraced({}, 'requirements.config_server.oauth endpoint URLs (unread)');
});

test('readiness keeps local-only sites untraced after the local deadline and a successful wire read', async (t) => {
  const open = fs.promises.open;
  fs.promises.open = (...args) => args[0] === '/etc/codex/requirements.toml' ? new Promise(() => {}) : open(...args);
  syncBuiltinESMExports();
  t.after(() => { fs.promises.open = open; syncBuiltinESMExports(); });
  const peer = recordedCodex({ 'configRequirements/read': { result: { requirements: { approvalPolicy: ['never'] } } } });
  const fixture = await createSeamsInstance({
    configuration: { credentials: 'harness-login' },
    options: { limits: { requestTimeoutMs: 150 } },
    codex: () => peer,
  });
  t.after(() => fixture.dispose());
  const readiness = await fixture.instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.ok(sentRequests(peer).some(([method]) => method === 'configRequirements/read'));
  const protection = codexRecord(codexRecord(readiness.diagnostics?.data).outputProtection);
  assert.equal(protection.status, 'partial');
  assert.ok(Array.isArray(protection.sites));
  assert.ok(protection.sites.includes('requirements.config_server.oauth endpoint URLs (unread)'));
  assert.ok(protection.sites.includes('requirements.network.header_injections[].headers'));
});
