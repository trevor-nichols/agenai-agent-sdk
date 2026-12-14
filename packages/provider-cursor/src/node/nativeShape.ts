// ------------------------------------------------------------------------------------------------
//                nativeShape.ts - Project SDK observations by declaration position
// ------------------------------------------------------------------------------------------------

import { cursorNativeShapes } from './nativeShapeData.js';

export type CursorNativeShape =
  | { readonly kind: 'opaque' }
  | { readonly kind: 'union'; readonly variants: readonly number[] }
  | { readonly kind: 'array'; readonly element: number }
  | {
    readonly kind: 'object';
    readonly fields: Readonly<Record<string, number>>;
    readonly tags?: Readonly<Record<string, string | number | boolean>>;
    readonly mapValue?: number;
  };

export type CursorIngressShapes = {
  readonly roots: Readonly<Record<'delta' | 'stream' | 'connection' | 'runResult', number>>;
  readonly toolCall: number;
  readonly nodes: readonly CursorNativeShape[];
};

const { roots, nodes } = cursorNativeShapes;
const expanded = new Map<number, readonly CursorNativeShape[]>();

function variants(index: number): readonly CursorNativeShape[] {
  const known = expanded.get(index);
  if (known) return known;
  const shape = nodes[index]!;
  const found = shape.kind === 'union' ? shape.variants.flatMap(variants) : [shape];
  expanded.set(index, found);
  return found;
}

type ObjectShape = Extract<CursorNativeShape, { kind: 'object' }>;
function select(shapes: readonly ObjectShape[], fields: Readonly<Record<string, unknown>>) {
  const matching = shapes.filter(({ tags }) => tags
    && Object.entries(tags).every(([key, tag]) => fields[key] === tag));
  // Future discriminator values still carry the known field vocabulary of
  // this position. A recognized member contributes only its own fields.
  return matching.length ? matching : shapes;
}

const tools = () => variants(cursorNativeShapes.toolCall).filter((shape): shape is ObjectShape => shape.kind === 'object');

function optionalField(value: object, key: string): unknown {
  try { return Reflect.get(value, key); }
  catch { return undefined; }
}

// Like Array.map, include inherited entries once, in index order, within
// the original length. Sparse arrays need work proportional to real keys.
function parameterIndices(value: readonly unknown[]) {
  const length = value.length;
  const indices = new Set<number>();
  const seen = new Set<object>();
  let owner: object | null = value;
  while (owner && indices.size < length && !seen.has(owner)) {
    seen.add(owner);
    for (const key of Object.getOwnPropertyNames(owner)) {
      if (/^(0|[1-9]\d*)$/u.test(key) && Number(key) < length) indices.add(Number(key));
    }
    owner = Object.getPrototypeOf(owner);
  }
  return [...indices].sort((left, right) => left - right);
}

// The collector rejects nested accessors without invoking them. Independently
// inspect containers for shape diagnostics, never their scalar accessors.
function projectionFields(value: object, path: string, inModel: boolean, observed?: ReadonlyMap<string, unknown>) {
  if (inModel) return Object.fromEntries(Object.keys(value).map(key => [key,
    key === 'params' && (path === 'stream.model' || path === 'runResult.model')
      ? optionalField(value, key) : Object.getOwnPropertyDescriptor(value, key)?.value]));
  if (path !== 'stream' && path !== 'runResult') return Object.fromEntries(Object.entries(value));
  const read = (key: string): unknown => observed?.has(key) ? observed.get(key) : optionalField(value, key);
  const type = path === 'stream' ? read('type') : undefined;
  const metadata = path === 'runResult' ? ['id', 'requestId', 'model']
    : type === 'system' ? ['subtype', 'agent_id', 'run_id', 'model'] : [];
  return Object.fromEntries(Object.keys(value).map((key) => {
    if (path === 'stream' && key === 'type') return [key, type];
    if (!metadata.includes(key)) return [key, path === 'runResult' ? optionalField(value, key) : Reflect.get(value, key)];
    const data = read(key);
    return [key, key === 'model' || typeof data === 'string' ? data : undefined];
  }));
}

