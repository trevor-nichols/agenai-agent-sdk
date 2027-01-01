// ------------------------------------------------------------------------------------------------
//                native-shapes.ts - Derive the native ingress shape graph from the SDK
// ------------------------------------------------------------------------------------------------

import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import type { CursorIngressShapes, CursorNativeShape } from '../src/node/nativeShape.js';
import { cursorSdkDeclarations } from './native-surface.js';

export function cursorIngressShapes(): CursorIngressShapes {
  const { checker, exported } = cursorSdkDeclarations();
  const nodes: CursorNativeShape[] = [{ kind: 'opaque' }];
  const types = new Map<ts.Type, number>();
  const sdkType = (name: string) => {
    const symbol = exported.get(name);
    if (!symbol) throw new Error(`Missing Cursor SDK type ${name}.`);
    return checker.getDeclaredTypeOfSymbol(symbol);
  };

  function visit(nativeType: ts.Type): number {
    if (nativeType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return 0;
    const type = checker.getNonNullableType(nativeType);
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Union | ts.TypeFlags.Intersection))) return 0;
    const previous = types.get(type);
    if (previous !== undefined) return previous;
    const index = nodes.length;
    types.set(type, index);
    nodes.push({ kind: 'opaque' });
    nodes[index] = shape(type);
    return index;
  }

  function shape(type: ts.Type): CursorNativeShape {
    if (type.isUnion()) return { kind: 'union', variants: [...new Set(type.types.map(visit))] };
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
      return { kind: 'array', element: element ? visit(element) : 0 };
    }
    const properties = checker.getPropertiesOfType(type).filter(({ name }) => !name.startsWith('__@'));
    const fields: Record<string, number> = Object.create(null);
    const tags: Record<string, string | number | boolean> = Object.create(null);
    for (const property of properties) {
      const propertyType = checker.getTypeOfSymbol(property);
      fields[property.name] = visit(propertyType);
      if (property.flags & ts.SymbolFlags.Optional) continue;
      if (propertyType.isStringLiteral() || propertyType.isNumberLiteral()) tags[property.name] = propertyType.value;
      else if (propertyType.flags & ts.TypeFlags.BooleanLiteral) tags[property.name] = checker.typeToString(propertyType) === 'true';
    }
    const mapValue = checker.getIndexTypeOfType(type, ts.IndexKind.String);
    return { kind: 'object', fields: { ...fields }, ...(Object.keys(tags).length ? { tags: { ...tags } } : {}),
      ...(mapValue ? { mapValue: visit(mapValue) } : {}) };
  }

  const onDelta = sdkType('SendOptions').getProperty('onDelta');
  const args = onDelta && checker.getNonNullableType(checker.getTypeOfSymbol(onDelta)).getCallSignatures()[0]?.getParameters()[0];
  if (!args) throw new Error('Missing Cursor SDK SendOptions.onDelta envelope.');
  const roots = {
    delta: visit(checker.getTypeOfSymbol(args)),
    stream: visit(sdkType('SDKMessage')),
    connection: visit(sdkType('SDKConnectionState')),
    runResult: visit(sdkType('RunResult')),
  };
  const toolCall = visit(sdkType('ToolCall'));
  return { roots, nodes, toolCall };
}

