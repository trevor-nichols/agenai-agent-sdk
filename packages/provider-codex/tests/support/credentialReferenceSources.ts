// ------------------------------------------------------------------------------------------------
//                credentialReferenceSources.ts - Every Codex source of configured credential text, and item 6's reference forms, as the reference matrix iterates them - Dependencies: credentialDifferential, displayScriptedTurns, pluginHome
// ------------------------------------------------------------------------------------------------

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type test from 'node:test';

import { replay } from './credentialDifferential.js';
import { configRead, messageTurn, playTurns, scriptedTurn, streams } from './displayScriptedTurns.js';
import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA, pluginHome } from './pluginHome.js';

export type Expect = 'hidden' | 'shown';
/**
 * One value form, and what item 6 publishes of it: `secret`, where the entry is secret (a credential-term name, a map
 * Codex marks secret, a credential field); `ordinary`, under an ordinary name in a literal map; `alone`, a literal the
 * form's references hold, judged on its own.
 */
export interface Form { readonly id: string; readonly value: string; readonly secret: Expect; readonly ordinary: Expect; readonly alone?: string }

/** Review 36 B's 21 forms, and the inner literal of a nested default, an alternate and a message (its P2 5). */
export const FORMS: readonly Form[] = [
  { id: 'braced', value: '${REF_BRACED}', secret: 'shown', ordinary: 'shown' },
  { id: 'braced-lower', value: '${ref_braced_lower}', secret: 'shown', ordinary: 'shown' },
  { id: 'upper', value: '$REF_UPPER_NAME', secret: 'shown', ordinary: 'shown' },
  { id: 'two-upper', value: '$REF_ONE$REF_TWO', secret: 'shown', ordinary: 'shown' },
  { id: 'dash-empty', value: '${REF_DASH-}', secret: 'shown', ordinary: 'shown' },
  { id: 'colon-dash-empty', value: '${REF_CDASH:-}', secret: 'shown', ordinary: 'shown' },
  { id: 'assign-empty', value: '${REF_ASSIGN=}', secret: 'shown', ordinary: 'shown' },
  { id: 'colon-assign-empty', value: '${REF_CASSIGN:=}', secret: 'shown', ordinary: 'shown' },
  { id: 'check-empty', value: '${REF_CHECK?}', secret: 'shown', ordinary: 'shown' },
  { id: 'colon-check-empty', value: '${REF_CCHECK:?}', secret: 'shown', ordinary: 'shown' },
  { id: 'lower', value: '$tv0000lowersecret', secret: 'hidden', ordinary: 'shown' },
  { id: 'mixed-case', value: '$Tv0000MixedSecret', secret: 'hidden', ordinary: 'shown' },
  { id: 'digit', value: '$1tv0000digitsecret', secret: 'hidden', ordinary: 'shown' },
  { id: 'lone-dollar', value: 'tv-0000-lone-dollar-$', secret: 'hidden', ordinary: 'shown' },
  { id: 'dash-default', value: '${REF_DD-tv-0000-dash-default}', secret: 'hidden', ordinary: 'shown', alone: 'tv-0000-dash-default' },
  { id: 'colon-dash-default', value: '${REF_CDD:-tv-0000-colon-dash-default}', secret: 'hidden', ordinary: 'shown', alone: 'tv-0000-colon-dash-default' },
  { id: 'assign-default', value: '${REF_AD=tv-0000-assign-default}', secret: 'hidden', ordinary: 'shown', alone: 'tv-0000-assign-default' },
  { id: 'colon-assign-default', value: '${REF_CAD:=tv-0000-colon-assign-default}', secret: 'hidden', ordinary: 'shown', alone: 'tv-0000-colon-assign-default' },
  { id: 'mixed', value: 'tv-0000-mixed-hunter2 $REF_MIXED', secret: 'hidden', ordinary: 'shown' },
  { id: 'bearer-unset', value: 'Bearer ${REF_UNSET}', secret: 'shown', ordinary: 'shown' },
  { id: 'bearer-default', value: 'Bearer ${REF_BD:-tv-0000-bearer-default-0016}', secret: 'hidden', ordinary: 'hidden', alone: 'tv-0000-bearer-default-0016' },
  { id: 'nested-default', value: '${REF_ND:-${REF_NE:-tv-0000-nested-default}}', secret: 'hidden', ordinary: 'shown', alone: 'tv-0000-nested-default' },
  { id: 'alternate', value: '${REF_ALT:+tv-0000-alternate-secret}', secret: 'hidden', ordinary: 'shown', alone: 'tv-0000-alternate-secret' },
  { id: 'message', value: '${REF_MSG:?tv-0000-check-message-text}', secret: 'hidden', ordinary: 'shown', alone: 'tv-0000-check-message-text' },
];