export function projectCursorNativeShape<T>(
  root: keyof CursorIngressShapes['roots'], value: T, report: (path: string) => void,
  observed?: ReadonlyMap<string, unknown>,
): T {
  const ancestors = new Set<object>();
  function visit(indices: readonly number[], value: unknown, path: string, inModel = false): unknown {
    if (inModel && typeof value === 'bigint') return undefined;
    if (value === null || typeof value !== 'object') return value;
    if (ancestors.has(value)) return undefined;
    const shapes = indices.length === 1 ? variants(indices[0]!) : indices.flatMap(variants);
    if (shapes.some(({ kind }) => kind === 'opaque')) return inModel ? undefined : value;
    if (Array.isArray(value)) {
      const elements = shapes.flatMap((shape) => shape.kind === 'array' ? [shape.element] : []);
      if (!elements.length || elements.includes(0)) return inModel ? undefined : value;
      ancestors.add(value);
      if (inModel) {
        const projected = parameterIndices(value).map(index =>
          visit(elements, optionalField(value, String(index)), `${path}[]`, true));
        ancestors.delete(value);
        return projected;
      }
      const projected = value.map((entry) => visit(elements, entry, `${path}[]`));
      ancestors.delete(value);
      return projected.every((entry, index) => Object.is(entry, value[index])) ? value : projected;
    }
    const fields = projectionFields(value, path, inModel, observed);
    let changed = inModel || path === 'runResult' || path === 'stream';
    const selected = select(shapes.filter((shape): shape is ObjectShape => shape.kind === 'object'), fields);
    const streamedTool = (path === 'stream' && fields.type === 'tool_call')
      || (path === 'stream.message.content[]' && fields.type === 'tool_use' && fields.name === 'task');
    const tool = streamedTool ? select(tools(), { type: fields.name }) : undefined;
    const result: [string, unknown][] = [];
    ancestors.add(value);
    for (const [key, entry] of Object.entries(fields)) {
      const name = /^[$\w]+$/u.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
      const own: number[] = [];
      const mapped: number[] = [];
      for (const shape of selected) {
        const field = Object.hasOwn(shape.fields, key) ? shape.fields[key] : undefined;
        if (field !== undefined) own.push(field);
        else if (shape.mapValue !== undefined) mapped.push(shape.mapValue);
      }
      if (!own.length && !mapped.length) {
        report(path + name);
        changed = true;
        continue;
      }
      // SDKMessage declares tool values opaque. The installed converter
      // mirrors the same ToolCall argument and result objects by name.
      const toolField = key === 'input' ? 'args' : key;
      const declared = tool && ['args', 'result'].includes(toolField)
        ? tool.flatMap(({ fields }) => fields[toolField] ?? [])
        : own.length ? own : mapped;
      let projected: unknown;
      if (key === 'model' && (path === 'runResult' || path === 'stream')) {
        try { projected = visit(declared, entry, path + name, true); }
        catch { projected = undefined; }
      } else projected = visit(declared, entry, own.length ? path + name : `${path}.*`, inModel);
      changed ||= !Object.is(entry, projected);
      result.push([key, projected]);
    }
    ancestors.delete(value);
    if (!changed) return value;
    const projected = Object.fromEntries(result);
    // Keep non-enumerable lifecycle properties lazy and bound to the SDK
    // receiver. A queued run may need only usage and status.
    if (path === 'runResult') {
      for (const key of ['status', 'result', 'error', 'usage']) {
        if (!Object.hasOwn(fields, key) && key in value) {
          Object.defineProperty(projected, key, { configurable: true, get() {
            const data = optionalField(value, key);
            Object.defineProperty(projected, key, { value: data });
            return data;
          } });
        }
      }
    }
    return projected;
  }

  // The projection removes only data outside the native declaration.
  return visit([roots[root]], value, root) as T;
}
