// ------------------------------------------------------------------------------------------------
//                closeCensus.ts - Every wait, race, abort, process acquisition and outside call a close or a disposal reaches, by the call graph from the exported entry points down - Dependencies: typescript, closeCallGraph
// ------------------------------------------------------------------------------------------------

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { createCloseCallGraph, hasBody, named, namePath, placeOf, type CloseCallTarget } from './closeCallGraph.js';
import type { CloseJoinEvidence } from './closeJoins.js';

/** The exported entry points: each implementation of these contract members, in the runtime or in Codex, is a root. */
const ROOT_CONTRACTS = new Set([
  'agent-runtime:AgentProviderSession.close', 'agent-runtime:MaterializedAgentProviderInstance.dispose', 'agent-runtime:AgentProviderRegistry.dispose',
]);
const ROOT_PACKAGES = new Set(['agent-runtime', 'provider-codex']);

/** Calls that start or attach a Codex process, or open its thread. */
const ACQUISITIONS = /(?:^|[.\s(])(?:spawn|spawner|defaultCodexProcessSpawner|transportFactory|createTrackedClient|createSessionClient|createLoginClient|materialize|materializeCodexSession|ensureStarted|startCodexReplacement|replace|createCodexAppServerProcessTransport)\)?$/u;
/**
 * Each is recognised by what the call is, never by a helper's name: a helper is followed into, and found by the
 * primitive it calls. A timer: Node's `setTimeout`, `setInterval` or `setImmediate`, however imported or renamed.
 */
const TIMERS = /^node (?:[\w$]+\.)*(?:setTimeout|setInterval|setImmediate)$/u;
/** A race: `Promise.race` or `Promise.any`. */
const RACES = /^(?:Promise\.(?:race|any)|.* PromiseConstructor\.(?:race|any))$/u;
/** What ends a wait or a process early: an abort, a cancel, a signal combined or timed, a kill. */
const ABORTS = /(?:\.abort$|^AbortSignal\.(?:any|timeout|abort)$|\.cancel$|\.kill$)/u;

/** TypeScript resolves literal aliases used for the method and the event name. */
export function registersAbortListener(call: ts.CallExpression | ts.NewExpression, checker: ts.TypeChecker): boolean {
  const member = call.expression;
  const event = call.arguments?.[0];
  const literal = (value: ts.Expression) => {
    const type = checker.getTypeAtLocation(value);
    return type.isStringLiteral() ? type.value : undefined;
  };
  const memberName = (expression: ts.Expression) => ts.isPropertyAccessExpression(expression) ? expression.name.text
    : ts.isElementAccessExpression(expression) ? literal(expression.argumentExpression) : undefined;
  // Binding the event fixes the registration's first argument before the callback is supplied.
  const variable = ts.isIdentifier(member) ? checker.getSymbolAtLocation(member)?.valueDeclaration : undefined;
  const binding = variable && ts.isVariableDeclaration(variable) ? variable.initializer : undefined;
  if (binding && ts.isCallExpression(binding) && ts.isPropertyAccessExpression(binding.expression)
    && binding.expression.name.text === 'bind' && binding.arguments[1]
    && memberName(binding.expression.expression) === 'addEventListener') return literal(binding.arguments[1]) === 'abort';
  if (!event || literal(event) !== 'abort') return false;
  if (memberName(member) === 'addEventListener') return true;
  const declaration = checker.getResolvedSignature(call)?.declaration;
  return declaration !== undefined && (ts.isMethodSignature(declaration) || ts.isMethodDeclaration(declaration))
    && declaration.name.getText() === 'addEventListener';
}

/**
 * `outside`: an awaitable call into code outside the three packages (Node, a library). `unresolved`: a call whose
 * implementation is in none of their sources, the application's or one the census cannot follow; each is listed.
 */
export type CloseCensusKind = 'await' | 'timer' | 'race' | 'abort' | 'step' | 'acquisition' | 'background' | 'outside' | 'unresolved';

export interface CloseCensusEntry {
  /** `<package>/<path in it>`. */
  readonly file: string;
  readonly line: number;
  /** The named functions, members and variables the entry lies in, outermost first. */
  readonly within: string;
  readonly kind: CloseCensusKind;
  /** The expression, whitespace collapsed; for `outside` and `unresolved`, also what it resolves to. */
  readonly text: string;
  /** The entry points whose call graph reaches it. */
  readonly roots: readonly string[];
}

