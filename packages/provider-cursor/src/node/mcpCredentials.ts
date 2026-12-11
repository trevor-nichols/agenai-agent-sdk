// ------------------------------------------------------------------------------------------------
//                mcpCredentials.ts - Observe Cursor's local MCP credential sources
// ------------------------------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'jsonc-parser';
import { z } from 'zod/v4';
import { awaitSignal } from '@agen-ai/provider-kit';
import { cursorAuthoredJsonSpelling, cursorConfiguredReferences, cursorConvertedText, cursorCredentialReadings, cursorGenuineToken,
  cursorJsonChild, cursorJsonLocation, cursorJsonStringSpelling, cursorMcpHeaderCredentialForms, cursorOAuthClientWireForms,
  cursorPassedThrough, cursorTokenAfter, cursorTrimmedCredential,
  isCursorCredentialValue, isCursorGenuineScheme, isCursorSingleTokenScheme,
  type CursorCredentialForm, type CursorExactCredentialForm, type CursorJsonLocation, type CursorReference, type CursorSchemeToken } from './credentialValues.js';
import { cursorMcpUrlCredentialValues, decodedCursorMcpUrlLiteral, parseCursorMcpUrl, serializedCursorMcpUrlForms } from './mcpUrlCredential.js';
import type { CursorMcpServerConfig, CursorSettingSource } from './options.js';

const credentialName = /key|token|secret|auth|pass|pwd|cred|cookie|signature|jwt|bearer|dsn/i;
const configurationName = /region|project|account|org|version|content[-_ ]?type|user[-_ ]?agent|trace|span|request[-_ ]?id/i;
const locationVariable = /(?:^|[_-])(?:file|path|dir|uri)$/i;
const locationHeader = /-(?:file|path|dir)$/i;
const processConfiguration = new Set(['PWD', 'OLDPWD', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG']);
const markedPluginTerms = new Set(['CREDENTIAL', 'CREDENTIALS', 'KEY', 'PASSPHRASE', 'PASSWORD', 'SECRET', 'TOKEN']);
const substitution = /\$\{(?:env:([A-Za-z_][A-Za-z0-9_]*)|([^:}]+)(?::-([^}]*))?)\}/gu;
const pluginVariableReference = /\$\{(?:env:([A-Z][A-Z0-9_]*)|([A-Z][A-Z0-9_]*)(?::-([^}]*))?)\}/gu;
const encodedPluginReference = /\$%7B([^%/?#]+?)%7D/giu;
const git = promisify(execFile);

// HTTP's grammar makes the first word of an Authorization or Proxy-Authorization header the
// scheme, whatever it is (Discord's Bot, Azure's SharedKey), reference syntax Cursor left included.
const authorizationHeaders = new Set(['authorization', 'proxy-authorization']);
const firstWord = /^\S+(?=\s)/u;

// The scheme word and token of an MCP header's or environment entry's auth scheme, and the length
// at which the token is protected alone: an Authorization header takes any first word at the
// floor, and a credential-term name takes genuine schemes in any case at the floor. The exact
// single-token spellings count under any name before a token of 16 characters or more.

function entryTokenRule(word: string, authorization: boolean, credential: boolean) {
  if (authorization) return { floor: 8, separator: 'http' } as const;
  if (credential && isCursorGenuineScheme(word)) return { floor: 8, separator: 'whitespace' } as const;
  if (isCursorSingleTokenScheme(word)) return { floor: 16, separator: 'http' } as const;
}

// Whether a value's only literal text is a scheme word before its references: a genuine scheme,
// or in an Authorization header any first word shorter than the floor, since one at or above it
// may be a raw token.
function schemeBeforeReferences(value: string, rest: string, authorization: boolean) {
  const word = rest.trim();
  return /^\S+$/u.test(word) && (isCursorGenuineScheme(word) || (authorization && word.length < 8))
    && /^\s/u.test(value.trimStart().slice(word.length)) && value.trimStart().startsWith(word);
}

function locationOrProcessConfiguration(name: string) {
  return locationVariable.test(name.replace(/([a-z\d])([A-Z])/gu, '$1_$2')) || processConfiguration.has(name.toUpperCase());
}

function pluginSecret(name: string) {
  return name.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^a-z\d]+/gi, '_').toUpperCase().split('_').some((part) => markedPluginTerms.has(part));
}

type Copy = { source: number; output: number; length: number };
type Edit = { at: number; end: number; text: string; copiedFrom?: number };
type Substitution = { name: string; value: string; at: number } & (
  | { origin: 'environment'; marked: boolean }
  | { origin: 'default'; source: number }
);

function rewriteText(input: string, edits: readonly Edit[]) {
  const copies: Copy[] = [];
  let value = '';
  let offset = 0;
  function copy(at: number, end: number) {
    if (end <= at) return;
    const previous = copies.at(-1);
    const length = end - at;
    if (previous && previous.source + previous.length === at && previous.output + previous.length === value.length) {
      previous.length += length;
    } else copies.push({ source: at, output: value.length, length });
    value += input.slice(at, end);
  }
  for (const edit of edits) {
    copy(offset, edit.at);
    if (edit.copiedFrom === undefined) value += edit.text;
    else copy(edit.copiedFrom, edit.copiedFrom + edit.text.length);
    offset = edit.end;
  }
  copy(offset, input.length);
  return { value, copies };
}