/** The variables the forms name, none of which the environment may set. */
export const UNSEEN = new Set(['REF_BRACED', 'ref_braced_lower', 'REF_UPPER_NAME', 'REF_ONE', 'REF_TWO', 'REF_UNSET', 'REF_MIXED', 'REF_ND', 'REF_NE', 'REF_ALT', 'REF_MSG']);

type Place = (form: Form, index: number, secret: boolean) => readonly [string, string];
type Built = { config: Record<string, unknown>; env: Record<string, string> };
export interface Source {
  readonly id: string;
  /** A literal map Codex treats by entry name (ordinary names stay ordinary), or one whose every entry is secret. */
  readonly names: 'both' | 'secret-only';
  readonly build: (entries: readonly (readonly [string, string])[], t: test.TestContext) => Promise<Built>;
  /** A single credential field: each form runs alone. */
  readonly scalar?: boolean;
  readonly name: Place;
}

const envName: Place = (form, index, secret) => [`F${index}_${secret ? 'TOKEN' : 'MODE'}`, form.value];
const headerName: Place = (form, index, secret) => [`X-F${index}-${secret ? 'Token' : 'Mode'}`, form.value];
const provider = (extra: object) => ({ model_providers: { census: { name: 'Census', base_url: 'https://census.example.com/v1', ...extra } } });
const mcpHttp = (extra: object) => ({ mcp_servers: { census: { url: 'https://census.example.com/mcp', ...extra } } });
const map = (entries: readonly (readonly [string, string])[]) => Object.fromEntries(entries);
const tomlTable = (entries: readonly (readonly [string, string])[]) => entries.map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join('\n');
const configOnly = (config: Record<string, unknown>): Promise<Built> => Promise.resolve({ config, env: {} });

async function home(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-references-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, '.codex'), { recursive: true });
  return { base, codexHome: join(base, '.codex'), env: { HOME: base, CODEX_HOME: join(base, '.codex') } };
}
async function plugin(t: test.TestContext, server: Record<string, unknown>): Promise<Built> {
  const found = await pluginHome(t, { refs: { 'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'refs', version: '0.1.0' },
    'mcp.json': { $schema: AGENT_MCP_SCHEMA, mcpServers: { refs_server: server } } } });
  return { config: found.config, env: { CODEX_HOME: found.codexHome } };
}

