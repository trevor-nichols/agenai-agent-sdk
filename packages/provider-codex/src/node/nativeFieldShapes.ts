import { CODEX_NOTIFICATION_SHAPES, CODEX_RECEIPT_SHAPES, CODEX_REQUEST_SHAPES } from './nativeFieldShapes.generated.js';
import { codexRecord, type CodexJsonObject, type CodexJsonValue } from './protocol.js';

type Shape = string | Structure | null;
interface Structure {
  readonly fields?: Readonly<Record<string, Shape>>;
  readonly tag?: readonly [field: string, value: string];
  readonly branches?: readonly Shape[];
  readonly items?: Shape;
  readonly additional?: true | Shape;
}

export interface CodexNativeFieldShapes {
  readonly methods: Readonly<Record<string, Shape>>;
  readonly definitions: Readonly<Record<string, Shape>>;
}

export type CodexAdditiveField = (path: readonly string[]) => void;

function structures(shapes: readonly Shape[], definitions: CodexNativeFieldShapes['definitions']): Structure[] {
  const result: Structure[] = [];
  const visited = new Set<string>();
  const visit = (shape: Shape): void => {
    if (shape === null) return;
    if (typeof shape === 'string') {
      if (visited.has(shape) || !Object.hasOwn(definitions, shape)) return;
      visited.add(shape);
      visit(definitions[shape]!);
      return;
    }
    result.push(shape);
    shape.branches?.forEach(visit);
  };
  shapes.forEach(visit);
  return result;
}

function project(
  value: CodexJsonValue | undefined,
  shapes: readonly Shape[],
  definitions: CodexNativeFieldShapes['definitions'],
  found: CodexAdditiveField,
  path: readonly string[],
): CodexJsonValue | undefined {
  if (value == null || typeof value !== 'object') return value;
  const candidates = structures(shapes, definitions);
  if (Array.isArray(value)) {
    const items = candidates.flatMap(({ items }) => items == null ? [] : [items]);
    if (items.length === 0) return value;
    const entryPath = [...path, '*'];
    const entries = value.map((entry) => project(entry, items, definitions, found, entryPath)!);
    return entries.some((entry, index) => entry !== value[index]) ? entries : value;
  }

  const owner = codexRecord(value);
  const matched = new Set(candidates.flatMap(({ tag }) => tag && owner[tag[0]] === tag[1] ? [tag[0]] : []));
  // A new discriminator still carries fields the provider knows from an earlier observation.
  const active = candidates.filter(({ tag }) => !tag || !matched.has(tag[0]) || owner[tag[0]] === tag[1]);
  const maps = active.flatMap(({ additional }) => additional == null || additional === true ? [] : [additional]);
  const open = maps.length > 0 || active.some(({ additional }) => additional === true);
  const fields = active.flatMap((candidate) => candidate.fields === undefined ? [] : [candidate.fields]);
  if (!open && fields.length === 0) return value;
  let changed = false;
  const kept = Object.entries(owner).flatMap(([field, entry]) => {
    const children = fields.flatMap((declared) => Object.hasOwn(declared, field) ? [declared[field]!] : []);
    const fieldPath = [...path, field];
    if (children.length === 0 && !open) {
      changed = true;
      found(fieldPath);
      return [];
    }
    const child = project(entry, children.length ? children : maps, definitions, found, fieldPath)!;
    changed ||= child !== entry;
    return [[field, child] as const];
  });
  return changed ? Object.fromEntries(kept) : value;
}

/** Project schema-defined objects before mapping. Opaque native payloads and dynamic map keys stay open. */
export function codexProjectNativeParams(method: string, params: CodexJsonObject | undefined, found: CodexAdditiveField): CodexJsonObject | undefined {
  const bundle = Object.hasOwn(CODEX_REQUEST_SHAPES.methods, method) ? CODEX_REQUEST_SHAPES : CODEX_NOTIFICATION_SHAPES;
  if (!Object.hasOwn(bundle.methods, method)) return params;
  return project(params, [bundle.methods[method]!], bundle.definitions, found, [method, 'params']) as CodexJsonObject | undefined;
}

export function codexProjectNativeReceipt(method: string, result: CodexJsonValue, found: CodexAdditiveField): CodexJsonValue {
  const bundle = CODEX_RECEIPT_SHAPES;
  if (!Object.hasOwn(bundle.methods, method)) return result;
  return project(result, [bundle.methods[method]!], bundle.definitions, found, [method, 'result'])!;
}

const itemShapes = structures(['ThreadItem'], CODEX_NOTIFICATION_SHAPES.definitions);
const itemKinds = new Set(itemShapes.flatMap(({ tag }) => tag?.[0] === 'type' ? [tag[1]] : []));

export const codexDeclaresItemKind = (kind: string): boolean => itemKinds.has(kind);

export function codexDeclaredItemFields(item: CodexJsonObject, kind: string): CodexJsonObject {
  if (!codexDeclaresItemKind(kind)) return item;
  return codexRecord(project(item, ['ThreadItem'], CODEX_NOTIFICATION_SHAPES.definitions, () => undefined, []));
}
