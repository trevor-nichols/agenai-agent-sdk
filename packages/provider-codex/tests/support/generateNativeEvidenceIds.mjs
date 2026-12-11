/** Generate the runtime's identifier paths and field shapes from every recorded release's Codex app-server schemas. */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const identifier = /^(?:id|ids|digest|digests|hash|hashes|checksum|checksums|sha\d*|\w+(?:Id|Ids|Digest|Digests|Hash|Hashes|Checksum|Checksums|Sha(?:\d+|[A-Z]\w*)?|_ids?|_digests?|_hash(?:es)?|_checksums?|_sha(?:\d+|_\w+)?))$/u;
const typedIdentifier = /(?:Id|Sha\d*|Digest|Hash|Checksum)$/u;
const variants = (schema) => schema.oneOf ?? schema.anyOf ?? [];
const refName = (schema) => schema.$ref?.split('/').at(-1);
const identifierType = (schema) => typedIdentifier.test(refName(schema) ?? '')
  || [schema.items, ...(schema.allOf ?? []), ...variants(schema)].some((part) => part && identifierType(part));

function identifierPaths(schema, definitions, references = new Set()) {
  if (!schema || typeof schema !== 'object') return [];
  const ref = refName(schema);
  if (ref) {
    if (references.has(ref)) throw new Error(`Recursive Codex evidence definition: ${ref}`);
    if (!(ref in definitions)) throw new Error(`Missing Codex evidence definition: ${ref}`);
    return identifierPaths(definitions[ref], definitions, new Set([...references, ref]));
  }

  const at = (part, prefix) => identifierPaths(part, definitions, references).map((path) => `${prefix}/${path}`);
  const paths = Object.entries(schema.properties ?? {}).flatMap(([name, field]) => {
    // The model writes the answer key, so it is text even though the wire field is called id.
    if (name === 'id' && references.has('ToolRequestUserInputQuestion')) return [];
    // These two nonstandard names are the app-server's connection process handle and attachment identity.
    if (identifier.test(name) || identifierType(field) || name === 'processHandle' || name === 'identityKey') {
      return [schema.required?.includes(name) ? name : `?${name}`];
    }
    // Codex serializes collab tool states as a map keyed by target thread ID.
    if (refName(field.additionalProperties ?? {}) === 'CollabAgentState') {
      return [`${name}/@threadId`, ...at(field.additionalProperties, `${name}/@state`)];
    }
    return at(field, name);
  });
  if (schema.items) paths.push(...at(schema.items, '*'));
  for (const part of schema.allOf ?? []) paths.push(...identifierPaths(part, definitions, references));

  const branches = variants(schema).map((part) => ({ part, paths: identifierPaths(part, definitions, references) }));
  const common = branches[0]?.paths.filter((path) => branches.every((branch) => branch.paths.includes(path))) ?? [];
  paths.push(...common);
  for (const { part, paths: fields } of branches) {
    const tag = Object.entries(part.properties ?? {}).find(([name, field]) =>
      part.required?.includes(name) && field.enum?.length === 1 && typeof field.enum[0] === 'string');
    const selector = tag ? `=${tag[0]}:${tag[1].enum[0]}` : undefined;
    if (selector && fields.length > 0) paths.push(selector);
    for (const path of fields.filter((path) => !common.includes(path))) {
      const member = path.split('/', 1)[0].replace(/^\?/u, '');
      // A field owned by a single variant has an unambiguous shape even when Codex reports a new tag.
      const owners = branches.filter(({ part }) => Object.hasOwn(part.properties ?? {}, member));
      paths.push(selector && owners.length !== 1 ? `${selector}/${path}` : path);
    }
  }
  return [...new Set(paths)].sort();
}

function nativeEvidenceIdentifierInventory(notification, request) {
  const methods = Object.fromEntries([notification, request].flatMap(({ oneOf, definitions }) =>
    oneOf.flatMap(({ properties }) => {
      const paths = identifierPaths(properties.params, definitions);
      // Evidence flattens the JSON-RPC envelope's RequestId into params as jsonRpcId.
      if (identifierType(properties.id ?? {})) paths.push('jsonRpcId');
      return paths.length === 0 ? [] : [[properties.method.enum[0], paths]];
    })));
  return { methods, item: identifierPaths(notification.definitions.ThreadItem, notification.definitions) };
}

/** Every release recorded under `releases/`, oldest first. */
const RELEASES = readdirSync(new URL('./releases/', import.meta.url))
  .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }));

function load(release, name) {
  return JSON.parse(readFileSync(new URL(`./releases/${release}/${name}.schema.json`, import.meta.url), 'utf8'));
}