function resolveValue(raw: string, plugin: boolean, pluginRoot?: string) {
  const substitutions: Substitution[] = [];
  const marked = new Set(plugin ? [...raw.matchAll(pluginVariableReference)]
    .map((match) => match[1] ?? match[2]!).filter(pluginSecret) : []);
  const rooted = rewriteText(raw, pluginRoot === undefined ? [] : [...raw.matchAll(/\$\{(?:CURSOR|CLAUDE)_PLUGIN_ROOT\}/gu)]
    .map(({ 0: match, index: at }) => ({ at, end: at + match.length, text: pluginRoot })));
  // Keep the body of an encoded plugin reference mapped to the file's original spelling.
  const prepared = rewriteText(rooted.value, plugin ? [...rooted.value.matchAll(encodedPluginReference)]
    .flatMap(({ 0: match, index }) => [
      { at: index + 1, end: index + 4, text: '{' },
      { at: index + match.length - 3, end: index + match.length, text: '}' },
    ]) : []);
  const edits: Edit[] = [];
  let shift = 0;
  for (const { 0: match, 1: env, 2: bare, 3: fallback, index: offset } of prepared.value.matchAll(substitution)) {
    const name = env ?? bare ?? '';
    const inherited = process.env[name];
    const resolved = inherited ?? fallback;
    if (resolved === undefined) continue;
    const end = offset + match.length;
    const defaultAt = inherited === undefined ? end - 1 - resolved.length : undefined;
    const position = { name, value: resolved, at: offset + shift };
    substitutions.push(defaultAt === undefined
      ? { ...position, origin: 'environment', marked: marked.has(name) }
      : { ...position, origin: 'default', source: defaultAt });
    edits.push({ at: offset, end, text: resolved, copiedFrom: defaultAt });
    shift += resolved.length - match.length;
  }
  return { ...rewriteText(prepared.value, edits), template: prepared.value, prepared: prepared.copies, rooted: rooted.copies, substitutions };
}

type ValueResolution = ReturnType<typeof resolveValue>;

function copyOffset(copies: readonly Copy[], at: number, length: number, from: 'source' | 'output') {
  const copy = copies.find((range) => range[from] <= at && at + length <= range[from] + range.length);
  return copy && copy[from === 'source' ? 'output' : 'source'] + at - copy[from];
}

function effectiveReferenceAt(reference: CursorReference, resolution: ValueResolution) {
  const length = reference.end - reference.at;
  const direct = copyOffset(resolution.copies, reference.at, length, 'source');
  if (direct !== undefined) return direct;
  // Cursor stops a default at the first closing brace. In `${A:-${B}}` the outer brace
  // closes the already-authored inner reference after expansion consumes its original brace.
  if (resolution.template.slice(reference.end - 1, reference.end + 1) !== '}}') return undefined;
  const prefix = copyOffset(resolution.copies, reference.at, length - 1, 'source');
  const closing = copyOffset(resolution.copies, reference.end, 1, 'source');
  return prefix !== undefined && closing === prefix + length - 1 ? prefix : undefined;
}

const strings = z.record(z.string(), z.string());
const oauth = z.object({ CLIENT_ID: z.string(), CLIENT_SECRET: z.string().optional(), scopes: z.array(z.string()).optional() });
const caBundle = { caBundle: z.string().trim().min(1).max(131_072) };
const stdio = z.object({
  type: z.literal('stdio').optional(), command: z.string(), args: z.array(z.string()).optional(),
  env: strings.optional(), envFile: z.string().optional(), cwd: z.string().optional(), enabledTools: z.array(z.string()).optional(),
  startupTimeoutSec: z.number().positive().optional().catch(undefined),
});
const http = z.object({
  type: z.enum(['http', 'sse']).optional(), url: z.string(), headers: strings.optional(), auth: oauth.optional(),
  placement: z.enum(['server', 'client']).optional(), enabledTools: z.array(z.string()).optional(),
  tls: z.strictObject(caBundle).optional(),
});
const fileConfig = z.object({ mcpServers: z.record(z.string(), z.union([stdio, http])) });
const pluginServer = stdio.omit({ type: true, command: true, startupTimeoutSec: true })
  .extend(http.omit({ type: true, url: true }).shape)
  .extend({ command: z.string().optional(), url: z.string().optional(), tls: z.object(caBundle).optional() });
const pluginMap = z.record(z.string(), pluginServer);
type FileServer = z.infer<typeof pluginServer>;

