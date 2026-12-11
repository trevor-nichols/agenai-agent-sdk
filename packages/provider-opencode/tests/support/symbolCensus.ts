// ------------------------------------------------------------------------------------------------
//                symbolCensus.ts - Every call in the provider's source, resolved by TypeScript's checker to what it calls (item 7, review 34 A)
// ------------------------------------------------------------------------------------------------

import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { openCodeTestTypes } from './compilerOptions.js';
import { isBackgroundOwner } from './invocationCensus.js';
import { openCodePublicWaitCensus } from './publicWaitCensus.js';
import { createValueOrigins } from './valueOrigins.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** What a call resolves to, by the declaration of the signature it calls: aliases and re-exports followed. */
export type CensusKind = 'timer' | 'abort' | 'fetch' | 'request' | 'owner' | 'caller-wait' | 'application-callback' | 'unguarded-callback' | 'unguarded-await'
  | 'unowned-signal' | 'wrong-owner' | 'write-wait' | 'participant' | 'harness-module' | 'unresolved';
export type CensusSite = Readonly<{
  kind: CensusKind;
  file: string;
  line: number;
  /** For `request`: its method and operation as the call's object literal writes them, or `forward` with none. */
  method?: string;
  operation?: string;
  /** For `request`: the caller and settlement properties the literal carries. */
  carries?: readonly string[];
  /** The owner expression can evaluate to null or undefined. */
  nullableOwner?: boolean;
  /** For `abort`: the controller's declared name, and whether the call sits inside an owner's `announce` listener. */
  controller?: string;
  announced?: boolean;
  /** For `timer`: the platform function (`setTimeout`, `AbortSignal.timeout`, `timers/promises` `setTimeout`). */
  timer?: string;
  /** For `request`: its promise is dropped (`void`, a bare statement), so no caller holds the primitive's own result. */
  discarded?: boolean;
  /** For a write: the background owner can reach its `owner`, through helpers' parameters, spreads and either branch. */
  background?: boolean;
  /** For a write: a path to its `owner` the census cannot follow. */
  ownerUnresolved?: boolean;
  /**
   * For a write's `owner`, and for `participant` (a joined write's `include`): each origin that is not an operation's own
   * callers, as `background`, `untraced` or `absent` at the function where it arises.
   */
  departures?: readonly string[];
}>;

const library = (file: string) => file.includes(`${sep}node_modules${sep}`) || /[\\/]typescript[\\/]lib[\\/]/u.test(file);

/** The names of what declares `node`: its interface, class, variable or module. */
function owners(node: ts.Node): readonly string[] {
  const found: string[] = [];
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if ((ts.isInterfaceDeclaration(at) || ts.isClassDeclaration(at) || ts.isModuleDeclaration(at) || ts.isVariableDeclaration(at)
      || ts.isTypeAliasDeclaration(at)) && at.name) found.push(at.name.getText());
  }
  return found;
}

/** A signature's name: its own, or the property's whose function type it is (`request: (input) => …`). */
const nameOf = (declaration: ts.Declaration): string | undefined => {
  const name = (declaration as { name?: ts.Node }).name ?? (ts.isFunctionTypeNode(declaration) ? (declaration.parent as { name?: ts.Node }).name : undefined);
  return name ? name.getText() : undefined;
};

/** Whether a call's promise is dropped where it is made: under `void`, or a statement of its own, through any `.catch`/`.then`. */
function discarded(call: ts.Node): boolean {
  let at: ts.Node = call;
  while (ts.isPropertyAccessExpression(at.parent) && ts.isCallExpression(at.parent.parent)) at = at.parent.parent;
  while (ts.isParenthesizedExpression(at.parent)) at = at.parent;
  return ts.isVoidExpression(at.parent) || ts.isExpressionStatement(at.parent);
}

