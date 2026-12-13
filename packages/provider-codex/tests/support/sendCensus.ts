// ------------------------------------------------------------------------------------------------
//                sendCensus.ts - Every place Codex's sources write to Codex, found by symbol: the transport's send and a child's stdin - Dependencies: typescript, closeCallGraph, ownerProvenance
// ------------------------------------------------------------------------------------------------

import { readdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { createCloseCallGraph, hasBody, NODE_TYPES } from './closeCallGraph.js';
import { createOwnerProvenance } from './ownerProvenance.js';

const CODEX = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));

const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
});

/** The classes, functions and methods around `node`, whatever local names lie between. */
function within(node: ts.Node): string {
  const names: string[] = [];
  for (let current = node.parent; current; current = current.parent) {
    if ((ts.isClassDeclaration(current) || ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) {
      names.unshift(current.name.getText());
    }
  }
  return names.join('.') || '(module)';
}

function member(source: ts.SourceFile, owner: string, name: string): ts.NamedDeclaration {
  const declaration = source.statements.find((statement): statement is ts.InterfaceDeclaration | ts.ClassDeclaration =>
    (ts.isInterfaceDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === owner);
  const found = declaration?.members.find((entry) => entry.name?.getText() === name);
  if (!found) throw new Error(`${owner}.${name} is not declared in ${source.fileName}.`);
  return found;
}

/** The semantic owner for each method that writes to Codex on an operation's behalf, independent of local names. */
const OWNER_KINDS = new Map<string, readonly string[]>([
  ['startThread', ['opening']], ['resumeThread', ['opening']], ['forkThread', ['opening']],
  ['startTurn', ['turn']], ['steerTurn', ['steer']], ['interruptTurn', ['interrupt']],
  ['updateThreadSettings', ['turn', 'close']], ['startThreadCompaction', ['compaction']],
  ['startChatGptDeviceCodeLogin', ['login']], ['startChatGptBrowserLogin', ['login']],
  ['cancelAccountLogin', ['login']], ['logoutAccount', ['logout']], ['respond', ['reply']],
]);
const ownerMethods = (sourceOf: (path: string) => ts.SourceFile) => [...OWNER_KINDS.keys()].map((method) => [method, method === 'respond'
  ? member(sourceOf('src/node/client/ingress.ts'), 'CodexAppServerIngress', method)
  : member(sourceOf('src/node/client.ts'), 'CodexAppServerClient', method)] as const);

/**
 * Inside each owner-carrying method, and every provider helper it calls, each write to Codex (the connection's `request`
 * options or `reply`'s owner): `forwarded` when its `waiters` is the method's own input's in every branch, so the owner
 * the call site's tag check reads is the one the write carries, and `replaced` otherwise (a fresh or background owner,
 * or none in some branch).
 */
export function codexForwardedOwners(sourceOverrides?: ReadonlyMap<string, string>): Readonly<Record<string, readonly string[]>> {
  const graph = createCloseCallGraph(sourceOverrides);
  const sourceOf = (path: string) => graph.program.getSourceFile(join(CODEX, path)) ?? (() => { throw new Error(`${path} is not in the program.`); })();
  const connection = sourceOf('src/node/client/connection.ts');
  const request = member(connection, 'CodexAppServerConnection', 'request');
  const reply = member(connection, 'CodexAppServerConnection', 'reply');
  const { writes } = createOwnerProvenance(graph);
  return Object.fromEntries(ownerMethods(sourceOf).map(([method, declaration]) => {
    if (!hasBody(declaration)) throw new Error(`${method} has no implementation.`);
    const flows = writes(declaration, (call) => {
      const target = graph.checker.getResolvedSignature(call)?.declaration;
      return target === request || target === reply ? call.arguments[2] ?? null : undefined;
    });
    return [method, flows.map(({ call, forwarded }) => {
      const { line } = call.getSourceFile().getLineAndCharacterOfPosition(call.getStart());
      return `${relative(CODEX, call.getSourceFile().fileName)}:${line + 1} ${forwarded ? 'forwarded' : 'replaced'}`;
    })];
  }));
}

/**
 * Every reference to the transport contract's `send` (by property, element or destructuring, a computed key resolved
 * through its type and any key that is not one literal counted, however it is typed on the way), every write to a
 * `stdin`, the method of every call of the connection's `notify`, and the keys of each frame `notify` sends, in `src`.
 * A site appears once per reference, so a second send in one method is a second entry.
 */
export function codexSendCensus(): {
  readonly sites: readonly string[];
  readonly notifications: readonly string[];
  readonly notifyFrames: readonly string[];
  readonly rpcMethods: readonly string[];
  readonly ownerSites: Readonly<Record<string, readonly string[]>>;
} {
  const config = ts.getParsedCommandLineOfConfigFile(join(CODEX, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
  const program = ts.createProgram(sourceFiles(join(CODEX, 'src')),
    { ...config?.options, noEmit: true, composite: false, declaration: false, declarationMap: false, skipLibCheck: true,
      types: ['node'], typeRoots: [NODE_TYPES] });
  const checker = program.getTypeChecker();
  const sourceOf = (path: string) => program.getSourceFile(join(CODEX, path)) ?? (() => { throw new Error(`${path} is not in the program.`); })();
  const send = member(sourceOf('src/node/transport.ts'), 'CodexAppServerTransport', 'send');
  const request = member(sourceOf('src/node/client/connection.ts'), 'CodexAppServerConnection', 'request');
  const ownerKind = OWNER_KINDS;
  const operations = ownerMethods(sourceOf);
  const notify = member(sourceOf('src/node/client/connection.ts'), 'CodexAppServerConnection', 'notify');
  const declares = (symbol: ts.Symbol | undefined, declaration: ts.NamedDeclaration) => {
    const resolved = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return resolved?.declarations?.includes(declaration as ts.Declaration) === true;
  };
  /** Whether a key on `owner` may name `send`: a literal key through its type, any other key whenever `owner` has `send`. */
  const keyMaySend = (owner: ts.Node, key: ts.Expression) => {
    const type = checker.getTypeAtLocation(owner);
    const literals = (checker.getTypeAtLocation(key).isUnion() ? (checker.getTypeAtLocation(key) as ts.UnionType).types : [checker.getTypeAtLocation(key)]);
    if (literals.every((entry) => entry.isStringLiteral())) return literals.some((entry) => declares(type.getProperty((entry as ts.StringLiteralType).value), send));
    return declares(type.getProperty('send'), send);
  };
  const sites: string[] = [];
  const notifications: string[] = [];
  const notifyFrames: string[] = [];
  const rpcMethods: string[] = [];
  const ownerSites = Object.fromEntries([...ownerKind.keys()].map((method) => [method, [] as string[]]));

  const visitCall = (call: ts.CallExpression) => {
    const name = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
    const symbol = checker.getSymbolAtLocation(name);
    const [method] = call.arguments;
    if (declares(symbol, request)) rpcMethods.push(method && ts.isStringLiteralLike(method) ? method.text : call.getText());
    const signature = checker.getResolvedSignature(call)?.declaration;
    const operation = operations.find(([, declaration]) => signature === declaration || declares(symbol, declaration))?.[0];
    if (!operation) return;
    const index = operation === 'startThread' || operation === 'resumeThread' || operation === 'forkThread' ? 3
      : operation === 'respond' ? 2 : operation === 'startTurn' || operation === 'updateThreadSettings' ? 1 : 0;
    const argument = call.arguments[index];
    const supplied = argument === undefined ? undefined : checker.getTypeAtLocation(argument);
    const waiters = index === 3 || supplied === undefined || argument === undefined ? supplied : (() => {
      const property = supplied.getProperty('waiters');
      if (!property || property.flags & ts.SymbolFlags.Optional) return undefined;
      return checker.getTypeOfSymbolAtLocation(property, argument);
    })();
    const label = (node: ts.Node) => {
      const location = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
      return `${relative(CODEX, node.getSourceFile().fileName)}:${location.line + 1}`;
    };
    const beforeSeal = argument && supplied?.getProperty('beforeSeal');
    const closeRestore = argument && beforeSeal
      && checker.typeToString(checker.getTypeOfSymbolAtLocation(beforeSeal, argument)) === 'true';
    const allowed = operation === 'updateThreadSettings' ? [closeRestore ? 'close' : 'turn'] : ownerKind.get(operation)!;
    const tags = waiters && waiters === waiters.getNonNullableType()
      ? (() => {
        const tag = waiters.getProperty('operation');
        if (!tag) return [];
        const value = checker.getTypeOfSymbolAtLocation(tag, argument ?? call);
        return (value.isUnion() ? value.types : [value]).map((variant) => variant.isStringLiteral() ? variant.value : '');
      })() : [];
    ownerSites[operation].push(`${label(call)} ${tags.length > 0 && tags.every((tag) => allowed.includes(tag)) ? 'owned' : 'unowned'}`);

  };
  const site = (node: ts.Node, kind: string) => {
    sites.push(`${relative(CODEX, node.getSourceFile().fileName)} ${within(node)} ${kind}`);
    if (kind !== 'transport.send' || !within(node).endsWith('.notify')) return;
    const call = ts.isCallExpression(node.parent) ? node.parent : undefined;
    const [frame] = call?.arguments ?? [];
    notifyFrames.push(frame !== undefined && ts.isObjectLiteralExpression(frame)
      ? frame.properties.map((property) => property.name?.getText() ?? '(spread)').join(',') : `(${frame?.getText() ?? 'none'})`);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) visitCall(node);
    if (ts.isPropertyAccessExpression(node)) {
      if (declares(checker.getSymbolAtLocation(node.name), send)) site(node, 'transport.send');
      if (node.name.text === 'write' && /\bstdin$/u.test(node.expression.getText())) site(node, 'stdin.write');
      if (declares(checker.getSymbolAtLocation(node.name), notify) && ts.isCallExpression(node.parent)) {
        const [method] = node.parent.arguments;
        notifications.push(method !== undefined && ts.isStringLiteralLike(method) ? method.text : `(${method?.getText() ?? 'none'})`);
      }
    }
    if (ts.isElementAccessExpression(node) && keyMaySend(node.expression, node.argumentExpression)) site(node, 'transport.send');
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) && declares(checker.getTypeAtLocation(node.parent).getProperty(key.text), send)) site(node, 'transport.send');
      if (ts.isComputedPropertyName(key) && keyMaySend(node.parent, key.expression)) site(node, 'transport.send');
    }
    ts.forEachChild(node, visit);
  };
  for (const source of program.getSourceFiles()) {
    if (source.fileName.startsWith(join(CODEX, 'src'))) visit(source);
  }
  return { sites: sites.sort(), notifications, notifyFrames, rpcMethods: rpcMethods.sort(), ownerSites };
}