const locations = z.union([z.string(), z.array(z.string())]).optional();
const mcpSource = z.union([z.string(), z.record(z.string(), z.unknown())]);
const clientVersion = z.string().regex(/^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|never)$/u).optional();
const variableType = z.enum(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const nonnegativeInteger = z.number().int().nonnegative().optional();
const optionalNumber = z.number().optional();
const variableSchema: z.ZodType = z.lazy(() => z.strictObject({
  type: z.union([variableType, z.array(variableType).min(1).refine((values) => new Set(values).size === values.length)]).optional(),
  title: z.string().optional(), description: z.string().optional(), format: z.string().optional(), writeOnly: z.boolean().optional(),
  placeholder: z.string().optional(), default: z.unknown().optional(), enum: z.array(z.unknown()).min(1).optional(),
  const: z.unknown().optional(), properties: z.record(z.string(), variableSchema).optional(),
  required: z.array(z.string()).optional(), additionalProperties: z.union([z.boolean(), variableSchema]).optional(),
  items: z.union([variableSchema, z.array(variableSchema)]).optional(),
  minLength: nonnegativeInteger, maxLength: nonnegativeInteger, minimum: optionalNumber, maximum: optionalNumber,
  exclusiveMinimum: optionalNumber, exclusiveMaximum: optionalNumber, multipleOf: z.number().positive().optional(),
  minItems: nonnegativeInteger, maxItems: nonnegativeInteger, uniqueItems: z.boolean().optional(),
  minProperties: nonnegativeInteger, maxProperties: nonnegativeInteger,
}).refine((value) => (value.required ?? []).every((key) => Object.hasOwn(value.properties ?? {}, key))
  && (value.minLength ?? 0) <= (value.maxLength ?? Infinity)
  && (value.minimum ?? -Infinity) <= (value.maximum ?? Infinity)
  && (value.exclusiveMinimum ?? -Infinity) < (value.exclusiveMaximum ?? Infinity)
  && (value.minItems ?? 0) <= (value.maxItems ?? Infinity)
  && (value.minProperties ?? 0) <= (value.maxProperties ?? Infinity)));
// Cursor's local file loader uses the installed plugin manifest schema
// before considering a manifest's MCP references or trying the next file.
const pluginManifest = z.object({
  name: z.string().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u),
  displayName: z.string().optional(), description: z.string().optional(), version: z.string().optional(),
  author: z.object({ name: z.string().min(1), email: z.email().optional() }).optional(),
  publisher: z.string().min(1).optional(), homepage: z.url().optional(), repository: z.url().optional(),
  license: z.string().optional(), logo: z.string().optional(), keywords: z.array(z.string()).optional(),
  capabilities: z.array(z.literal('canvas')).optional(),
  minClientVersions: z.object({ cursor: clientVersion, sand: clientVersion, sandMobile: clientVersion }).optional(),
  commands: locations, agents: locations, skills: locations, rules: locations,
  hooks: mcpSource.optional(), variables: variableSchema.refine((value) => object(value).type === 'object').optional(),
  mcpServers: z.union([mcpSource, z.array(mcpSource)]).optional(),
});

const pluginRootFields = new Set(['command', 'args', 'cwd', 'env']);

function configurationValues(pluginRoot?: string) {
  const byText = new Map<string, ValueResolution>();
  const rootedByText = new Map<string, ValueResolution>();
  return (text: string, field?: string) => {
    const root = field !== undefined && pluginRootFields.has(field) ? pluginRoot : undefined;
    const cache = root === undefined ? byText : rootedByText;
    const known = cache.get(text);
    if (known) return known;
    const resolved = resolveValue(text, pluginRoot !== undefined, root);
    cache.set(text, resolved);
    return resolved;
  };
}

function classifyName(name: string, header = false): 'credential' | 'configuration' | 'unknown' {
  if (header ? locationHeader.test(name) : locationOrProcessConfiguration(name)) return 'configuration';
  if (credentialName.test(name)) return 'credential';
  return /^HOME$/iu.test(name) || configurationName.test(name) ? 'configuration' : 'unknown';
}

function expand(input: unknown, resolve: ReturnType<typeof configurationValues>): unknown {
  const pending: { source: object; target: Record<string, unknown> | unknown[]; field: string | undefined }[] = [];
  function copy(value: unknown, field: string | undefined): unknown {
    if (typeof value === 'string') return resolve(value, field).value;
    if (!value || typeof value !== 'object') return value;
    const target = Array.isArray(value) ? new Array<unknown>(value.length) : {};
    pending.push({ source: value, target, field });
    return target;
  }
  const result = copy(input, undefined);
  while (pending.length) {
    const { source, target, field } = pending.pop()!;
    for (const [key, value] of Object.entries(source)) Object.defineProperty(target, key, {
      value: copy(value, field ?? key), writable: true, enumerable: true, configurable: true,
    });
  }
  return result;
}

function collectUrlForms(values: Set<string>, url: string, offset: number, value: string, urlUntraced?: () => void) {
  try {
    const observed = serializedCursorMcpUrlForms(url, offset, value);
    for (const form of observed.forms) if (isCursorCredentialValue(form)) values.add(form);
    if (!observed.untraced) return;
  } catch { /* A failed URL must leave earlier and sibling observations intact. */ }
  urlUntraced?.();
}

type UrlTracing = { declaredValues?: readonly string[]; urlUntraced?: () => void };

// The fields of the transport a server does not use reach nothing. Cursor starts a project, user
// or inline server that has a command over stdio (the file schema's union, 977.js JO), and builds
// a plugin server with a URL as an HTTP server (977.js OD, 544.js EN).
const unusedFields = { stdio: new Set(['url', 'headers', 'auth']), http: new Set(['args', 'env', 'cwd', 'envFile']) };
function serverRoute(fields: Readonly<Record<string, unknown>>, plugin: boolean) {
  if (plugin && fields.url) return 'http';
  if (plugin && fields.command) return 'stdio';
  return 'command' in fields ? 'stdio' : 'url' in fields ? 'http' : undefined;
}

function mcpCredentialObservations() {
  return { opaque: new Set<string>(), spellings: [] as CursorCredentialForm[] };
}

