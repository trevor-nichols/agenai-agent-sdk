import { codexPercentComponent, codexQuotedText, codexUrlSpans } from './credentialSpellings.js';
import { codexHeaderSecrets, codexStoredValue, type CodexSchemePair, type CodexStoredValue } from './credentialValues.js';
import { rustTrim } from './rustStrings.js';
import { isCodexTomlTable, parseCodexToml, type CodexTomlDocument, type CodexTomlTable, type CodexTomlValue } from './tomlDocument.js';

export interface CodexEnvironmentsToml {
  readonly documented: readonly CodexStoredValue[];
  readonly inferred: readonly CodexStoredValue[];
  readonly schemes: readonly CodexSchemePair[];
  readonly unread: boolean;
}

interface EnvironmentEntry extends CodexTomlTable { id: string }

const isString = (value: CodexTomlValue): value is string => typeof value === 'string';
const environmentFields: Readonly<Record<string, (value: CodexTomlValue) => boolean>> = {
  id: isString, url: isString, auth_bearer_token: isString, program: isString, cwd: isString,
  args: (value) => Array.isArray(value) && value.every(isString),
  env: (value) => isCodexTomlTable(value) && Object.values(value).every(isString),
  skills: (value) => isCodexTomlTable(value) && (value.required === undefined ||
    (Array.isArray(value.required) && value.required.every(isString))),
  connect_timeout_sec: validDuration,
  initialize_timeout_sec: validDuration,
};

function validDuration(value: CodexTomlValue): boolean {
  if (typeof value !== 'number' && typeof value !== 'bigint') return false;
  const seconds = Number(value);
  return seconds >= 0 && seconds < 2 ** 64;
}

function validEnvironment(value: CodexTomlValue): value is EnvironmentEntry {
  return isCodexTomlTable(value) && typeof value.id === 'string'
    && Object.entries(value).every(([name, field]) => Object.hasOwn(environmentFields, name) && environmentFields[name]!(field));
}

// http 1.4.0's `uri` module: `URI_CHARS`, the bytes a scheme or authority may hold besides `%`, and the longest URI.
const URI_CHARS = "!#$&'()*+,-./0123456789:;=?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]_abcdefghijklmnopqrstuvwxyz~";
const MAX_URI_BYTES = 65_534;
const MAX_AUTHORITY_COLONS = 8;

/** `Authority::parse`: where the authority ends, or undefined where the `Uri` is refused. */
function authorityEnd(text: string): number | undefined {
  let colons = 0;
  let opened = false;
  let closed = false;
  let percent = false;
  let at: number | undefined;
  let end = text.length;
  for (let index = 0; index < text.length; index++) {
    const unit = text[index]!;
    if (unit === '/' || unit === '?' || unit === '#') {
      end = index;
      break;
    }
    if (unit === '%') percent = true;
    else if (!URI_CHARS.includes(unit)) return undefined;
    else if (unit === ':' && colons++ >= MAX_AUTHORITY_COLONS) return undefined;
    else if (unit === '[') {
      if (percent || opened) return undefined;
      opened = true;
    } else if (unit === ']') {
      if (!opened || closed) return undefined;
      closed = true;
      colons = 0;
      percent = false;
    } else if (unit === '@') {
      at = index;
      colons = 0;
      percent = false;
    }
  }
  return opened !== closed || colons > 1 || (end > 0 && at === end - 1) || percent ? undefined : end;
}

/** `PathAndQuery::from_shared`, its 1.3 UTF-8 allowance included; a fragment is never checked. */
function validPathAndQuery(text: string): boolean {
  let query = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x23) return true;
    if (code >= 0x7f || code === 0x21 || (code >= 0x24 && code <= 0x3b) || code === 0x3d) continue;
    if (!query && code === 0x3f) query = true;
    else if (query ? code < 0x3f : !((code >= 0x40 && code <= 0x5f) || (code >= 0x61 && code <= 0x7a) || '|~"{}'.includes(text[index]!))) return false;
  }
  return true;
}

/**
 * exec-server `validate_websocket_url`: the trimmed URL with a `ws://` or `wss://` prefix, parsed as `http::Uri` by
 * tungstenite's `into_client_request`, which also wants a host after the authority's first `@`.
 */