/** The object literal a request call passes, its method, operation and caller properties. */
function literal(checker: ts.TypeChecker, call: ts.CallExpression): Pick<CensusSite, 'method' | 'operation' | 'carries' | 'nullableOwner'> {
  const argument = call.arguments[0];
  if (!argument || !ts.isObjectLiteralExpression(argument)) return { method: 'forward' };
  let [method, operation] = [undefined as string | undefined, undefined as string | undefined];
  const carries = new Set<string>();
  const owner = checker.getTypeAtLocation(argument).getProperty('owner');
  const ownerType = owner && checker.getTypeOfSymbolAtLocation(owner, argument);
  const nullableOwner = !owner || (owner.flags & ts.SymbolFlags.Optional) !== 0
    || ownerType === undefined || (ownerType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0
    || ownerType !== checker.getNonNullableType(ownerType);
  const visit = (node: ts.ObjectLiteralExpression) => {
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        // `...(signal ? { signal } : {})`: the properties either branch may carry.
        const spread = property.expression;
        const branches = ts.isParenthesizedExpression(spread) && ts.isConditionalExpression(spread.expression)
          ? [spread.expression.whenTrue, spread.expression.whenFalse] : [spread];
        for (const branch of branches) if (ts.isObjectLiteralExpression(branch)) visit(branch);
        continue;
      }
      const name = property.name?.getText();
      if (!name) continue;
      carries.add(name);
      if (name === 'method' && ts.isPropertyAssignment(property) && ts.isStringLiteral(property.initializer)) method = property.initializer.text;
      if (name === 'operation' && ts.isPropertyAssignment(property)) {
        operation = ts.isStringLiteral(property.initializer) ? property.initializer.text : property.initializer.getText();
      }
    }
  };
  visit(argument);
  return { method: method ?? 'forward', ...(nullableOwner ? { nullableOwner } : {}), ...(operation ? { operation } : {}), carries: [...carries].filter((name) => ['signal', 'caller', 'observe', 'owner', 'exchanged', 'decided'].includes(name)) };
}

/** Whether `node` sits inside the function an object literal's `announce` property holds (a cleanup owner's listener). */
function announcing(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if ((ts.isPropertyAssignment(at) || ts.isMethodDeclaration(at)) && at.name.getText() === 'announce') return true;
  }
  return false;
}

/** The variable or property a receiver expression names, its aliases followed to the declaration they copy. */
function controllerOf(checker: ts.TypeChecker, receiver: ts.Expression): string {
  let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver);
  for (let depth = 0; symbol && depth < 8; depth += 1) {
    const declaration = symbol.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isIdentifier(declaration.initializer)) {
      symbol = checker.getSymbolAtLocation(declaration.initializer);
      continue;
    }
    return symbol.getName();
  }
  return receiver.getText();
}

/** A node's file and the named functions, members and variables enclosing it. */
function place(node: ts.Node): string {
  const names: string[] = [];
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at) || ts.isMethodDeclaration(at) || ts.isPropertyAssignment(at)
      || ts.isVariableDeclaration(at)) && at.name && ts.isIdentifier(at.name)) names.unshift(at.name.text);
  }
  return `${relative(root, node.getSourceFile().fileName)} ${names.join('.')}`;
}

let cached: readonly CensusSite[] | undefined;

