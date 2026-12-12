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

export function projectCursorNativeShape<T>(
  root: keyof CursorIngressShapes['roots'], value: T, report: (path: string) => void,
): T {
  const ancestors = new Set<object>();
  function visit(indices: readonly number[], value: unknown, path: string): unknown {
    if (value === null || typeof value !== 'object') return value;
    if (ancestors.has(value)) return undefined;
    const shapes = indices.length === 1 ? variants(indices[0]!) : indices.flatMap(variants);
    if (shapes.some(({ kind }) => kind === 'opaque')) return value;
    if (Array.isArray(value)) {
      const elements = shapes.flatMap((shape) => shape.kind === 'array' ? [shape.element] : []);
      if (!elements.length || elements.includes(0)) return value;
      ancestors.add(value);
      const projected = value.map((entry) => visit(elements, entry, `${path}[]`));
      ancestors.delete(value);
      return projected.every((entry, index) => Object.is(entry, value[index])) ? value : projected;
    }
    const fields = Object.fromEntries(Object.entries(value));
    const selected = select(shapes.filter((shape): shape is ObjectShape => shape.kind === 'object'), fields);
    const streamedTool = (path === 'stream' && fields.type === 'tool_call')
      || (path === 'stream.message.content[]' && fields.type === 'tool_use' && fields.name === 'task');
    const tool = streamedTool ? select(tools(), { type: fields.name }) : undefined;
    const result: [string, unknown][] = [];
    let changed = false;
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
      const projected = visit(declared, entry, own.length ? path + name : `${path}.*`);
      changed ||= !Object.is(entry, projected);
      result.push([key, projected]);
    }
    ancestors.delete(value);
    return changed ? Object.fromEntries(result) : value;
  }

  // The projection removes only data outside the native declaration.
  return visit([roots[root]], value, root) as T;
}