/** Every source of configured credential text, by the id the learning census maps each learning site to. */
export const SOURCES: readonly Source[] = [
  { id: 'S stdio MCP env', names: 'both', name: envName, build: (e) => configOnly({ mcp_servers: { census: { command: 'census-mcp', env: map(e) } } }) },
  { id: 'X shell_environment_policy.set', names: 'both', name: envName, build: (e) => configOnly({ shell_environment_policy: { set: map(e) } }) },
  { id: 'M MCP http_headers', names: 'both', name: headerName, build: (e) => configOnly(mcpHttp({ http_headers: map(e) })) },
  { id: 'P provider http_headers', names: 'secret-only', name: headerName, build: (e) => configOnly(provider({ http_headers: map(e) })) },
  { id: 'Q provider query_params', names: 'secret-only', name: (f, i, s) => [`f${i}_${s ? 'token' : 'mode'}`, f.value], build: (e) => configOnly(provider({ query_params: map(e) })) },
  { id: 'A auth.args', names: 'secret-only', name: envName, build: (e) => configOnly(provider({ auth: { command: 'census-token', args: e.map(([, v]) => v) } })) },
  { id: 'K provider model_catalog_url', names: 'secret-only', scalar: true, name: envName,
    build: (e) => configOnly(provider({ model_catalog_url: `https://catalog.example.com/models?token=${e[0]![1]}` })) },
  { id: 'T experimental_bearer_token', names: 'secret-only', scalar: true, name: envName, build: (e) => configOnly(provider({ experimental_bearer_token: e[0]![1] })) },
  { id: 'W message board bearer_token', names: 'secret-only', scalar: true, name: envName,
    build: (e) => configOnly({ features: { multi_agent_v2: { message_board_remote: { bearer_token: e[0]![1] } } } }) },
  { id: 'C MCP oauth.client_secret', names: 'secret-only', scalar: true, name: envName, build: (e) => configOnly(mcpHttp({ oauth: { client_id: 'census', client_secret: e[0]![1] } })) },
  { id: 'I enterprise MCP idp.client_secret', names: 'secret-only', scalar: true, name: envName,
    build: (e) => configOnly({ mcp_enterprise_managed_auth: { idp: { client_secret: e[0]![1] } } }) },
  { id: 'G Agent Plugins stdio env', names: 'both', name: envName, build: (e, t) => plugin(t, { type: 'stdio', command: 'census-server', env: map(e) }) },
  { id: 'H Agent Plugins headers', names: 'both', name: headerName, build: (e, t) => plugin(t, { type: 'streamable-http', url: 'https://census.example.com/refs', headers: map(e) }) },
  {
    id: 'E environments.toml env', names: 'both', name: envName, build: async (e, t) => {
      const h = await home(t);
      await writeFile(join(h.codexHome, 'environments.toml'), `[[environments]]\nid = "dev"\nprogram="fixture"\n[environments.env]\n${tomlTable(e)}\n`);
      return { config: {}, env: h.env };
    },
  },
  {
    id: 'B environments.toml auth_bearer_token', names: 'secret-only', scalar: true, name: envName, build: async (e, t) => {
      const h = await home(t);
      await writeFile(join(h.codexHome, 'environments.toml'), `[[environments]]\nid = "dev"\nurl="wss://127.0.0.1:9"\nauth_bearer_token = ${JSON.stringify(e[0]![1])}\n`);
      return { config: {}, env: h.env };
    },
  },
  {
    id: 'U Google external account headers', names: 'both', name: headerName, build: async (e, t) => {
      const h = await home(t);
      const file = join(h.base, 'external.json');
      await writeFile(file, JSON.stringify({ type: 'external_account', audience: 'aud', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        token_url: 'https://sts.invalid/v1/token', credential_source: { url: 'http://127.0.0.1:9/token', headers: map(e) } }));
      return { config: {}, env: { ...h.env, GOOGLE_APPLICATION_CREDENTIALS: file } };
    },
  },
];

/** What the public driver publishes for each scripted assistant message. */
export async function publishedMessages(config: Record<string, unknown>, env: Record<string, string>, texts: readonly string[], origins = {}) {
  const prompts = texts.map((_, index) => `refs-${index}`);
  const run = await replay({
    withoutCredentials: true, policy: true, env, answers: { 'config/read': configRead(() => config, origins) },
    turnsByPrompt: Object.fromEntries(texts.map((text, index) => [prompts[index]!, messageTurn([text], `message-refs-${index}`)])),
  }, async (codex) => (await playTurns(codex, prompts)).flat());
  return Object.values(streams(run.published));
}

export async function published(config: Record<string, unknown>, env: Record<string, string>, text: string): Promise<string> {
  return (await publishedMessages(config, env, [text])).join('');
}

/** What a process reports when its learning reads did not finish within their budget. */
const UNFINISHED_READS = ['codex_app_server_configuration_hold_expired', 'codex_app_server_configuration_unread',
  'codex_app_server_configuration_unread_at_exit'];

/**
 * Sample independent assistant items in one turn, so all cut positions observe the same learned set. The learning
 * reads run on the production budget, so a sample that stays visible counts only if every read finished.
 */
export async function publishedMessageBatch(config: Record<string, unknown>, env: Record<string, string>,
  texts: readonly (string | readonly string[])[], origins = {}, extraSecretValues?: readonly string[]) {
  const turn = scriptedTurn(texts.flatMap((text, index) =>
    messageTurn(typeof text === 'string' ? [text] : text, `source-sample-${index}`).beforeApproval.slice(1, -1)));
  const run = await replay({
    withoutCredentials: extraSecretValues === undefined, harnessLogin: true, policy: true, env,
    ...(extraSecretValues === undefined ? {} : { extraSecretValues }),
    answers: { 'config/read': configRead(() => config, origins) },
    turnsByPrompt: { 'source samples': turn },
  }, async (codex) => (await playTurns(codex, ['source samples'])).flat());
  const unfinished = [...run.callbacks, ...run.published].flatMap((value) => {
    const record = value as { reasonCode?: unknown; event?: { type?: unknown; payload?: { code?: unknown } } };
    const code = record.event?.type === 'runtime.warning' ? record.event.payload?.code : record.reasonCode;
    return typeof code === 'string' && UNFINISHED_READS.includes(code) ? [code] : [];
  });
  if (unfinished.length > 0) throw new Error('A learning read did not finish: ' + unfinished.join(', '));
  return Object.values(streams(run.published));
}