/** Every census-relevant call under `src`: platform timers, aborts and `fetch`, the client's `request`, and calls no symbol resolves. */
export function openCodeSymbolCensus(fixture?: string, replacements?: ReadonlyMap<string, (source: string) => string>): readonly CensusSite[] {
  if (!fixture && !replacements && cached) return cached;
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const options = { ...parsed.options, ...openCodeTestTypes, noEmit: true };
  const host = replacements && ts.createCompilerHost(options);
  if (host && replacements) {
    const readFile = host.readFile.bind(host);
    host.readFile = (path) => {
      const source = readFile(path);
      const replace = replacements.get(relative(root, path));
      return source === undefined || replace === undefined ? source : replace(source);
    };
  }
  const program = ts.createProgram(fixture ? [fixture] : parsed.fileNames, options, host);
  const checker = program.getTypeChecker();
  const sites: CensusSite[] = [];
  const sources = program.getSourceFiles().filter((source) => !library(source.fileName)
    && (fixture ? source.fileName === fixture : source.fileName.startsWith(join(root, 'src'))));
  const writeOwners = createValueOrigins({ checker, sourceFiles: sources, stop: (expression) => isBackgroundOwner(checker, expression) });
  /** Every owner a write's request (or a participant) can carry, whichever helper supplied it and whichever branch chose it. */
  const ownership = (value: ts.Expression, path: readonly string[]) => {
    const found = writeOwners.origins(value, new Map(), path);
    const departures = found.flatMap((origin) => origin.kind === 'value' ? isBackgroundOwner(checker, origin.node) ? [`background at ${place(origin.node)}`] : []
      : origin.kind === 'unresolved' ? [`untraced at ${place(origin.node)}`] : origin.kind === 'absent' ? [`absent at ${place(origin.node)}`] : []);
    return { background: departures.some((departure) => departure.startsWith('background')),
      unresolved: found.some((origin) => origin.kind === 'unresolved'), departures: [...new Set(departures)].sort() };
  };
  for (const source of program.getSourceFiles()) {
    if (library(source.fileName) || (fixture ? source.fileName !== fixture : !source.fileName.startsWith(join(root, 'src')))) continue;
    const file = relative(root, source.fileName);
    const visit = (node: ts.Node) => {
      // OpenCode's own client modules, whose calls would send without the transport's primitive.
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
        && /^(?:@opencode(?:-ai)?\/|opencode(?:-ai)?$)/u.test(node.moduleSpecifier.text)) {
        sites.push({ kind: 'harness-module', file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      }
      if (ts.isCallExpression(node)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const at = { file, line };
        const callee = node.expression;
        const signature = checker.getResolvedSignature(node);
        const declaration = signature?.getDeclaration();
        const name = declaration ? nameOf(declaration) : undefined;
        const from = declaration?.getSourceFile().fileName ?? '';
        const held = declaration ? owners(declaration) : [];
        const calleeType = checker.getTypeAtLocation(callee);
        if (signature) {
          // A supplied argument must preserve the parameter's callable write owner. In particular an OAuth
          // start takes the reader's joined-call owner, never the background owner.
          for (const [index, parameter] of signature.getParameters().entries()) {
            const argument = node.arguments[index];
            if (!parameter.getName().toLowerCase().endsWith('owner') || !argument) continue;
            const expected = checker.getTypeOfSymbolAtLocation(parameter, node);
            const given = checker.getTypeAtLocation(argument);
            if (checker.getNonNullableType(expected).getProperty('waitState')
              && (!checker.isTypeAssignableTo(given, expected) || (given.flags & ts.TypeFlags.Any) !== 0)) {
              sites.push({ kind: 'wrong-owner', ...at, operation: name ?? '' });
            }
          }
        }
        if (!declaration && (calleeType.flags & ts.TypeFlags.Any || ts.isElementAccessExpression(callee))) sites.push({ kind: 'unresolved', ...at });
        else if (declaration && !library(from) && checker.getTypeAtLocation(node).getSymbol()?.getName() === 'Timeout'
          && node.arguments[0] && checker.getTypeAtLocation(node.arguments[0]).getCallSignatures().length > 0) {
          sites.push({ kind: 'timer', ...at, timer: 'structural timer handle' });
        } else if (declaration && library(from)) {
          if (name === 'abort' && held.includes('AbortController')) {
            const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
            sites.push({ kind: 'abort', ...at, controller: controllerOf(checker, receiver), announced: announcing(node) });
          } else if (name === 'timeout' && held.includes('AbortSignal')) sites.push({ kind: 'timer', ...at, timer: 'AbortSignal.timeout' });
          else if (name === 'setTimeout' || name === 'setInterval' || name === 'setImmediate') {
            sites.push({ kind: 'timer', ...at, timer: /timers[\\/]promises/u.test(from) ? `timers/promises ${name}` : name });
          } else if (name === 'fetch' && !held.some((owner) => owner !== 'global' && owner !== 'globalThis')) sites.push({ kind: 'fetch', ...at });
        } else if (name === 'openCodeCallerWait' || name === 'openCodeCallerStream' || name === 'observeOpenCodeApplication') {
          sites.push({ kind: name === 'observeOpenCodeApplication' ? 'application-callback' : 'caller-wait', ...at, operation: name });
        } else if (declaration && name === 'request' && held.includes('OpenCodeHttpClient')) {
          const request = literal(checker, node);
          const argument = node.arguments[0];
          const owner = argument && WRITES.has(request.method ?? '') ? ownership(argument, ['owner']) : undefined;
          sites.push({ kind: 'request', ...at, ...request, discarded: discarded(node),
            ...(owner?.background ? { background: true } : {}), ...(owner?.unresolved ? { ownerUnresolved: true } : {}),
            ...(owner ? { departures: owner.departures } : {}) });
        }
        else if (declaration && name === 'createOpenCodeCleanupOwner') sites.push({ kind: 'owner', ...at });
        else if (declaration && ts.isMethodDeclaration(declaration) && name === 'include' && held.includes('OpenCodeWriteCallers') && node.arguments[0]) {
          sites.push({ kind: 'participant', ...at, operation: place(node), departures: ownership(node.arguments[0], []).departures });
        }
        else if (declaration && ts.isMethodDeclaration(declaration) && (name === 'wait' || name === 'join') && held.includes('OpenCodeWriteCallers')) {
          sites.push({ kind: 'write-wait', ...at, operation: name });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (!fixture) {
    const graph = openCodePublicWaitCensus(program, checker, root);
    if (graph.entries === 0) throw new Error('The OpenCode public declarations resolved no provider methods.');
    for (const { kind, node, entry } of graph.sites) {
      const source = node.getSourceFile();
      sites.push({ kind, file: relative(root, source.fileName), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, operation: entry });
    }
    if (!replacements) cached = sites;
  }
  return sites;
}

/** The write requests among them: a write method the call's literal names. */
export const openCodeWriteCalls = (sites: readonly CensusSite[]) => sites.filter((site) => site.kind === 'request' && WRITES.has(site.method ?? ''));