// One graph that accepts every shape either graph accepts, numbered in a fixed order: the left
// graph's nodes, fields and variants first. Merging a graph with one it already covers returns it
// unchanged, so the recorded graph can grow one SDK release at a time.
export function mergeIngressShapes(left: CursorIngressShapes, right?: CursorIngressShapes): CursorIngressShapes {
  const nodes: CursorNativeShape[] = [{ kind: 'opaque' }];
  const merged = new Map<string, number>();
  const at = (graph: CursorIngressShapes | undefined, index: number | undefined) =>
    graph && index !== undefined ? graph.nodes[index] : undefined;
  const signature = (node: CursorNativeShape) =>
    node.kind === 'object' ? JSON.stringify(node.tags ?? Object.keys(node.fields).sort()) : node.kind;
  const variantsOf = (graph: CursorIngressShapes, index: number) => {
    const node = graph.nodes[index]!;
    return node.kind === 'union' ? node.variants : [index];
  };

  function visit(a: number | undefined, b: number | undefined): number {
    const x = at(left, a), y = at(right, b);
    // An opaque side accepts any value.
    if (x?.kind === 'opaque' || y?.kind === 'opaque') return 0;
    const key = `${a}|${b}`;
    const known = merged.get(key);
    if (known !== undefined) return known;
    const index = nodes.length;
    merged.set(key, index);
    nodes.push({ kind: 'opaque' });
    nodes[index] = combine(a, b);
    return index;
  }

  function combine(a: number | undefined, b: number | undefined): CursorNativeShape {
    const x = at(left, a), y = at(right, b);
    if (x && y && (x.kind === 'union' || y.kind === 'union' || x.kind !== y.kind
      || (x.kind === 'object' && y.kind === 'object' && signature(x) !== signature(y)))) {
      const rightVariants = [...variantsOf(right!, b!)];
      const variants = variantsOf(left, a!).map((variant) => {
        const match = rightVariants.findIndex((other) => signature(right!.nodes[other]!) === signature(left.nodes[variant]!));
        return visit(variant, match < 0 ? undefined : rightVariants.splice(match, 1)[0]);
      });
      return { kind: 'union', variants: [...new Set([...variants, ...rightVariants.map((variant) => visit(undefined, variant))])] };
    }
    const node = (x ?? y)!;
    const child = (from: CursorNativeShape | undefined, pick: (shape: CursorNativeShape) => number | undefined) =>
      from === undefined ? undefined : pick(from);
    if (node.kind === 'union') return { kind: 'union', variants: node.variants.map((variant) => x ? visit(variant, undefined) : visit(undefined, variant)) };
    if (node.kind === 'array') {
      return { kind: 'array', element: visit(child(x, (shape) => shape.kind === 'array' ? shape.element : undefined),
        child(y, (shape) => shape.kind === 'array' ? shape.element : undefined)) };
    }
    if (node.kind !== 'object') return node;
    const fieldsOf = (shape: CursorNativeShape | undefined) => shape?.kind === 'object' ? shape.fields : {};
    const mapOf = (shape: CursorNativeShape | undefined) => shape?.kind === 'object' ? shape.mapValue : undefined;
    const names = [...new Set([...Object.keys(fieldsOf(x)), ...Object.keys(fieldsOf(y))])];
    const fields: Record<string, number> = Object.create(null);
    for (const name of names) fields[name] = visit(fieldsOf(x)[name], fieldsOf(y)[name]);
    const mapValue = mapOf(x) !== undefined || mapOf(y) !== undefined ? visit(mapOf(x), mapOf(y)) : undefined;
    return { kind: 'object', fields: { ...fields }, ...(node.tags ? { tags: { ...node.tags } } : {}),
      ...(mapValue === undefined ? {} : { mapValue }) };
  }

  const roots = Object.fromEntries(Object.entries(left.roots).map(([name, index]) =>
    [name, visit(index, right?.roots[name as keyof CursorIngressShapes['roots']])])) as CursorIngressShapes['roots'];
  const toolCall = visit(left.toolCall, right?.toolCall);
  return { roots, nodes, toolCall };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The recorded graph keeps every earlier release's shapes beside the installed release's.
  const { cursorNativeShapes } = await import('../src/node/nativeShapeData.js');
  const { roots, nodes, toolCall } = mergeIngressShapes(cursorNativeShapes, cursorIngressShapes());
  process.stdout.write([
    '// Generated by scripts/native-shapes.ts, merging each recorded Cursor SDK release (1.4.2, 1.5.2, 1.5.3, 1.7.0).',
    "import type { CursorIngressShapes } from './nativeShape.js';",
    '',
    'export const cursorNativeShapes: CursorIngressShapes = {',
    `  roots: ${JSON.stringify(roots)},`,
    `  toolCall: ${toolCall},`,
    '  nodes: [',
    ...nodes.map((node) => `    ${JSON.stringify(node)},`),
    '  ],',
    '};',
    '',
  ].join('\n'));
}