function collectServer({ opaque: values, spellings }: ReturnType<typeof mcpCredentialObservations>, server: unknown,
  template: unknown, resolve: ReturnType<typeof configurationValues> | undefined,
  { declaredValues = [], urlUntraced }: UrlTracing, source?: CursorJsonLocation, plugin = false) {
  const fields = object(server);
  const route = serverRoute(fields, plugin);
  if (!route) return;
  const { auth, headers, url } = fields;
  const admittedHeaders = new Set<string>();
  const clientId = object(auth).CLIENT_ID;
  // Cursor's static client factory trims the ID and skips blank or unresolved IDs.
  const effectiveClientId = typeof clientId === 'string' && !/\$\{[^}]*\}/u.test(clientId) ? clientId.trim() : '';
  function visit(value: unknown, raw: unknown, path: readonly string[], location: CursorJsonLocation | undefined) {
    if (typeof value === 'string') {
      const [field, name = ''] = path;
      const isHttp = field === 'headers';
      const isMap = isHttp || field === 'env';
      const trim = (text: string, marked = false) =>
        cursorTrimmedCredential(text, isHttp ? 'http' : field === 'env' || marked ? 'javascript' : 'none');
      const key = classifyName(name, isHttp);
      const spelling = typeof raw === 'string' ? cursorJsonStringSpelling(location, raw) : undefined;
      type Written = (from: number, length: number) => string;
      function protectForm(form: CursorCredentialForm) {
        if (form.token || form.wholeOnly || form.authoredJson) spellings.push(form);
        else values.add(form.value);
      }
      function protectWritten(form: CursorExactCredentialForm, from: number, writtenForm: Written) {
        if (!spelling) return;
        const written = cursorAuthoredJsonSpelling(form, (at, end) => writtenForm(from + at, end - at));
        if (written.value !== form.value) protectForm(written);
      }
      function protectForms(value: string, token?: CursorSchemeToken, authored?: { at: number; written: Written }) {
        const exact = { value, token };
        protectForm(exact);
        for (const reading of cursorCredentialReadings(value)) protectForm(reading);
        if (authored) protectWritten(exact, authored.at, authored.written);
      }
      function protectLiteral(text: string, floor: number, marked = false, authored?: { at: number; written: Written }) {
        if (!isCursorCredentialValue(text, floor)) return;
        protectForms(text, cursorGenuineToken(trim(text, marked)), authored);
      }
      const resolution = typeof raw === 'string' ? resolve?.(raw, field) : undefined;
      const configured = resolution?.template ?? value;
      const effective = resolution?.value ?? value;
      const configuredReferences = cursorConfiguredReferences(configured);
      const effectiveReferences: CursorReference[] = [];
      // Only syntax written into the template can survive expansion as a reference.
      for (const reference of configuredReferences) {
        const at = resolution ? effectiveReferenceAt(reference, resolution) : reference.at;
        if (at !== undefined) effectiveReferences.push({ ...reference, at, end: at + reference.end - reference.at });
      }
      function configuredWritten(at: number, length: number): string {
        const rooted = resolution ? copyOffset(resolution.prepared, at, length, 'output') : at;
        const source = rooted === undefined || !resolution ? rooted : copyOffset(resolution.rooted, rooted, length, 'output');
        return source === undefined ? JSON.stringify(configured.slice(at, at + length)).slice(1, -1)
          : spelling!.slice(source, source + length);
      }
      function effectiveWritten(at: number, length: number): string {
        if (!resolution) return configuredWritten(at, length);
        const end = at + length;
        let cursor = at;
        let written = '';
        for (const copy of resolution.copies) {
          const from = Math.max(cursor, copy.output);
          const to = Math.min(end, copy.output + copy.length);
          if (from >= to) continue;
          written += JSON.stringify(effective.slice(cursor, from)).slice(1, -1);
          written += configuredWritten(copy.source + from - copy.output, to - from);
          cursor = to;
          if (cursor === end) break;
        }
        return written + JSON.stringify(effective.slice(cursor, end)).slice(1, -1);
      }

      const authorization = isHttp && authorizationHeaders.has(name.toLowerCase());
      const clientSecret = field === 'auth' && name === 'CLIENT_SECRET';
      const fieldFloor = clientSecret ? 1 : isMap && key === 'credential' ? 8 : Infinity;
      const substitutions = resolution?.substitutions ?? [];
      const environment = substitutions.filter((item) => item.origin === 'environment');
      const { start, text: trimmedEffective } = trim(effective);
      const end = start + trimmedEffective.length;
      const wholeDefault = substitutions.find((item) => item.origin === 'default'
        && item.at <= start && end <= item.at + item.value.length);
      const contains = (position: { at: number; end: number }, from: number, to: number) => position.at <= from && to <= position.end;
      function urlLiteral(from: number, to: number, decoded: string, query: boolean) {
        const authored = cursorPassedThrough(effective.slice(from, to), effectiveReferences, from);
        return authored.passed.length ? decodedCursorMcpUrlLiteral(authored.rest, query) : decoded;
      }
      const urlCredentials = field === 'url' ? [...cursorMcpUrlCredentialValues(effective)].flatMap((entry) => {
        const { name, decoded, from, to, scheme } = entry;
        const writtenToken = scheme?.writtenToken;
        const whole = name === undefined || name.toLowerCase() === 'sig' || classifyName(name) === 'credential';
        if ((!whole && !scheme?.single) || !isCursorCredentialValue(decoded, 8)
          || !isCursorCredentialValue(urlLiteral(from, to, decoded, name !== undefined), 8)) return [];
        if (writtenToken && cursorPassedThrough(effective.slice(writtenToken.from, writtenToken.to),
          effectiveReferences, writtenToken.from).only) return [];
        return [{ ...entry, whole }];
      }) : [];
      // A substitution that supplies the complete scheme value, or its public prefix,
      // follows the query grammar. An opaque duplicate would count scheme characters at a cut.
      const isUrlSchemeSubstitution = (item: Substitution) => urlCredentials.some(({ from, to, whole, scheme }) => whole && scheme
        && item.at >= from && (item.at + item.value.length <= scheme.writtenToken.from
          || (item.at === from && item.at + item.value.length === to)));

      type View = { text: string; at: number; references: readonly CursorReference[]; written: Written };
      function observe(view: View, additionalFloor = Infinity, inherited: typeof environment = []) {
        const trimmed = trim(view.text);
        const { text: actual } = trimmed;
        const start = view.at + trimmed.start;
        const end = start + actual.length;
        const references = cursorPassedThrough(actual, view.references, start);
        const firstReference = references.passed.find((ref) => ref.at === start && /^\s/u.test(actual.slice(ref.end - start)));
        const word = isMap ? firstReference ? actual.slice(0, firstReference.end - start) : firstWord.exec(actual)?.[0] : undefined;
        const rule = word === undefined ? undefined : entryTokenRule(word, authorization, key === 'credential');
        const floor = rule?.floor;
        const token = rule && word !== undefined ? cursorTokenAfter(actual, word.length, rule.separator) : undefined;
        const tokenAt = end - (token?.length ?? 0);
        const tokenReference = references.passed.find((ref) => ref.end === end && word !== undefined
          && ref.at >= start + word.length && (rule?.separator === 'whitespace' ? /^\s+$/u : /^[\t ]+$/u)
            .test(actual.slice(word.length, ref.at - start)));
        const tokenText = token === undefined ? '' : cursorPassedThrough(token, view.references, tokenAt).rest.trim();
        const literalToken = tokenText === '' ? undefined : token;
        const alone = literalToken !== undefined && floor !== undefined && tokenText.length >= floor && !isCursorGenuineScheme(literalToken);
        const schemeWord = authorization || token !== undefined || (floor !== undefined && tokenReference) ? word : undefined;
        const rawWord = authorization && word !== undefined && !isCursorGenuineScheme(word)
          && cursorPassedThrough(word, view.references, start).rest.trim().length >= 8
          && !inherited.some((item) => contains({ at: item.at, end: item.at + item.value.length }, start, start + word.length));

        // Inherited bytes have their own credential route and carry no configured reference syntax.
        let inferred = false;
        for (const item of inherited) {
          if (isUrlSchemeSubstitution(item)) continue;
          const variable = classifyName(item.name);
          const literal = item.value.trim();
          if (isCursorGenuineScheme(literal)
            || (literal === schemeWord && !item.marked && variable !== 'credential')) continue;
          const candidate = isMap && (key === 'credential' || variable === 'credential'
            || (isHttp ? key === 'unknown' : key === 'unknown' || variable === 'unknown'));
          inferred ||= candidate;
          const minimum = item.marked || clientSecret ? 1 : candidate || variable === 'credential' ? 8 : Infinity;
          protectLiteral(item.value, minimum, item.marked);
          if (field === 'url' && isCursorCredentialValue(item.value, minimum)) {
            collectUrlForms(values, effective, item.at, item.value, urlUntraced);
          }
        }
        if (alone) protectLiteral(literalToken, floor, false, { at: tokenAt, written: view.written });
        if (rawWord) protectLiteral(word, 8, false, { at: start, written: view.written });

        const minimum = Math.min(fieldFloor, additionalFloor, inferred && !alone ? 8 : Infinity);
        const literalLength = references.passed.length ? references.rest.trim().length : view.text.length;
        if (!references.only && !schemeBeforeReferences(actual, references.rest, authorization)
          && literalLength >= minimum && isCursorCredentialValue(view.text)) {
          const split = literalToken !== undefined && !rawWord && (floor === 8 || alone)
            ? { at: tokenAt - view.at, count: literalToken.length } : cursorGenuineToken(trimmed);
          protectForms(view.text, split, { at: view.at, written: view.written });
          if (view === effectiveView) {
            if (isHttp) admittedHeaders.add(name);
            if (clientSecret && effectiveClientId && typeof url === 'string' && parseCursorMcpUrl(url)) {
              spellings.push(...cursorOAuthClientWireForms(effectiveClientId, { value: effective, token: split }));
            }
          }
        }

        // These references still appear in what Cursor sends. Only their authored fallbacks
        // contribute literal text. A fallback in the token slot can use that slot's floor.
        for (const ref of references.passed) if (ref.fallback) {
          const from = ref.fallback.at;
          const fallback = configured.slice(from, ref.fallback.end);
          const tokenFloor = ref === tokenReference && /^\S+$/u.test(fallback) ? floor : undefined;
          observe({ text: fallback, at: from, references: configuredReferences, written: configuredWritten }, tokenFloor);
        }
      }

      const effectiveView = { text: effective, at: 0, references: effectiveReferences, written: effectiveWritten };
      observe(effectiveView,
        wholeDefault && classifyName(wholeDefault.name) === 'credential' ? 8 : Infinity, environment);

      for (const item of substitutions) {
        if (item.origin !== 'default' || item.value === '' || isUrlSchemeSubstitution(item)) continue;
        const minimum = classifyName(item.name) === 'credential' ? 8 : Infinity;
        if (field === 'url' && isCursorCredentialValue(item.value, minimum)) {
          collectUrlForms(values, effective, item.at, item.value, urlUntraced);
        }
        if (item === wholeDefault || effectiveReferences.some((ref) => contains(ref, item.at, item.at + item.value.length))) continue;
        const authored = configuredReferences.find((ref) => ref.fallback?.at === item.source)?.fallback;
        observe({ text: authored ? configured.slice(authored.at, authored.end) : item.value,
          at: item.source, references: configuredReferences, written: configuredWritten }, minimum);
      }

      if (field === 'url') {
        for (const { name, decoded, encoded, serialized, from, to, whole, scheme } of urlCredentials) {
          if (whole) for (const reading of cursorCredentialReadings(decoded)) protectForm(reading);
          const rawValue = effective.slice(from, to);
          const writtenToken = scheme?.writtenToken;
          const encodedRange = writtenToken && { at: writtenToken.offset, count: writtenToken.encoded.length };
          const authoredRange = writtenToken && { at: writtenToken.from - from, count: writtenToken.to - writtenToken.from };
          if (!scheme) {
            for (const value of [decoded, encoded, rawValue, serialized]) protectForm({ value });
            protectWritten({ value: rawValue }, from, effectiveWritten);
            collectUrlForms(values, effective, from, rawValue, urlUntraced);
            continue;
          }
          const { range, tokenFloor, serializedRange } = scheme;
          if (whole) {
            protectForm({ value: decoded, token: range });
            protectForm({ value: encoded, token: encodedRange });
            protectForm({ value: serialized, token: serializedRange });
            protectForm({ value: rawValue, token: authoredRange });
            protectWritten({ value: rawValue, token: authoredRange }, from, effectiveWritten);
          }
          const token = decoded.slice(range.at, range.at + range.count);
          const { from: tokenFrom, to: tokenTo, encoded: encodedToken } = scheme.writtenToken;
          const tokenLiteral = urlLiteral(tokenFrom, tokenTo, token, name !== undefined);
          const tokenAlone = tokenLiteral.trim().length >= (whole ? tokenFloor : 16) && isCursorCredentialValue(token);
          if (tokenAlone) {
            const rawToken = effective.slice(tokenFrom, tokenTo);
            protectForm({ value: token });
            protectForm({ value: encodedToken });
            protectForm({ value: rawToken });
            if (serializedRange) protectForm({ value: serialized.slice(serializedRange.at, serializedRange.at + serializedRange.count) });
            protectWritten({ value: rawToken }, tokenFrom, effectiveWritten);
            for (const reading of cursorCredentialReadings(token)) protectForm(reading);
            collectUrlForms(values, effective, tokenFrom, rawToken, urlUntraced);
          }
        }
        // A literal URL can contain a credential the application declared independently.
        for (const declared of declaredValues) {
          if (!isCursorCredentialValue(declared)) continue;
          for (let offset = effective.indexOf(declared); offset >= 0; offset = effective.indexOf(declared, offset + declared.length)) {
            collectUrlForms(values, effective, offset, declared, urlUntraced);
          }
        }
      }
    } else if (Array.isArray(value)) {
      for (const [index, child] of value.entries()) visit(child, Array.isArray(raw) ? raw[index] : undefined, path, cursorJsonChild(location, index));
    } else {
      const original = object(raw);
      for (const [key, child] of Object.entries(object(value))) visit(child, original[key], [...path, key], cursorJsonChild(location, key));
    }
  }
  const original = object(template);
  for (const [key, child] of Object.entries(fields)) {
    if (!unusedFields[route].has(key)) visit(child, original[key], [key], cursorJsonChild(source, key));
  }
  if (admittedHeaders.size && typeof url === 'string' && parseCursorMcpUrl(url)) {
    // File and inline configurations both pass the complete string map to the transport.
    const transportHeaders = strings.safeParse(headers);
    if (transportHeaders.success) spellings.push(...cursorMcpHeaderCredentialForms(transportHeaders.data, admittedHeaders));
  }
}