export interface CloseCensus {
  readonly roots: readonly string[];
  readonly entries: readonly CloseCensusEntry[];
  /** Every function some root reaches, as `file:line name.path`. */
  readonly functions: readonly string[];
  /** Each declared join, and whether the code holds it. */
  readonly joins: readonly CloseJoinEvidence[];
}

const collapse = (text: string) => text.replace(/\s+/gu, ' ').trim().slice(0, 200);

/** The runtime's one step every cleanup owner enters through: it does all of a cleanup call's timing. */
const SHARED_STEP = 'enterCleanupAttempt';
const isStep = (call: ts.CallExpression | ts.NewExpression) => call.expression.getText().split('.').at(-1) === SHARED_STEP;

/**
 * The census of every root, read from the three packages' sources. `outsideCleanupAttempts` leaves out what runs inside
 * the shared step, decided by data flow rather than by name: everything handed to the step, and every argument bound to
 * a parameter whose every reference lies in what is handed to it. What remains is each cleanup owner's own code.
 */
export function closeCensus(options: Readonly<{ outsideCleanupAttempts?: boolean }> = {}): CloseCensus {
  const { program, implementations, resolveDeclaration, resolveExpression, awaitable, joinedBy, joinEvidence } = createCloseCallGraph();
  const checker = program.getTypeChecker();
  const flows = new Map<ts.ParameterDeclaration, boolean>();
  /** Whether `parameter` flows only into the shared step: each reference to it lies in an argument handed to the step. */
  const flowsOnlyIntoStep = (fn: ts.FunctionLikeDeclaration, parameter: ts.ParameterDeclaration): boolean => {
    const known = flows.get(parameter);
    if (known !== undefined) return known;
    const symbol = ts.isIdentifier(parameter.name) ? checker.getSymbolAtLocation(parameter.name) : undefined;
    const references: ts.Identifier[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node !== parameter.name && symbol !== undefined && checker.getSymbolAtLocation(node) === symbol) references.push(node);
      ts.forEachChild(node, collect);
    };
    if (fn.body) collect(fn.body);
    const handedToStep = (node: ts.Node) => {
      for (let current: ts.Node = node; current !== fn; current = current.parent) {
        const call = current.parent;
        if (!ts.isCallExpression(call) && !ts.isNewExpression(call)) continue;
        const handed: readonly ts.Expression[] = call.arguments ?? [];
        if (isStep(call) && handed.includes(current as ts.Expression)) return true;
      }
      return false;
    };
    const result = references.length > 0 && references.every(handedToStep);
    flows.set(parameter, result);
    return result;
  };
  /** Whether the walk outside cleanup attempts leaves the `index`th argument of `call` unwalked: it runs inside the step. */
  const insideAttempt = (call: ts.CallExpression | ts.NewExpression, index: number): boolean => {
    if (!options.outsideCleanupAttempts) return false;
    if (isStep(call)) return true;
    return resolveExpression(call.expression, new Set()).some((target) => target.kind === 'function'
      && target.node.parameters[index] !== undefined && flowsOnlyIntoStep(target.node, target.node.parameters[index]!));
  };
  const entries = new Map<string, CloseCensusEntry & { roots: string[] }>();
  const functions = new Set<string>();
  const label = (node: ts.Node) => {
    const unit = node.getSourceFile();
    return `${named(unit.fileName)}:${unit.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${namePath(node)}`;
  };
  const record = (root: string, node: ts.Node, kind: CloseCensusKind, text: string) => {
    const unit = node.getSourceFile();
    const key = `${unit.fileName}:${node.getStart()}:${kind}:${text}`;
    const existing = entries.get(key);
    if (existing) { if (!existing.roots.includes(root)) existing.roots.push(root); return; }
    entries.set(key, { file: named(unit.fileName), line: unit.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      within: namePath(node), kind, text, roots: [root] });
  };
  /** Everything one entry point's close or disposal can run: the functions it calls and the callbacks it hands on. */
  const walk = (root: string, start: ts.FunctionLikeDeclaration) => {
    const reached = new Set<ts.Node>();
    const queue: ts.Node[] = [start];
    const reach = (targets: readonly CloseCallTarget[], at: ts.Node) => {
      for (const target of targets) {
        if (target.kind === 'function') queue.push(target.node);
        else if (target.kind === 'unresolved' || awaitable(at)) record(root, at, target.kind, `${collapse(at.getText())} -> ${target.label}`);
      }
    };
    const handedOn = (argument: ts.Expression): CloseCallTarget[] => ts.isObjectLiteralExpression(argument)
      ? argument.properties.flatMap((property) => ts.isPropertyAssignment(property) ? handedOn(property.initializer)
        : ts.isMethodDeclaration(property) && hasBody(property) ? [{ kind: 'function' as const, node: property }] : [])
      : resolveExpression(argument, new Set()).filter((target) => target.kind === 'function');
    while (queue.length > 0) {
      const fn = queue.pop()!;
      if (reached.has(fn)) continue;
      reached.add(fn);
      functions.add(label(fn));
      const visit = (node: ts.Node): void => {
        if (node !== fn && hasBody(node)) return;
        if (ts.isAwaitExpression(node)) record(root, node, 'await', collapse(node.expression.getText()));
        if (ts.isForOfStatement(node) && node.awaitModifier) record(root, node, 'await', `for await ${collapse(node.expression.getText())}`);
        // Work started and left to settle on its own: a promise chain the close or disposal does not wait for.
        if (ts.isVoidExpression(node) && ts.isCallExpression(node.expression) && /\.(then|catch|finally)$/u.test(node.expression.expression.getText())) {
          record(root, node, 'background', collapse(node.expression.getText()));
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const callee = node.expression.getText();
          const targets = resolveExpression(node.expression, new Set());
          const outside = targets.flatMap((target) => target.kind === 'outside' ? [target.label] : []);
          if (ACQUISITIONS.test(callee)) record(root, node, 'acquisition', collapse(node.getText()));
          if (/^(?:setTimeout|setInterval|setImmediate)$/u.test(callee) || outside.some((label) => TIMERS.test(label))) record(root, node, 'timer', collapse(node.getText()));
          if (RACES.test(callee) || outside.some((label) => RACES.test(label))) record(root, node, 'race', collapse(node.getText()));
          if (ABORTS.test(callee) || registersAbortListener(node, checker)) {
            record(root, node, 'abort', collapse(node.getText()));
          }
          if (isStep(node)) record(root, node, 'step', collapse(node.getText()).slice(0, 80));
          // Outside cleanup attempts the shared step itself is not walked: it does all of a call's timing.
          if (!(options.outsideCleanupAttempts && isStep(node))) reach(targets, node);
          for (const work of joinedBy(callee)) queue.push(work);
          (node.arguments ?? []).forEach((argument, index) => { if (!insideAttempt(node, index)) reach(handedOn(argument), node); });
        }
        ts.forEachChild(node, visit);
      };
      visit(fn);
    }
  };

  const roots: string[] = [];
  for (const [contract, members] of implementations) {
    if (!ROOT_CONTRACTS.has(contract)) continue;
    for (const member of members) {
      const place = placeOf(member.getSourceFile().fileName)!;
      if (!ROOT_PACKAGES.has(place.name)) continue;
      for (const target of resolveDeclaration(member, new Set())) {
        if (target.kind !== 'function') continue;
        const unit = member.getSourceFile();
        const root = `${contract.slice(contract.indexOf(':') + 1)} ${named(unit.fileName)}:${unit.getLineAndCharacterOfPosition(member.getStart()).line + 1}`;
        roots.push(root);
        walk(root, target.node);
      }
    }
  }
  return { roots, functions: [...functions].sort(), entries: [...entries.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    joins: joinEvidence };
}

/** Usage: `node --import ./tests/support/homeGuard.mjs --import tsx tests/support/closeCensus.ts [out.tsv]`. */
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const census = closeCensus();
  const rows = census.entries.map((entry) => [entry.kind, `${entry.file}:${entry.line}`, entry.within, entry.text, entry.roots.length].join('\t'));
  const out = process.argv[2];
  if (out) writeFileSync(out, `${rows.join('\n')}\n`);
  else process.stdout.write(`${rows.join('\n')}\n`);
  const counts = Object.fromEntries(['await', 'timer', 'race', 'abort', 'step', 'acquisition', 'background', 'outside', 'unresolved'].map((kind) => [kind, census.entries.filter((entry) => entry.kind === kind).length]));
  process.stderr.write(`${JSON.stringify({ roots: census.roots, counts }, null, 1)}\n`);
}