/** Keep only the schema vocabulary needed to spot additional fields at runtime. */
function fieldShape(schema) {
  if (typeof schema !== 'object' || schema === null) return null;
  const reference = refName(schema);
  if (reference) return reference;
  const properties = schema.properties ?? (schema.additionalProperties === false
    || schema.type === 'object' && schema.additionalProperties === undefined ? {} : undefined);
  const fields = properties && Object.fromEntries(Object.entries(properties).map(([key, child]) => [key, fieldShape(child)]));
  const tag = Object.entries(properties ?? {}).find(([key, child]) =>
    schema.required?.includes(key) && child.enum?.length === 1 && typeof child.enum[0] === 'string');
  const branches = [...variants(schema), ...(schema.allOf ?? [])].map(fieldShape).filter((part) => part !== null);
  const items = fieldShape(schema.items);
  const additional = schema.additionalProperties === true ? true : fieldShape(schema.additionalProperties);
  return fields || branches.length || items || additional
    ? { ...(fields && { fields }), ...(tag && { tag: [tag[0], tag[1].enum[0]] }),
      ...(branches.length && { branches }), ...(items && { items }), ...(additional && { additional }) }
    : null;
}

function methodParams(bundle) {
  return bundle.oneOf.map(({ properties }) => [properties.method.enum[0], properties.params]);
}

const fieldShapes = (params, definitions) => ({
  methods: Object.fromEntries(params.map(([method, schema]) => [method, fieldShape(schema)])),
  definitions: Object.fromEntries(Object.entries(definitions).map(([name, schema]) => [name, fieldShape(schema)])),
});

/**
 * One shape for each name any release declares. Where releases differ, each release's shape is a branch, so a field
 * either declares is known; one a release leaves open stays open.
 */
function mergeShapes(all) {
  const merge = (key) => {
    const merged = {};
    for (const shapes of all) {
      for (const [name, shape] of Object.entries(shapes[key])) {
        if (!Object.hasOwn(merged, name)) merged[name] = [];
        if (!merged[name].some((known) => JSON.stringify(known) === JSON.stringify(shape))) merged[name].push(shape);
      }
    }
    return Object.fromEntries(Object.entries(merged).map(([name, shapes]) =>
      [name, shapes.length === 1 ? shapes[0] : shapes.includes(null) ? null : { branches: shapes }]));
  };
  return { methods: merge('methods'), definitions: merge('definitions') };
}

function renderFieldShapes({ methods, definitions }) {
  const rows = (entries) => Object.entries(entries).map(([name, shape]) => `    ${JSON.stringify(name)}: ${JSON.stringify(shape)},`);
  return `{ methods: {\n${rows(methods).join('\n')}\n  }, definitions: {\n${rows(definitions).join('\n')}\n  } }`;
}

/** The identifier paths of each method any release declares, and of its items, as every release declares them. */
function mergeInventories(all) {
  const methods = {};
  for (const inventory of all) {
    for (const [method, paths] of Object.entries(inventory.methods)) methods[method] = [...new Set([...(methods[method] ?? []), ...paths])];
  }
  return { methods, item: [...new Set(all.flatMap(({ item }) => item))] };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const bundles = RELEASES.map((release) => ({
    notification: load(release, 'ServerNotification'), request: load(release, 'ServerRequest'), modelList: load(release, 'ModelListResponse'),
  }));
  const { methods, item } = mergeInventories(bundles.map(({ notification, request }) => nativeEvidenceIdentifierInventory(notification, request)));
  const shapesOf = (pick) => renderFieldShapes(mergeShapes(bundles.map(pick)));
  const rows = Object.entries(methods).map(([method, paths]) => `  ${JSON.stringify(method)}: ${JSON.stringify(paths)},`);
  const contents = `// Generated by tests/support/generateNativeEvidenceIds.mjs from Codex's app-server schemas.\n`
    + `export const CODEX_NATIVE_EVIDENCE_IDS: Readonly<Record<string, readonly string[]>> = {\n${rows.join('\n')}\n};\n\n`
    + `export const CODEX_NATIVE_ITEM_IDS: readonly string[] = ${JSON.stringify(item)};\n`;
  const output = new URL('../../src/node/nativeEvidenceIds.generated.ts', import.meta.url);
  const fields = new URL('../../src/node/nativeFieldShapes.generated.ts', import.meta.url);
  const shapes = '// Generated by tests/support/generateNativeEvidenceIds.mjs from Codex\'s app-server schemas.\n'
    + "import type { CodexNativeFieldShapes } from './nativeFieldShapes.js';\n\n"
    + `export const CODEX_NOTIFICATION_SHAPES: CodexNativeFieldShapes = ${shapesOf(({ notification }) => fieldShapes(methodParams(notification), notification.definitions))};\n\n`
    + `export const CODEX_REQUEST_SHAPES: CodexNativeFieldShapes = ${shapesOf(({ request }) => fieldShapes(methodParams(request), request.definitions))};\n\n`
    + `export const CODEX_RECEIPT_SHAPES: CodexNativeFieldShapes = ${shapesOf(({ modelList }) => fieldShapes([['model/list', modelList]], modelList.definitions))};\n`;
  if (process.argv.includes('--check')) {
    if (readFileSync(output, 'utf8') !== contents) throw new Error('Codex native identifier inventory is out of date.');
    if (readFileSync(fields, 'utf8') !== shapes) throw new Error('Codex native field inventory is out of date.');
  } else {
    writeFileSync(output, contents);
    writeFileSync(fields, shapes);
  }
}
