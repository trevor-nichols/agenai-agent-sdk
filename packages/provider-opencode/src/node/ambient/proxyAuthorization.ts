import { openCodeInferredCredential, openCodePrivateCredential } from '../credentialNames.js';
import type { OpenCodeCredentialObservation, OpenCodeWrittenCredential } from '../credentialSources.js';
import { openCodeParsedUrl, openCodePercentDecoded, openCodePercentSpelling, openCodeProxyJsonSpellings } from '../credentialUrls.js';

type Environment = Readonly<Record<string, string>>;

const nonempty = (value: string | undefined) => value === '' || value === '""' || value === "''" ? undefined : value;
const bypassesAll = (value: string | undefined) => value?.split(/[\s,]+/u).includes('*') === true;
const httpScheme = (protocol: string) => protocol === 'http:' || protocol === 'https:';

/** Bun's HTTP client parses a scheme-relative authority and keeps a backslash inside its userinfo. */
function bunHttpUserinfo(url: string) {
  const match = /^(?:https?:)?\/\/([^/?#]+)/iu.exec(url);
  const authority = match?.[1];
  if (!authority) return undefined;
  const at = authority.lastIndexOf('@');
  const colon = authority.indexOf(':');
  const hostAndPort = authority.slice(at + 1);
  if (colon < 0 || colon >= at || hostAndPort.includes('\\') || !openCodeParsedUrl('http://' + hostAndPort + '/')?.hostname) return undefined;
  const atAuthority = match![0].length - authority.length;
  return { user: authority.slice(0, colon), password: authority.slice(colon + 1, at), span: [atAuthority + colon + 1, atAuthority + at] as const };
}

/** Bun encodes percent-decoded bytes even when they do not form a UTF-8 string. */
function percentBytes(value: string, strict: boolean): Buffer | undefined {
  if (strict && /%(?![\da-f]{2})/iu.test(value)) return undefined;
  const bytes = Buffer.from(value);
  let written = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 37) {
      const pair = bytes.toString('ascii', index + 1, index + 3);
      if (/^[\da-f]{2}$/iu.test(pair)) {
        bytes[written++] = Number.parseInt(pair, 16);
        index += 2;
        continue;
      }
    }
    bytes[written++] = bytes[index]!;
  }
  return bytes.subarray(0, written);
}

/** The Node agents both use decodeURIComponent and connect by TLS only for an https: proxy. */
function nodePair(url: URL): readonly [Buffer, Buffer] | undefined {
  try {
    return [Buffer.from(decodeURIComponent(url.username)), Buffer.from(decodeURIComponent(url.password))];
  } catch {
    return undefined;
  }
}

/** OpenCode's two WebSocket targets and Bun's two HTTP targets use different environment precedence. */
export function openCodeProxyAuthorization(env: Environment,
  serviceSpellings?: ReadonlyMap<string, readonly OpenCodeWrittenCredential<'json'>[]>): OpenCodeCredentialObservation[] {
  const observations: OpenCodeCredentialObservation[] = [];
  const tokens = new Set<string>();
  const protectable = (password: string) => openCodeInferredCredential(password) && openCodePrivateCredential(password);
  const add = (user: Buffer | undefined, password: Buffer | undefined) => {
    if (user && password) tokens.add(Buffer.concat([user, Buffer.from(':'), password]).toString('base64'));
  };

  const httpValue = (name: string) => nonempty(env[name.toLowerCase()] || env[name]);
  if (!bypassesAll(nonempty(env.no_proxy) ?? nonempty(env.NO_PROXY))) {
    const all = httpValue('ALL_PROXY');
    for (const url of new Set([httpValue('HTTP_PROXY') ?? all, httpValue('HTTPS_PROXY') ?? all])) {
      if (!url) continue;
      const pair = bunHttpUserinfo(url);
      if (!pair?.password) continue;
      const inheritedPassword = openCodeParsedUrl(url)?.password;
      const value = openCodePercentDecoded(inheritedPassword || pair.password);
      if (protectable(value)) add(percentBytes(pair.user, true), percentBytes(pair.password, true));
      // These spellings can name userinfo in Bun's HTTP parser and no userinfo in WHATWG URL.
      if (!inheritedPassword) {
        const password = openCodePercentSpelling(pair.password, value);
        const spellings = value === pair.password ? [] : [password];
        if (serviceSpellings) observations.push({ source: 'serviceProxy', value,
          spellings: [...spellings, ...openCodeProxyJsonSpellings(serviceSpellings.get(url) ?? [], pair.span, password)] });
        else observations.push({ source: 'inheritedProxy', value, spellings });
      }
    }
  }

  const wsValue = (name: string) => env[name] ?? env[name.toLowerCase()];
  if (!bypassesAll(wsValue('NO_PROXY'))) {
    const all = wsValue('ALL_PROXY');
    for (const url of new Set([wsValue('WS_PROXY') ?? wsValue('HTTP_PROXY') ?? all, wsValue('WSS_PROXY') ?? wsValue('HTTPS_PROXY') ?? all])) {
      const parsed = url ? openCodeParsedUrl(url) : undefined;
      if (!parsed?.hostname || !protectable(openCodePercentDecoded(parsed.password))) continue;
      if (httpScheme(parsed.protocol)) add(percentBytes(parsed.username, false), percentBytes(parsed.password, false));
      const node = nodePair(parsed);
      if (node) add(...node);
    }
  }
  for (const value of tokens) observations.push({ source: 'proxyBasic', value });
  return observations;
}