function convertedEntries(map: unknown, convert: (name: string, value: unknown) => string | undefined) {
  if (!map || typeof map !== 'object') return map;
  return Object.fromEntries(Object.entries(map).flatMap(([name, value]) => {
    const text = convert(name, value);
    return text === undefined ? [] : [[name, text]];
  }));
}

// The SDK takes inline servers as given, without a schema (977.js JO), and sends each of these
// fields in JavaScript's string form: header values through Headers (an undefined x-cursor-auth is
// skipped), environment values through the spawn (an undefined one is skipped), a truthy client
// secret through btoa and URLSearchParams, and the URL through new URL.
function sentInlineServer(server: unknown) {
  if (!server || typeof server !== 'object') return server;
  const sent: Record<string, unknown> = { ...server };
  const { url, headers, env, auth } = sent;
  if (url !== undefined) sent.url = cursorConvertedText(url);
  if (headers !== undefined) sent.headers = convertedEntries(headers, (name, value) =>
    value === undefined && name.toLowerCase() === 'x-cursor-auth' ? '' : cursorConvertedText(value));
  if (env !== undefined) sent.env = convertedEntries(env, (_name, value) => value === undefined ? undefined : cursorConvertedText(value));
  const secret = object(auth).CLIENT_SECRET;
  if (secret && typeof secret !== 'string') sent.auth = { ...object(auth), CLIENT_SECRET: cursorConvertedText(secret) };
  return sent;
}

