// ------------------------------------------------------------------------------------------------
//                surface.ts - The native surface inventory and OpenCode's own OpenAPI routes - Node test support
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

export type SurfaceEntry = Readonly<{ status: string; test?: string; note: string }>;

export type SurfaceInventory = Readonly<{
  operations: Readonly<Record<string, SurfaceEntry>>;
  beyondDocument: Readonly<Record<string, SurfaceEntry>>;
  events: Readonly<Record<string, SurfaceEntry>>;
  statuses: Readonly<Record<string, string>>;
}>;

export const SURFACE_INVENTORY = JSON.parse(readFileSync(new URL('./surfaceInventory.json', import.meta.url), 'utf8')) as SurfaceInventory;

/** `METHOD path` for every operation an OpenAPI document lists. */
export function openCodeDocumentRoutes(document: unknown): readonly string[] {
  const paths = (document as { paths: Record<string, Record<string, unknown>> }).paths;
  return Object.entries(paths).flatMap(([path, item]) => Object.keys(item)
    .filter((method) => ['get', 'post', 'put', 'patch', 'delete'].includes(method)).map((method) => `${method.toUpperCase()} ${path}`)).sort();
}

/** The event types the document lists for `GET /api/event`'s `types` filter: every type OpenCode's stream carries. */
export function openCodeDocumentEvents(document: unknown): readonly string[] {
  const parameters = (document as { paths: Record<string, { get?: { parameters?: { name: string; schema: unknown }[] } }> }).paths['/api/event']?.get?.parameters;
  const types = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (Array.isArray(record.enum)) for (const entry of record.enum) if (typeof entry === 'string') types.add(entry);
      Object.values(record).forEach(walk);
    }
  };
  walk(parameters?.find((parameter) => parameter.name === 'types')?.schema);
  return [...types].sort();
}

/** The inventory route a concrete `METHOD path` request matches, given each route's pattern. */
function routeMatcher(inventory: SurfaceInventory): (request: string) => string | undefined {
  const patterns = [...Object.keys(inventory.operations), ...Object.keys(inventory.beyondDocument)].map((route) => {
    const [method, template] = route.split(' ') as [string, string];
    const path = new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/gu, '\\$&').replace(/\\?\{[^}]+\\?\}/gu, '[^/]+').replace(/\/\\\*$/u, '/.+')}$`, 'u');
    return { route, method, path };
  });
  return (request) => {
    const [method, path] = request.split(' ') as [string, string];
    return patterns.find((pattern) => pattern.method === method && pattern.path.test(path))?.route;
  };
}

/** The inventory route a concrete request matched, or undefined. */
export function surfaceRouteOf(method: string, path: string, inventory: SurfaceInventory = SURFACE_INVENTORY): string | undefined {
  return routeMatcher(inventory)(`${method} ${path}`);
}

/** Every name the inventory must hold a disposition for, by where it was found. */
export interface SurfaceSources {
  /** What an OpenAPI document lists: the one recorded from OpenCode 2.2.5, or the installed OpenCode's own. */
  readonly documentRoutes: readonly string[];
  readonly documentEvents: readonly string[];
  /** Event types the recorded traffic carries, and `METHOD path` requests the recorded login exchanges make. */
  readonly recordedEvents: readonly string[];
  readonly recordedRequests: readonly string[];
  /** Requests the provider made while driven: each must be a route the inventory supports. */
  readonly calledRequests?: readonly string[];
}

/**
 * What keeps the inventory from accounting for every name its sources hold: a name with no disposition, a disposition
 * no source names, an unknown status, a missing reason, a supported entry naming no existing test, and a route the
 * provider calls that the inventory does not support. Deleting any one disposition must make this non-empty.
 */
export function surfaceInventoryProblems(inventory: SurfaceInventory, sources: SurfaceSources, testExists: (test: string) => boolean): readonly string[] {
  const problems: string[] = [];
  const matched = routeMatcher(inventory);
  const routes: Readonly<Record<string, SurfaceEntry | undefined>> = { ...inventory.operations, ...inventory.beyondDocument };
  const documented = new Set(sources.documentRoutes);
  for (const route of documented) if (!inventory.operations[route]) problems.push(`route ${route}: no disposition`);
  for (const route of Object.keys(inventory.operations)) if (!documented.has(route)) problems.push(`route ${route}: not in the document`);
  const types = new Set([...sources.documentEvents, ...sources.recordedEvents]);
  for (const type of types) if (!inventory.events[type]) problems.push(`event ${type}: no disposition`);
  for (const type of Object.keys(inventory.events)) if (!types.has(type)) problems.push(`event ${type}: neither documented nor recorded`);
  for (const request of new Set(sources.recordedRequests)) if (!matched(request)) problems.push(`recorded ${request}: no disposition`);
  if (sources.calledRequests) {
    const called = new Set(sources.calledRequests.map(matched));
    for (const request of new Set(sources.calledRequests)) {
      const route = matched(request);
      if (!route || routes[route]?.status !== 'supported') problems.push(`called ${request}: ${route ? routes[route]?.status : 'no disposition'}`);
    }
    for (const route of Object.keys(inventory.beyondDocument)) if (!called.has(route)) problems.push(`route ${route}: beyond the document and never called`);
  }
  for (const [name, entry] of [...Object.entries(routes), ...Object.entries(inventory.events)]) {
    if (!entry || !(entry.status in inventory.statuses)) problems.push(`${name}: status ${String(entry?.status)}`);
    else if (!entry.note) problems.push(`${name}: says not why`);
    else if (entry.status === 'supported' && !(entry.test && testExists(entry.test))) problems.push(`${name}: names no existing test`);
  }
  return problems;
}
