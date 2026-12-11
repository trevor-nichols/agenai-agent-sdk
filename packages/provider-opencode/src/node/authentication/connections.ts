// ------------------------------------------------------------------------------------------------
//                connections.ts - OpenCode's own connections and OAuth methods, without secrets (D32)
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationFlow } from '@agen-ai/agent-protocol';
import { AGENT_AUTHENTICATION_METHOD_LABEL_MAX_LENGTH as METHOD_LABEL_MAX } from '@agen-ai/agent-runtime';

import type { OpenCodeFittedText } from '../fittedText.js';
import type { OpenCodeDisplay } from '../displayText.js';
import { nativeId, nativeRecord } from '../events/types.js';
import type { OpenCodeNative } from '../raw.js';
import { OPENCODE_CONNECTION_METHOD, OPENCODE_CONNECTION_TYPE, OPENCODE_CONNECTION_USABLE, OPENCODE_INTEGRATION_METHOD } from '../tolerance.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from '../transport/client.js';

/**
 * One way OpenCode can already reach a provider: a saved account, an environment variable, an external login, or a
 * connection of a type the provider does not know (`unknown`).
 */
export interface OpenCodeConnection {
  readonly integrationId: string;
  readonly type: 'account' | 'environment' | 'external' | 'unknown';
  /** OpenCode's method for a saved account (`key`, `oauth`, ...). */
  readonly method?: string;
  /** OpenCode's own label for a saved account, as the display fitted it. */
  readonly label?: OpenCodeFittedText;
  /** The variable name of an environment connection, never its value. */
  readonly variable?: string;
  /**
   * OpenCode reports that this connection must sign in again, or a status the provider does not know, or the connection's
   * type is unknown: no evidence it is usable.
   */
  readonly needsAuth?: true;
  /** OpenCode's id for a saved account, which its own removal takes; never published. */
  readonly credentialId?: string;
}

/** An OpenCode OAuth method the user completes in a browser or with a device code, without typing into OpenCode. */
export interface OpenCodeLoginMethod {
  readonly methodId: string;
  readonly integrationId: string;
  readonly oauthMethodId: string;
  readonly label: OpenCodeFittedText;
  readonly flow: Extract<AgentAuthenticationFlow, 'browser' | 'device_code'>;
}

export interface OpenCodeIntegrationList {
  readonly connections: readonly OpenCodeConnection[];
  readonly methods: readonly OpenCodeLoginMethod[];
  /** Every integration OpenCode lists, by id. */
  readonly integrations: readonly string[];
}

export const OPENCODE_CONNECTIONS_MAX = 64;
const METHODS_MAX = 256;
const INTEGRATIONS_MAX = 2_048;
const VARIABLE = /^[A-Za-z0-9_]{1,128}$/u;
/** OpenCode 2.2.5 names its device authorizations `device` (xAI, OpenCode Console) or `*-headless` (Codex). */
const DEVICE_METHOD = /(?:^|[-_])(?:device|headless)(?:[-_]|$)/iu;

/** A form the user would have to fill in OpenCode: a visible field that is required and has no default. */
function needsTyping(form: unknown): boolean {
  if (form === undefined) return false;
  if (!Array.isArray(form)) return true;
  return form.some((field) => {
    const record = nativeRecord(field);
    return !record || (record.hidden !== true && record.required === true && record.default === undefined);
  });
}

const unusable = (record: Readonly<Record<string, OpenCodeNative | undefined>>) => record.status !== undefined
  && !OPENCODE_CONNECTION_USABLE.read(nativeRecord(record.status)?.status);

/** OpenCode 2.2.5's `Connection.Info`: `credential` (`key`, `oauth` or `external`) or `env`; another type keeps what either carries. */
function connection(integrationId: string, value: OpenCodeNative | undefined, display: OpenCodeDisplay): OpenCodeConnection | undefined {
  const record = nativeRecord(value);
  if (!record) return undefined;
  const method = nativeId(record.method);
  const kind = OPENCODE_CONNECTION_TYPE.read(record.type);
  const type = kind === 'credential' ? OPENCODE_CONNECTION_METHOD.read(method) : kind;
  const label = type === 'environment' ? undefined : display.text(record.label, 120, 'authentication.account');
  const variable = (type === 'environment' || type === 'unknown') && typeof record.name === 'string' && VARIABLE.test(record.name) ? record.name : undefined;
  const needsAuth = type === 'unknown' || unusable(record);
  const credentialId = type === 'account' || type === 'external' ? nativeId(record.id) : undefined;
  return Object.freeze({ integrationId, type, ...(credentialId ? { credentialId } : {}),
    ...(method && method.length <= 64 ? { method } : {}), ...(label ? { label } : {}), ...(variable ? { variable } : {}),
    ...(needsAuth ? { needsAuth: true as const } : {}) });
}