export function inlineCursorMcpCredentials(servers: Readonly<Record<string, CursorMcpServerConfig>> | undefined,
  tracing: UrlTracing = {}) {
  const observed = mcpCredentialObservations();
  // Inline servers receive literal strings, so only declared credentials are traced through their URLs.
  for (const server of Object.values(servers ?? {})) collectServer(observed, sentInlineServer(server), undefined, undefined, tracing);
  return observed;
}

export type McpReadOptions = UrlTracing & {
  signal?: AbortSignal; skipUnreadable?: () => void;
  // Receives values as each source yields them, so a bound that fires later keeps them.
  found?: (values: readonly CursorCredentialForm[]) => void;
};

export async function optionalPath<T>(read: () => Promise<T>, { signal, skipUnreadable }: McpReadOptions): Promise<T | undefined> {
  signal?.throwIfAborted();
  try {
    const operation = read();
    return await (signal ? awaitSignal({ operation, signal }) : operation);
  } catch (cause) {
    signal?.throwIfAborted();
    const code = (cause as NodeJS.ErrnoException)?.code ?? '';
    if (['ENOENT', 'ENOTDIR'].includes(code)) return undefined;
    if (skipUnreadable && ['EACCES', 'EPERM', 'ERR_ACCESS_DENIED', 'ELOOP', 'ENAMETOOLONG'].includes(code)) {
      skipUnreadable();
      return undefined;
    }
    throw cause;
  }
}

