import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { collectPublicBodies, createSignalProvenance } from './signalProvenance.js';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const nodeTypes = dirname(dirname(fileURLToPath(import.meta.resolve('@types/node/package.json'))));
const runtime = realpathSync(join(root, 'node_modules/@agen-ai/agent-runtime'));
const kit = realpathSync(join(root, 'node_modules/@agen-ai/provider-kit'));
const src = join(root, 'src') + '/';
const manifest: { exports: Record<string, { types?: string } | string> } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const branches = (type: ts.Type) => type.isUnion() ? type.types : [type];
const name = (symbol: ts.Symbol) => symbol.name.startsWith('__@asyncIterator') ? '[Symbol.asyncIterator]'
  : symbol.name.startsWith('__@asyncDispose') ? '[Symbol.asyncDispose]' : symbol.name;
const local = (node: ts.Node) => node.getSourceFile().fileName.startsWith(src);
const contract = (node: ts.Node) => local(node) || node.getSourceFile().fileName.startsWith(runtime + '/');
const words = (text: string) => text.replace(/\s+/gu, ' ').trim();
type Body = ts.SignatureDeclaration & { readonly body: ts.ConciseBody };
type Wait = ts.AwaitExpression | ts.ForOfStatement | ts.CallExpression;
type WaitSite = {
  owner: string;
  expression: string;
  callerWait: boolean;
  kind: 'await' | 'delegated wait';
  file: string;
  start: number;
  end: number;
};
const body = (node: ts.Node | undefined): node is Body =>
  node !== undefined && ts.isFunctionLike(node) && 'body' in node && node.body !== undefined;

function site(node: ts.Node) {
  const path: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if ((body(parent) || ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) && parent.name) {
      path.unshift(parent.name.getText());
    }
  }
  return `${relative(root, node.getSourceFile().fileName)} ${path.join('.')}`;
}

type PublicMethod = {
  path: string;
  declarations: Set<ts.Declaration>;
  hasSignal: boolean;
};