function validWebSocketUrl(value: string): boolean {
  const url = rustTrim(value).text;
  if (!url.startsWith('ws://') && !url.startsWith('wss://')) return false;
  if (Buffer.byteLength(url) > MAX_URI_BYTES) return false;
  const rest = url.slice(url.indexOf('://') + 3);
  const end = authorityEnd(rest);
  if (end === undefined || end === 0 || !validPathAndQuery(rest.slice(end))) return false;
  const authority = rest.slice(0, end);
  return authority.slice(authority.indexOf('@') + 1) !== '';
}

/** The exec-server constructs every environment before it returns a provider. */
function validTransport(entry: EnvironmentEntry): boolean {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(entry.id) ||
      entry.id === 'local' || entry.id.toLowerCase() === 'none') return false;
  if (typeof entry.url === 'string') {
    return entry.program === undefined && entry.args === undefined && entry.env === undefined && entry.cwd === undefined
      && validWebSocketUrl(entry.url);
  }
  return typeof entry.program === 'string' && rustTrim(entry.program).text !== ''
    && entry.auth_bearer_token === undefined && entry.connect_timeout_sec === undefined;
}

/** Match the EnvironmentsToml deserialization and provider construction before learning any record. */
function environments(root: CodexTomlTable): readonly EnvironmentEntry[] | undefined {
  if (Object.keys(root).some((key) => key !== 'default' && key !== 'include_local' && key !== 'environments')
    || (root.default !== undefined && typeof root.default !== 'string')
    || (root.include_local !== undefined && typeof root.include_local !== 'boolean')) return undefined;
  const entries = root.environments ?? [];
  if (!Array.isArray(entries) || !entries.every(validEnvironment)) return undefined;
  const ids = new Set<string>(root.include_local === false ? [] : ['local']);
  for (const entry of entries) {
    if (!validTransport(entry) || ids.has(entry.id)) return undefined;
    ids.add(entry.id);
  }
  const selected = typeof root.default === 'string' ? rustTrim(root.default).text : undefined;
  return selected === undefined || selected.toLowerCase() === 'none' || ids.has(selected) ? entries : undefined;
}

/** Learn the bearer, env map and URL password only after the complete document has been accepted. */
export function parseCodexEnvironmentsToml(text: string): CodexEnvironmentsToml {
  const documented: CodexStoredValue[] = [];
  const inferred: CodexStoredValue[] = [];
  const schemes: CodexSchemePair[] = [];
  let document: CodexTomlDocument;
  try {
    // The frozen releases' toml crate also accepts TOML 1.1 syntax.
    document = parseCodexToml(text);
  } catch {
    return { documented, inferred, schemes, unread: true };
  }
  const entries = environments(document.root);
  if (entries === undefined) return { documented, inferred, schemes, unread: true };

  for (const entry of entries) {
    if (typeof entry.auth_bearer_token === 'string') {
      const authored = document.stringAt(entry, 'auth_bearer_token');
      documented.push(codexStoredValue(codexQuotedText('environmentsBearer', entry.auth_bearer_token,
        authored === undefined ? [] : [authored.raw], authored?.syntax)));
    }
    const env = entry.env;
    if (isCodexTomlTable(env)) for (const [name, value] of Object.entries(env)) {
      if (typeof value !== 'string') continue;
      const authored = document.stringAt(env, name);
      const secrets = codexHeaderSecrets(name, codexQuotedText('environmentsMap', value,
        authored === undefined ? [] : [authored.raw], authored?.syntax));
      inferred.push(...secrets.values);
      schemes.push(...secrets.schemes);
    }
    if (typeof entry.url === 'string') {
      const password = codexUrlSpans(entry.url)?.password;
      if (password !== undefined) {
        const authored = document.stringAt(entry, 'url');
        const input = codexQuotedText('environmentsUrl', entry.url, authored === undefined ? [] : [authored.raw], authored?.syntax);
        inferred.push(codexStoredValue(codexPercentComponent('environmentsPassword', input, password)));
      }
    }
  }
  return { documented, inferred, schemes, unread: false };
}