// Opening a FIFO waits for a writer and holds a libuv thread, so a file is opened
// without blocking and read only when the opened file is regular. Anything else is
// skipped and reported.
export async function readRegularFile(path: string, options: McpReadOptions, { follow = true, maximumBytes = Infinity } = {}) {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW);
  let opening: Promise<FileHandle> | undefined;
  let handle: FileHandle | undefined;
  try {
    handle = await optionalPath(() => (opening = open(path, flags)), options);
  } catch (cause) {
    // A bound that fires first leaves the open running on a hung mount; its handle closes when it settles.
    void opening?.then((late) => late.close().catch(() => undefined), () => undefined);
    throw cause;
  }
  if (!handle) return undefined;
  try {
    const file = await handle.stat();
    if (!file.isFile()) {
      options.skipUnreadable?.();
      return undefined;
    }
    if (file.size > maximumBytes) return undefined;
    return await optionalPath(() => handle.readFile({ encoding: 'utf8', signal: options.signal }), options);
  } finally { await handle.close(); }
}

async function readConfig(path: string, options: McpReadOptions, plugin = false, manifest = false) {
  const file = await optionalPath(() => plugin ? lstat(path) : stat(path), options);
  if (!file) return undefined;
  if (!file.isFile()) {
    if (!plugin) options.skipUnreadable?.();
    return undefined;
  }
  // The opened file is checked again, so a path swapped after the check is never read blocking.
  const content = await readRegularFile(path, options, plugin ? { follow: false, maximumBytes: 10_485_760 } : {});
  if (content === undefined) return undefined;
  let value: unknown;
  if (!manifest) value = parse(content);
  else try { value = JSON.parse(content); } catch { return undefined; }
  return { value, written: cursorJsonLocation(content, options.skipUnreadable) };
}

function object(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : {};
}

function pluginDefinitions(source: unknown, written: CursorJsonLocation | undefined) {
  const definitions = (servers: Record<string, FileServer>, location: CursorJsonLocation | undefined) =>
    Object.entries(servers).map(([name, template]) => ({ name, template, written: cursorJsonChild(location, name) }));
  const raw = object(source);
  const wrapped = pluginMap.safeParse(raw.mcpServers);
  if (wrapped.success && Object.keys(wrapped.data).length) return definitions(wrapped.data, cursorJsonChild(written, 'mcpServers'));
  const direct = Object.entries(raw).filter(([name, value]) => {
    if (name === 'mcpServers') return false;
    const entry = object(value);
    const label = name.toLowerCase();
    const metadataKeys = label === 'author' || label === 'owner' ? ['name']
      : label === 'source' ? ['source', 'repo', 'path', 'ref', 'sha']
        : label === 'metadata' ? ['description', 'version', 'pluginRoot'] : [];
    return !metadataKeys.some((key) => typeof entry[key] === 'string') && ('command' in entry || 'url' in entry);
  });
  const parsed = pluginMap.safeParse(Object.fromEntries(direct));
  return parsed.success ? definitions(parsed.data, written) : [];
}