export function publicLifecycleCensus(patch: ReadonlyMap<string, string> = new Map()) {
  const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(String(diagnostic.messageText)); },
  });
  if (!config) throw new Error('Missing Cursor TypeScript configuration.');
  const options = { ...config.options, types: ['node'], typeRoots: [nodeTypes],
    noEmit: true, composite: false, skipLibCheck: true };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  host.readFile = filename => patch.get(relative(root, filename)) ?? read(filename);
  const program = ts.createProgram(config.fileNames, options, host);
  const checker = program.getTypeChecker();
  const methods = new Map<string, PublicMethod>();
  const callbackDeclarations = new Set<ts.Declaration>();
  const callbackSignatures = new Set<ts.SignatureDeclaration>();
  const seenInput = new Set<ts.Type>();
  const structural = (type: ts.Type) => (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0
    && !(type.isIntersection() && type.types.some(part => (part.flags & ts.TypeFlags.StringLike) !== 0));

  function input(type: ts.Type) {
    for (const part of branches(type)) {
      if (seenInput.has(part) || !structural(part) || checker.isArrayType(part)) continue;
      seenInput.add(part);
      for (const member of part.getProperties()) {
        const declarations = member.declarations?.filter(contract) ?? [];
        if (!declarations.length || ['sdk', 'agentStore'].includes(member.name)) continue;
        const memberType = checker.getTypeOfSymbol(member).getNonNullableType();
        const signatures = memberType.getCallSignatures();
        if (!signatures.length) input(memberType);
        for (const signature of signatures) {
          const declaration = signature.getDeclaration();
          if (declaration) callbackSignatures.add(declaration);
          for (const source of declarations) callbackDeclarations.add(source);
        }
      }
    }
  }

  function result(type: ts.Type, path: string, trail: ReadonlySet<ts.Type>, member?: ts.Declaration) {
    for (const part of branches(type)) {
      if (!structural(part) || trail.has(part) || checker.isArrayType(part) || checker.isTupleType(part)) continue;
      const next = new Set(trail).add(part);
      const awaited = checker.getAwaitedType(part);
      if (awaited && awaited !== part) { result(awaited, path, next, member); continue; }
      const signatures = part.getCallSignatures();
      for (const signature of signatures) {
        const row = methods.get(path) ?? { path, declarations: new Set(), hasSignal: false };
        const declaration = member ?? signature.getDeclaration();
        if (declaration) row.declarations.add(declaration);
        for (const parameter of signature.parameters) {
          const parameterType = checker.getTypeOfSymbol(parameter).getNonNullableType();
          row.hasSignal ||= !!parameterType.getProperty('signal');
          input(parameterType);
        }
        methods.set(path, row);
        result(signature.getReturnType(), path + '()', next);
      }
      if (signatures.length) continue;
      const iterator = /^Async(?:Iterator|Iterable|Generator)/u.test(part.getSymbol()?.name ?? '');
      for (const property of part.getProperties()) {
        const declaration = property.declarations?.[0];
        const sdkFixturePort = path.startsWith('./testing:createScriptedCursorSdk()')
          && declaration?.getSourceFile().fileName.includes('/@cursor/sdk/');
        if (!declaration || (!iterator && !contract(declaration) && !sdkFixturePort)) continue;
        result(checker.getTypeOfSymbol(property), `${path}.${name(property)}`, next, declaration);
      }
    }
  }

  for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (typeof target === 'string' || !target.types) continue;
    const source = program.getSourceFile(join(root, target.types.replace('./dist/', 'src/').replace(/\.d\.ts$/u, '.ts')));
    const symbol = source && checker.getSymbolAtLocation(source);
    if (!symbol) throw new Error(`Missing source for ${subpath}.`);
    for (const exported of checker.getExportsOfModule(symbol)) {
      const actual = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      if (!(actual.flags & ts.SymbolFlags.Value) || !actual.valueDeclaration) continue;
      result(checker.getTypeOfSymbol(actual), `${subpath}:${exported.name}`, new Set(), actual.valueDeclaration);
    }
  }

  function declarations(expression: ts.Expression): readonly ts.Declaration[] {
    const target = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
    const parent = target.parent;
    const symbol = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(target);
    return (symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)?.declarations ?? [];
  }
  function bodies(node: ts.Node | undefined, seen = new Set<ts.Node>()): Body[] {
    if (!node || seen.has(node)) return [];
    seen.add(node);
    if (body(node)) return local(node) ? [node] : [];
    if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isParameter(node)) return bodies(node.initializer, seen);
    if (ts.isShorthandPropertyAssignment(node)) return bodies(node.name, seen);
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) return bodies(node.expression, seen);
    if (ts.isConditionalExpression(node)) return [...bodies(node.whenTrue, seen), ...bodies(node.whenFalse, seen)];
    if (ts.isExpression(node)) return declarations(node).flatMap(declaration => bodies(declaration, seen));
    return [];
  }
  const implementations = new Map<ts.Declaration, Set<Body>>();
  const all: ts.Node[] = [];
  for (const source of program.getSourceFiles().filter(local)) {
    const visit = (node: ts.Node): void => {
      all.push(node);
      if ((ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
        && ts.isObjectLiteralExpression(node.parent)) {
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol) {
          const types = [checker.getContextualType(node.parent), checker.getTypeAtLocation(node.parent)].filter(type => type !== undefined);
          for (const type of types.flatMap(branches)) {
            for (const declaration of type.getProperty(symbol.name)?.declarations ?? []) {
              const found = implementations.get(declaration) ?? new Set();
              for (const implementation of bodies(node)) found.add(implementation);
              implementations.set(declaration, found);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const publicBodies = collectPublicBodies([...methods.values()].flatMap(({ declarations }) => [...declarations])
    .flatMap(declaration => [...bodies(declaration), ...implementations.get(declaration) ?? []]), bodies);
  const provenance = createSignalProvenance({ checker, nodes: all, publicBodies, bodies, declarations, implementations,
    isScope(call) {
      const declaration = checker.getResolvedSignature(call)?.getDeclaration();
      return !!declaration && declaration.getSourceFile().fileName.startsWith(kit + '/')
        && 'name' in declaration && declaration.name?.getText() === 'createAbortScope';
    } });

  const callKind = (call: ts.CallExpression) => {
    const declaration = checker.getResolvedSignature(call)?.getDeclaration();
    if (!declaration) return undefined;
    const file = declaration.getSourceFile().fileName;
    const id = 'name' in declaration ? declaration.name?.getText() : undefined;
    if (file.startsWith(kit + '/') && file.endsWith('/awaitSignal.d.ts') && id === 'awaitSignal') return 'wait';
    if (file === join(src, 'node/joinedWrite.ts') && ['observe', 'wait'].includes(id ?? '')) return 'wait';
    if (file === join(src, 'node/cleanup.ts') && id === 'withinCursorDeadline') return 'wait';
    if (file === join(src, 'node/rejections.ts') && ['observeCursorApplication', 'awaitCursorApplication'].includes(id ?? '')) return 'callback';
    if (file === join(src, 'node/native.ts') && id === 'acknowledge') return 'acknowledge';
    return undefined;
  };

  function objectValue(expression: ts.Expression | undefined, key: string) {
    if (!expression || !ts.isObjectLiteralExpression(expression)) return undefined;
    const member = expression.properties.find(property => property.name?.getText() === key);
    if (member && ts.isPropertyAssignment(member)) return member.initializer;
    if (member && ts.isShorthandPropertyAssignment(member)) return member.name;
    return undefined;
  }

  function retainsSignal(call: ts.CallExpression) {
    const declaration = checker.getResolvedSignature(call)?.getDeclaration();
    const name = declaration && 'name' in declaration ? declaration.name?.getText() : undefined;
    if (name === 'withinCursorDeadline') return true;
    let signal = name === 'observe' ? call.arguments[1] : objectValue(call.arguments[name === 'wait' ? 1 : 0], 'signal');
    while (signal && (ts.isParenthesizedExpression(signal) || ts.isAsExpression(signal) || ts.isTypeAssertionExpression(signal)
      || ts.isNonNullExpression(signal) || ts.isSatisfiesExpression(signal))) signal = signal.expression;
    if (signal === undefined || checker.getNonNullableType(checker.getTypeAtLocation(signal)).getSymbol()?.name !== 'AbortSignal') return false;
    // Inside the joined-write primitive the signal is its own caller's, judged at each call of it.
    return call.getSourceFile().fileName === join(src, 'node/joinedWrite.ts') || provenance.signal(signal);
  }

  function optionalSignalWait(call: ts.Expression, signal: ts.Expression, operation: ts.Expression) {
    if (!ts.isCallExpression(call) || callKind(call) !== 'wait' || !retainsSignal(call)) return false;
    return objectValue(call.arguments[0], 'signal')?.getText() === signal.getText()
      && objectValue(call.arguments[0], 'operation')?.getText() === operation.getText();
  }

  function callerWait(expression: ts.Expression, seen = new Set<ts.Node>()): boolean {
    if (seen.has(expression)) return false;
    seen.add(expression);
    if (ts.isParenthesizedExpression(expression)) return callerWait(expression.expression, seen);
    if (ts.isConditionalExpression(expression)) {
      const { condition, whenTrue, whenFalse } = expression;
      return (callerWait(whenTrue, seen) && callerWait(whenFalse, seen))
        || (ts.isIdentifier(condition) && optionalSignalWait(whenTrue, condition, whenFalse));
    }
    if (ts.isCallExpression(expression)) {
      if (callKind(expression) === 'wait') return retainsSignal(expression);
      if (ts.isPropertyAccessExpression(expression.expression) && ['then', 'catch', 'finally'].includes(expression.expression.name.text)) {
        return callerWait(expression.expression.expression, seen);
      }
    }
    if (ts.isIdentifier(expression)) return declarations(expression).some(declaration =>
      ts.isVariableDeclaration(declaration) && !!declaration.initializer && callerWait(declaration.initializer, seen));
    return false;
  }

  const waits = new Map<Wait, WaitSite>();
  function recordWait(node: Wait, observed: ts.Expression, kind: WaitSite['kind'], callerWait: boolean) {
    waits.set(node, {
      owner: site(node), expression: words(node.expression.getText()), callerWait, kind,
      file: relative(root, node.getSourceFile().fileName), start: observed.getStart(), end: observed.getEnd(),
    });
  }
  const callbacks = new Map<ts.CallExpression, { owner: string; expression: string; guarded: boolean }>();
  function applicationCallback(expression: ts.Expression, seen = new Set<ts.Node>()): boolean {
    if (seen.has(expression)) return false;
    seen.add(expression);
    const signatures = checker.getTypeAtLocation(expression).getNonNullableType().getCallSignatures();
    if (signatures.some(signature => {
      const declaration = signature.getDeclaration();
      return declaration !== undefined && callbackSignatures.has(declaration);
    })) return true;
    return declarations(expression).some(declaration => {
      if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
        const key = declaration.propertyName ?? declaration.name;
        if (ts.isIdentifier(key)) return checker.getTypeAtLocation(declaration.parent).getProperty(key.text)
          ?.declarations?.some(candidate => callbackDeclarations.has(candidate));
      }
      if (callbackDeclarations.has(declaration)) return true;
      return (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) && declaration.initializer !== undefined
        && applicationCallback(declaration.initializer, seen);
    });
  }

  function callTarget(node: ts.CallExpression) {
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee)) return callee;
    if (callee.name.text === 'apply' && checker.getSymbolAtLocation(callee.expression)?.name === 'Reflect') {
      return node.arguments[0] ?? callee;
    }
    return ['call', 'apply'].includes(callee.name.text) ? callee.expression : callee;
  }

  const visited = new Set<Body>();
  const reach = (fn: Body) => {
    if (visited.has(fn)) return;
    visited.add(fn);
    function visit(node: ts.Node, guarded = false): void {
      if (node !== fn && body(node)) {
        // Inline callbacks can be executed by a port, a promise or a returned method.
        if (!guarded) { reach(node); return; }
      }
      if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) {
        recordWait(node, node.expression, 'await', callerWait(node.expression));
      }
      if (ts.isCallExpression(node)) {
        const signature = checker.getResolvedSignature(node)?.getDeclaration();
        const sources = declarations(node.expression);
        // A method may pass the primitive's promise straight back to its caller.
        const kind = callKind(node);
        if (kind === 'wait') {
          recordWait(node, node, 'delegated wait', retainsSignal(node));
        }
        if (applicationCallback(callTarget(node))) callbacks.set(node, { owner: site(node), expression: words(node.expression.getText()), guarded });

        const targets = [...bodies(node.expression), ...bodies(signature),
          ...sources.flatMap(source => [...implementations.get(source) ?? []])];
        for (const target of targets) reach(target);
        if (kind === 'callback' || kind === 'acknowledge') {
          visit(node.expression, guarded);
          for (const [index, arg] of node.arguments.entries()) visit(arg, guarded || index === (kind === 'acknowledge' ? 1 : 0));
          return;
        }
      }
      ts.forEachChild(node, child => visit(child, guarded));
    }
    visit(fn);
  };
  for (const method of methods.values()) for (const declaration of method.declarations) {
    for (const implementation of [...bodies(declaration), ...implementations.get(declaration) ?? []]) reach(implementation);
  }
  const inventoriedMethods = [...methods.values()].map(({ path, hasSignal }) => ({ path, hasSignal }));
  const unreached = all.flatMap(node => (ts.isAwaitExpression(node) || ts.isForOfStatement(node) && node.awaitModifier) && !waits.has(node)
    ? [{ owner: site(node), expression: words(node.expression.getText()) }] : []);
  return { methods: inventoriedMethods, waits: [...waits.values()], callbacks: [...callbacks.values()], unreached };
}
