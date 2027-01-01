import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { createCloseCallGraph, declaredName, namePath, placeOf } from './closeCallGraph.js';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

type Graph = ReturnType<typeof createCloseCallGraph>;
export interface LifecycleMethod {
  readonly path: string;
  readonly declarations: readonly ts.Declaration[];
  readonly signal: boolean;
  readonly asynchronous: boolean;
}

function isRuntimeContract(declaration: ts.Declaration): boolean {
  const place = placeOf(declaration.getSourceFile().fileName);
  // The controlled factory exposes discover and prepare through the provider kit's shared contract.
  return place?.name === 'agent-runtime' || place?.name === 'provider-codex' || place?.name === 'provider-kit';
}

function publicEntrypoints(graph: Graph): [string, ts.SourceFile][] {
  const manifest: { exports: Record<string, { types?: string } | string> } = JSON.parse(
    readFileSync(join(packageRoot, 'package.json'), 'utf8'),
  );
  return Object.entries(manifest.exports).flatMap(([subpath, target]) => {
    if (typeof target === 'string' || target.types === undefined) return [];
    const filename = join(packageRoot, target.types.replace('./dist/', 'src/').replace(/\.d\.ts$/u, '.ts'));
    const source = graph.program.getSourceFile(filename);
    if (!source) throw new Error(`Missing source for public entrypoint ${subpath} (${filename})`);
    // The scripted-peer authoring API is a test harness, with its own tests and no production caller signal.
    return placeOf(source.fileName)?.part === 'testing' ? [] : [[subpath, source]];
  });
}

function publicName(symbol: ts.Symbol): string {
  const computed = symbol.declarations?.find((declaration) =>
    'name' in declaration && declaration.name && ts.isComputedPropertyName(declaration.name as ts.Node));
  return computed === undefined ? symbol.name : declaredName(computed) ?? symbol.name;
}

/** Find callable values in public return contracts. Inputs and runtime-neutral result data are leaves. */
export function discoverLifecycleSurface(graph: Graph): readonly LifecycleMethod[] {
  const { checker } = graph;
  const result = new Map<string, LifecycleMethod>();
  const visit = (type: ts.Type, path: string, trail: ReadonlySet<ts.Type>, inheritedSignal = false, member?: ts.Declaration) => {
    if (trail.has(type) || (type.flags & ts.TypeFlags.StringLike) || !(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection | ts.TypeFlags.Union))) return;
    const next = new Set(trail).add(type);
    if (type.isUnion()) {
      for (const part of type.types) visit(part, path, next, inheritedSignal, member);
      return;
    }
    const signatures = type.getCallSignatures();
    if (signatures.length > 0) {
      for (const signature of signatures) {
        const declaration = signature.declaration;
        if (!declaration) throw new Error(`Missing callable declaration for ${path}`);
        const returned = signature.getReturnType();
        const awaited = checker.getAwaitedType(returned) ?? returned;
        const signal = (inheritedSignal && !isRuntimeContract(declaration)) || signature.parameters.some((parameter) =>
          checker.getPropertyOfType(checker.getTypeOfSymbolAtLocation(parameter, declaration).getNonNullableType(), 'signal') !== undefined);
        const asynchronous = returned !== awaited;
        const previous = result.get(path);
        result.set(path, { path, declarations: [...new Set([...(previous?.declarations ?? []), member ?? declaration])],
          signal: signal || previous?.signal === true,
          asynchronous: asynchronous || previous?.asynchronous === true });
        visit(awaited, `${path}()`, next, signal);
      }
      return;
    }
    const typeDeclaration = type.getSymbol()?.declarations?.[0];
    const iterator = type.getProperties().some((property) => publicName(property) === '[Symbol.asyncIterator]');
    const iteratorType = iterator || ['AsyncIterator', 'AsyncIterable', 'AsyncIterableIterator', 'AsyncGenerator'].includes(type.getSymbol()?.name ?? '');
    if (!iteratorType && !(typeDeclaration && isRuntimeContract(typeDeclaration))
      && !type.getProperties().some((property) => property.declarations?.some(isRuntimeContract))) return;
    for (const property of type.getProperties()) {
      const declaration = property.declarations?.[0];
      if (!declaration || (!iteratorType && !isRuntimeContract(declaration))) continue;
      const name = publicName(property);
      visit(checker.getTypeOfSymbolAtLocation(property, declaration), `${path}.${name}`, next, inheritedSignal, declaration);
    }
  };
  for (const [subpath, source] of publicEntrypoints(graph)) {
    const symbol = checker.getSymbolAtLocation(source);
    if (!symbol) throw new Error(`Missing module symbol for ${source.fileName}`);
    for (const exported of checker.getExportsOfModule(symbol)) {
      const actual = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      if (!(actual.flags & ts.SymbolFlags.Value)) continue;
      const declaration = actual.valueDeclaration;
      if (!declaration) continue;
      visit(checker.getTypeOfSymbolAtLocation(actual, declaration), `${subpath}:${exported.name}`, new Set());
    }
  }
  return [...result.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function describeLifecycleMethod(method: LifecycleMethod): string {
  return `${method.path}\t${method.declarations.map(namePath).join(',')}\t${method.signal ? 'signal' : 'no signal'}\t${method.asynchronous ? 'async' : 'sync'}`;
}

/** Sessions returned by create, resume and branch share their method and iterator contracts. */
export function lifecycleMethodKey(path: string): string {
  const instance = path.split('.materialize().')[1];
  if (instance === undefined) return path;
  return instance.replace(/^adapter\.(?:createSession|resumption\.resumeSession|branching\.branchSession)\(\)\./u, 'session.');
}
