// ------------------------------------------------------------------------------------------------
//                nativeSurfaceSchema.ts - The native surface a Codex app-server schema bundle declares - Dependencies: node:fs
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { installedCodexHome, runInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';

// ------------------------------------------------------------------------------------------------
//                Surface
// ------------------------------------------------------------------------------------------------

export const CODEX_NATIVE_SURFACE_KINDS = [
  'client_request', 'server_request', 'server_notification', 'client_notification', 'client_capability',
] as const;
export type CodexNativeSurfaceKind = (typeof CODEX_NATIVE_SURFACE_KINDS)[number];

/** Every name of each kind, sorted, and the requests the bundle without `--experimental` leaves out. */
export interface CodexNativeSurface {
  readonly surface: Readonly<Record<CodexNativeSurfaceKind, readonly string[]>>;
  readonly experimental: Readonly<Record<'client_request' | 'server_request', readonly string[]>>;
  readonly definitionFields: CodexDefinitionFields;
}

type CodexDefinitionFields = Readonly<Record<'server_request' | 'server_notification', readonly string[]>>;

const METHOD_FILES = {
  client_request: 'ClientRequest.json',
  server_request: 'ServerRequest.json',
  server_notification: 'ServerNotification.json',
  client_notification: 'ClientNotification.json',
} as const;

type JsonObject = Readonly<Record<string, unknown>>;

function object(value: unknown, where: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} is not a JSON object.`);
  return value as JsonObject;
}

function readJson(directory: string, file: string): JsonObject {
  return object(JSON.parse(readFileSync(join(directory, file), 'utf8')), file);
}

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** Inventory fields of all definitions, including those nested in arrays and schema variants. */
export function codexDefinitionFields(notification: JsonObject, request: JsonObject): CodexDefinitionFields {
  const paths = (bundle: JsonObject): string[] => {
    const found: string[] = [];
    const visit = (value: unknown, path: string): void => {
      if (Array.isArray(value)) {
        value.forEach((entry, index) => visit(entry, `${path}/${index}`));
      } else if (value !== null && typeof value === 'object') {
        for (const [name, entry] of Object.entries(value)) {
          const key = name.replaceAll('~', '~0').replaceAll('/', '~1');
          if (path.endsWith('/properties')) found.push(`${path}/${key}`);
          visit(entry, `${path}/${key}`);
        }
      }
    };
    visit(bundle.definitions, '/definitions');
    return sorted(found);
  };
  return { server_notification: paths(notification), server_request: paths(request) };
}

/** Each variant's `properties.method` `const`, or every value of its `enum`. */
function methods(directory: string, file: string): string[] {
  const variants = readJson(directory, file).oneOf;
  if (!Array.isArray(variants)) throw new Error(`${file} has no oneOf variants.`);
  return sorted(variants.flatMap((variant, index) => {
    const method = object(object(object(variant, `${file} variant ${index}`).properties, `${file} variant ${index} properties`).method,
      `${file} variant ${index} method`);
    const values = method.const !== undefined ? [method.const] : method.enum;
    if (!Array.isArray(values) || values.length === 0 || !values.every((value) => typeof value === 'string')) {
      throw new Error(`${file} variant ${index} names no method.`);
    }
    return values as string[];
  }));
}

function capabilities(directory: string): string[] {
  const definitions = object(readJson(directory, 'codex_app_server_protocol.schemas.json').definitions, 'definitions');
  return sorted(Object.keys(object(object(definitions.InitializeCapabilities, 'InitializeCapabilities').properties,
    'InitializeCapabilities properties')));
}

/** The surface of the bundle in `experimentalDirectory`, compared with the bundle generated without `--experimental`. */
export function readCodexNativeSurface(experimentalDirectory: string, plainDirectory: string): CodexNativeSurface {
  const surface = {
    client_request: methods(experimentalDirectory, METHOD_FILES.client_request),
    server_request: methods(experimentalDirectory, METHOD_FILES.server_request),
    server_notification: methods(experimentalDirectory, METHOD_FILES.server_notification),
    client_notification: methods(experimentalDirectory, METHOD_FILES.client_notification),
    client_capability: capabilities(experimentalDirectory),
  };
  const experimental = (kind: 'client_request' | 'server_request') => {
    const plain = new Set(methods(plainDirectory, METHOD_FILES[kind]));
    return surface[kind].filter((name) => !plain.has(name));
  };
  const definitionFields = codexDefinitionFields(readJson(experimentalDirectory, METHOD_FILES.server_notification),
    readJson(experimentalDirectory, METHOD_FILES.server_request));
  return { surface, experimental: { client_request: experimental('client_request'), server_request: experimental('server_request') }, definitionFields };
}

// ------------------------------------------------------------------------------------------------
//                Differences
// ------------------------------------------------------------------------------------------------

/** One line per name the actual surface adds, removes or reclassifies relative to the expected one. */
export function codexNativeSurfaceDifferences(expected: CodexNativeSurface, actual: CodexNativeSurface): string[] {
  const lines: string[] = [];
  const compare = (label: string, before: readonly string[], after: readonly string[]) => {
    const known = new Set(before);
    const now = new Set(after);
    for (const name of after) if (!known.has(name)) lines.push(`${label} added: ${name}`);
    for (const name of before) if (!now.has(name)) lines.push(`${label} removed: ${name}`);
  };
  for (const kind of CODEX_NATIVE_SURFACE_KINDS) compare(kind, expected.surface[kind], actual.surface[kind]);
  compare('experimental client_request', expected.experimental.client_request, actual.experimental.client_request);
  compare('experimental server_request', expected.experimental.server_request, actual.experimental.server_request);
  for (const kind of ['server_notification', 'server_request'] as const) {
    compare(`${kind} schema field`, expected.definitionFields[kind], actual.definitionFields[kind]);
  }
  return lines;
}

// ------------------------------------------------------------------------------------------------
//                Installed Codex
// ------------------------------------------------------------------------------------------------

/** Generates both bundles from the `codex` on the PATH into a temporary directory, reads them, and removes it. */
export async function generateInstalledCodexNativeSurface(): Promise<Readonly<{
  version: string;
  surface: CodexNativeSurface;
  modelListSchema: JsonObject;
}>> {
  const scope = await installedCodexHome('codex-native-surface-');
  await writeInstalledCodexConfig(scope.codexHome);
  try {
    const experimental = join(scope.base, 'exp');
    const plain = join(scope.base, 'plain');
    // Codex writes its schemas there: each a directory the launch is given.
    for (const directory of [experimental, plain]) await mkdir(directory);
    await runInstalledCodex(['app-server', 'generate-json-schema', '--experimental', '--out', experimental], { ...scope, cwd: scope.work, paths: [experimental] });
    await runInstalledCodex(['app-server', 'generate-json-schema', '--out', plain], { ...scope, cwd: scope.work, paths: [plain] });
    const { stdout } = await runInstalledCodex(['--version'], { ...scope, cwd: scope.work });
    return { version: stdout.trim(), surface: readCodexNativeSurface(experimental, plain),
      modelListSchema: readJson(experimental, 'v2/ModelListResponse.json') };
  } finally {
    await scope.dispose();
  }
}