async function pluginConfig(root: string, options: McpReadOptions) {
  const servers = new Map<string, { sourcePath: string; template: FileServer; written: CursorJsonLocation | undefined }>();
  for (const file of ['.mcp.json', 'mcp.json']) {
    const sourcePath = join(root, file);
    const config = await readConfig(sourcePath, options, true);
    for (const { name, template, written } of pluginDefinitions(config?.value, config?.written)) {
      if (!servers.has(name)) servers.set(name, { sourcePath, template, written });
    }
  }
  for (const file of ['.cursor-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    const manifest = join(root, file);
    const configured = await readConfig(manifest, options, true, true);
    const config = pluginManifest.safeParse(configured?.value);
    if (!config.success) continue;
    const sources = config.data.mcpServers;
    const location = cursorJsonChild(configured?.written, 'mcpServers');
    for (const [index, source] of (Array.isArray(sources) ? sources : [sources]).entries()) {
      if (typeof source === 'string' && (isAbsolute(source) || source.includes('..') || source.includes('://'))) continue;
      const sourcePath = typeof source === 'string' ? join(root, source) : manifest;
      const declaration = typeof source === 'string' ? await readConfig(sourcePath, options, true) : {
        value: source,
        written: Array.isArray(sources) ? cursorJsonChild(location, index) : location,
      };
      for (const { name, template, written } of pluginDefinitions(declaration?.value, declaration?.written)) {
        servers.set(name, { sourcePath, template, written });
      }
    }
    break;
  }
  return { root, servers };
}

async function localPlugins(home: string, options: McpReadOptions) {
  const root = join(home, '.cursor', 'plugins', 'local');
  const canonical = await optionalPath(() => realpath(root), options);
  if (canonical === undefined) return [];
  const entries = await optionalPath(() => readdir(root, { withFileTypes: true }), options) ?? [];
  const configs = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      const destination = await optionalPath(() => realpath(path), options);
      if (destination === undefined) continue;
      const offset = relative(canonical, destination);
      if (offset.startsWith('..') || isAbsolute(offset)) continue;
      if (!(await optionalPath(() => stat(path), options))?.isDirectory()) continue;
    }
    configs.push(pluginConfig(path, options));
  }
  return Promise.all(configs);
}

async function cachedMarketplacePlugins(home: string, options: McpReadOptions) {
  const root = join(home, '.cursor', 'plugins', 'cache');
  async function directories(path: string) {
    const entries = await optionalPath(() => readdir(path, { withFileTypes: true }), options) ?? [];
    const nested = await Promise.all(entries.map(async (entry) => {
      if (entry.name.startsWith('.')) return undefined;
      const directory = join(path, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && (await optionalPath(() => stat(directory), options))?.isDirectory())) {
        return directory;
      }
      return undefined;
    }));
    return nested.filter((directory) => directory !== undefined);
  }
  const marketplaces = await directories(root);
  const plugins = (await Promise.all(marketplaces.map(directories))).flat();
  const versions = (await Promise.all(plugins.map(directories))).flat();
  const configurations = await Promise.all([...plugins, ...versions].map(async (path) =>
    (await optionalPath(() => stat(join(path, '.cache-complete')), options))?.isFile() ? pluginConfig(path, options) : undefined));
  return configurations.filter((config) => config !== undefined);
}

type ObservedMcpServer = { name: string; sourcePath: string; config: unknown; template: unknown;
  resolve: ReturnType<typeof configurationValues>; written: CursorJsonLocation | undefined; plugin?: true };

export async function readCursorMcpConfigurations(cwd: string | undefined, settingSources: readonly CursorSettingSource[], options: McpReadOptions = {}) {
  const home = homedir();
  const pluginOptions = { ...options, skipUnreadable: options.skipUnreadable ?? (() => undefined) };
  const enabled = (name: CursorSettingSource) => settingSources.includes(name)
    || (settingSources.length === 1 && settingSources[0] === 'all');
  const [files, plugins] = await Promise.all([
    Promise.all([
      enabled('project') && cwd !== undefined ? projectMcpPath(cwd, options) : undefined,
      enabled('user') ? join(home, '.cursor', 'mcp.json') : undefined,
    ].map(async (path) => {
      const sourcePath = await path;
      return sourcePath === undefined ? [] : fileServers(sourcePath, options);
    })),
    enabled('plugins') ? Promise.all([localPlugins(home, pluginOptions), cachedMarketplacePlugins(home, pluginOptions)]).then((configs) => configs.flat()) : [],
  ]);
  return [...files.flat(), ...plugins.flatMap(({ root, servers }) => {
    const resolve = configurationValues(root);
    return [...servers].map(([name, { template, sourcePath, written }]): ObservedMcpServer => ({
      name, sourcePath, config: expand(template, resolve), template, resolve, written, plugin: true,
    }));
  })];
}

async function fileServers(sourcePath: string, options: McpReadOptions): Promise<ObservedMcpServer[]> {
  const file = await readConfig(sourcePath, options);
  const resolve = configurationValues();
  const parsed = fileConfig.safeParse(expand(file?.value, resolve));
  if (!parsed.success) return [];
  const templates = object(object(file?.value).mcpServers);
  const source = cursorJsonChild(file?.written, 'mcpServers');
  return Object.entries(parsed.data.mcpServers).map(([name, config]) =>
    ({ name, sourcePath, config, template: templates[name], resolve, written: cursorJsonChild(source, name) }));
}

export async function readCursorMcpCredentials(cwd: string | undefined, settingSources: readonly CursorSettingSource[], options?: McpReadOptions) {
  const observed = mcpCredentialObservations();
  for (const { config, template, resolve, written, plugin } of await readCursorMcpConfigurations(cwd, settingSources, options)) {
    collectServer(observed, config, template, resolve, options ?? {}, written, plugin);
  }
  return observed;
}

async function projectMcpPath(cwd: string, options: McpReadOptions) {
  if (!(await optionalPath(() => stat(cwd), options))?.isDirectory()) return undefined;
  let root = cwd;
  try {
    const { stdout } = await git('git', ['rev-parse', '--show-toplevel'], { cwd, windowsHide: true, timeout: 3_000, killSignal: 'SIGKILL', signal: options.signal });
    root = stdout.trim() || cwd;
  } catch {
    options.signal?.throwIfAborted();
    // Git may be unavailable or disallowed by the Node permission model.
  }
  return join(root, '.cursor', 'mcp.json');
}
