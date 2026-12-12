// ------------------------------------------------------------------------------------------------
//                closeJoins.ts - Whether each join the close census follows is one the code holds, read from source - Dependencies: typescript, closeCallGraph
// ------------------------------------------------------------------------------------------------

import ts from 'typescript';

import { declaredName, hasBody, placeOf } from './closeCallGraph.js';

/** A declared join and whether the code holds it: the collections its tracker writes, and those its join awaits. */
export interface CloseJoinEvidence {
  readonly tracker: string;
  readonly join: string;
  readonly written: readonly string[];
  readonly awaited: readonly string[];
  readonly holds: boolean;
}

/**
 * Whether `join` waits for what `tracker` tracks, read from source: the tracker adds to or sets in a named collection,
 * and an `await` in the join reads that collection, directly or through the local constants it names.
 */
export function evidenceOf(program: ts.Program, tracker: string, join: string): CloseJoinEvidence {
  const functions = (name: string) => program.getSourceFiles().filter((unit) => placeOf(unit.fileName)?.part === 'src').flatMap((unit) => {
    const found: ts.FunctionLikeDeclaration[] = [];
    const visit = (node: ts.Node): void => {
      if (hasBody(node) && declaredName(node) === name) found.push(node);
      ts.forEachChild(node, visit);
    };
    visit(unit);
    return found;
  });
  const written = new Set<string>();
  for (const fn of functions(tracker)) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['add', 'set'].includes(node.expression.name.text)
        && ts.isIdentifier(node.expression.expression)) written.add(node.expression.expression.text);
      ts.forEachChild(node, visit);
    };
    visit(fn);
  }
  const awaited = new Set<string>();
  for (const fn of functions(join)) {
    const constants = new Map<string, ts.Expression>();
    const awaits: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (node !== fn && hasBody(node)) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
      if (ts.isAwaitExpression(node)) awaits.push(node.expression);
      ts.forEachChild(node, visit);
    };
    visit(fn);
    const read = (node: ts.Node, depth: number): void => {
      if (ts.isIdentifier(node) && !awaited.has(node.text)) {
        awaited.add(node.text);
        const value = constants.get(node.text);
        if (value && depth < 4) read(value, depth + 1);
      }
      ts.forEachChild(node, (child) => read(child, depth));
    };
    for (const expression of awaits) read(expression, 0);
  }
  return { tracker, join, written: [...written].sort(), awaited: [...awaited].filter((name) => written.has(name)).sort(),
    holds: [...written].some((name) => awaited.has(name)) };
}