/** Fields are copied by an allowlist, so key material anywhere in OpenCode's answer is never kept. */
export function parseOpenCodeIntegrations(value: OpenCodeNative | undefined, display: OpenCodeDisplay): OpenCodeIntegrationList {
  const list = nativeRecord(value)?.data;
  const connections: OpenCodeConnection[] = [];
  const methods: OpenCodeLoginMethod[] = [];
  const integrations: string[] = [];
  for (const entry of Array.isArray(list) ? list.slice(0, INTEGRATIONS_MAX) : []) {
    const integration = nativeRecord(entry);
    const integrationId = nativeId(integration?.id);
    if (!integration || !integrationId || integrationId.includes(':')) continue;
    integrations.push(integrationId);
    for (const candidate of Array.isArray(integration.connections) ? integration.connections : []) {
      const parsed = connections.length < OPENCODE_CONNECTIONS_MAX ? connection(integrationId, candidate, display) : undefined;
      if (parsed) connections.push(parsed);
    }
    const name = display.text(integration.name, 80, 'authentication.integration') ?? display.credentials.settleValue(integrationId);
    for (const candidate of Array.isArray(integration.methods) ? integration.methods : []) {
      const method = nativeRecord(candidate);
      const oauthMethodId = nativeId(method?.id);
      if (!method || OPENCODE_INTEGRATION_METHOD.read(method.type) !== 'oauth' || !oauthMethodId || needsTyping(method.form)
        || methods.length >= METHODS_MAX) continue;
      const label = display.text(method.label, 120, 'authentication.method');
      methods.push(Object.freeze({
        methodId: `${integrationId}:${oauthMethodId}`, integrationId, oauthMethodId,
        label: label ? display.excerpt(display.credentials.join([name, ': ', label]), METHOD_LABEL_MAX, 'single_line') ?? name : name,
        flow: DEVICE_METHOD.test(oauthMethodId) ? 'device_code' as const : 'browser' as const,
      }));
    }
  }
  return Object.freeze({ connections: Object.freeze(connections), methods: Object.freeze(methods), integrations: Object.freeze(integrations) });
}

/**
 * OpenCode registers its plugins when a request first reaches the directory. This list waits for them; until then a
 * single integration answers 404 and an OAuth start 500, so a fresh server reads this list first.
 */
export async function readOpenCodeIntegrations(client: Pick<OpenCodeHttpClient, 'request'>, display: OpenCodeDisplay,
  signal?: AbortSignal): Promise<OpenCodeIntegrationList> {
  return parseOpenCodeIntegrations(await client.request({ operation: 'integration.list', method: 'GET', path: '/api/integration',
    located: true, ...(signal ? { signal } : {}) }), display);
}

/** A saved account (`credential` connection) of one integration: OpenCode's id and raw label, never its secret. */
export interface OpenCodeIntegrationAccount {
  readonly id: string;
  readonly label: OpenCodeNative | undefined;
  readonly needsAuth: boolean;
}

/** One integration's saved accounts, and how many of its connections are of a type the provider does not know. */
export interface OpenCodeIntegrationAccounts {
  readonly accounts: readonly OpenCodeIntegrationAccount[];
  /** Connections that may be accounts of a kind newer than the provider: never evidence of one, never proof there is none. */
  readonly unrecognized: number;
}

/**
 * Every saved account of one integration (`GET /api/integration/{id}`), with no display cap. An answer without the
 * integration's connection list, or with an account whose id cannot be read, throws: it never reads as "no accounts".
 */
export async function readOpenCodeIntegrationAccounts(client: Pick<OpenCodeHttpClient, 'request'>, integrationId: string,
  signal?: AbortSignal): Promise<OpenCodeIntegrationAccounts> {
  const integration = nativeRecord(nativeRecord(await client.request({ operation: 'integration.get', method: 'GET',
    path: `/api/integration/${encodeURIComponent(integrationId)}`, located: true, ...(signal ? { signal } : {}) }))?.data);
  const unreadable = () => new OpenCodeTransportError('protocol_error', 'integration.get');
  if (integration?.id !== integrationId || !Array.isArray(integration.connections)) throw unreadable();
  const accounts: OpenCodeIntegrationAccount[] = [];
  let unrecognized = 0;
  for (const entry of integration.connections) {
    const record = nativeRecord(entry);
    const kind = OPENCODE_CONNECTION_TYPE.read(record?.type);
    if (kind === 'unknown') unrecognized += 1;
    if (!record || kind !== 'credential') continue;
    const id = nativeId(record.id);
    if (!id) throw unreadable();
    accounts.push(Object.freeze({ id, label: record.label, needsAuth: unusable(record) }));
  }
  return Object.freeze({ accounts: Object.freeze(accounts), unrecognized });
}
