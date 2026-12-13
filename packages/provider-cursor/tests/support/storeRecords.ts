// ------------------------------------------------------------------------------------------------
//                storeRecords.ts - The fields the installed SDK's credential-store writers and readers use
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import ts from 'typescript';

export const parseScript = (file: string) =>
  ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

const functionLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);
const named = (property: ts.ObjectLiteralElementLike) => !ts.isSpreadAssignment(property) && property.name
  && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? [property.name.text] : [];

export function walk(node: ts.Node, visit: (node: ts.Node) => boolean | void) {
  if (visit(node) === false) return;
  ts.forEachChild(node, (child) => { walk(child, visit); });
}

// The named keys of every object literal under `node`, conditional spreads' literals included.
export function literalKeys(node: ts.Node) {
  const keys = new Set<string>();
  walk(node, (child) => {
    if (ts.isObjectLiteralExpression(child)) for (const property of child.properties) for (const key of named(property)) keys.add(key);
  });
  return keys;
}

// Walks a function's own body, without entering the functions nested in it.
function own(fn: ts.FunctionLikeDeclaration, visit: (node: ts.Node) => void) {
  walk(fn, (node) => { if (node !== fn && functionLike(node)) return false; visit(node); });
}

function enclosingFunction(node: ts.Node) {
  for (let at = node.parent; at; at = at.parent) if (functionLike(at)) return at;
  return undefined;
}

// What the function around `at` writes to `name`: the records bound or assigned to it, and
// the fields assigned on it or copied into it with Object.assign afterwards.
function bindingKeys(at: ts.Node, name: string) {
  const keys = new Set<string>();
  const scope = enclosingFunction(at);
  if (!scope) return keys;
  own(scope, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      for (const key of literalKeys(node.initializer)) keys.add(key);
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'Object.assign'
      && node.arguments[0] && ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === name) {
      for (const source of node.arguments.slice(1)) for (const key of literalKeys(source)) keys.add(key);
    }
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
    const target = node.left;
    if (ts.isIdentifier(target) && target.text === name) for (const key of literalKeys(node.right)) keys.add(key);
    if ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))
      && ts.isIdentifier(target.expression) && target.expression.text === name) {
      if (ts.isPropertyAccessExpression(target)) keys.add(target.name.text);
      else if (ts.isStringLiteralLike(target.argumentExpression)) keys.add(target.argumentExpression.text);
    }
  });
  return keys;
}

// The name a record literal is bound or assigned to, if any.
function boundName(literal: ts.Node) {
  const parent = literal.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(parent.left)) return parent.left.text;
  return undefined;
}

// A reader validates a record with `"field" in value`. For each function that tests every
// anchor itself, the fields it tests and the fields of the records it returns.
export function readerKeys(source: ts.SourceFile, anchors: readonly string[]) {
  const keys = new Set<string>();
  walk(source, (node) => {
    if (!functionLike(node)) return;
    const tested = new Set<string>();
    const returned: ts.Node[] = node.body && !ts.isBlock(node.body) ? [node.body] : [];
    own(node, (child) => {
      if (ts.isBinaryExpression(child) && child.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isStringLiteral(child.left)) {
        tested.add(child.left.text);
      }
      if (ts.isReturnStatement(child) && child.expression) returned.push(child.expression);
    });
    if (!anchors.every((anchor) => tested.has(anchor))) return;
    for (const key of tested) keys.add(key);
    for (const expression of returned) for (const key of literalKeys(expression)) keys.add(key);
  });
  return keys;
}

export function classDeclaring(source: ts.SourceFile, member: string) {
  let found: ts.ClassLikeDeclaration | undefined;
  walk(source, (node) => {
    if (ts.isClassLike(node) && node.members.some((entry) => entry.name && ts.isIdentifier(entry.name) && entry.name.text === member)) {
      found = node;
    }
  });
  return found;
}

// The fields a store sets, reads or deletes on its entries (`store[key].field`) and writes
// in entry literals.
// A record a store keeps in memory only: the default it creates when a class-level map has no
// entry yet (`Store.openFiles.get(path) ?? { codec, unsavedGrants }`). It is never written out.
const memoryRecord = (node: ts.Node): node is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(node)
  && ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
  && node.parent.right === node && ts.isCallExpression(node.parent.left)
  && ts.isPropertyAccessExpression(node.parent.left.expression) && node.parent.left.expression.name.text === 'get';

export function entryKeys(store: ts.Node) {
  const keys = new Set<string>();
  walk(store, (node) => {
    if (memoryRecord(node)) return false;
    if (ts.isObjectLiteralExpression(node)) for (const property of node.properties) for (const key of named(property)) keys.add(key);
    if (ts.isPropertyAccessExpression(node) && ts.isElementAccessExpression(node.expression)) keys.add(node.name.text);
  });
  return keys;
}

export function memoryKeys(store: ts.Node) {
  const keys = new Set<string>();
  walk(store, (node) => { if (memoryRecord(node)) for (const key of literalKeys(node)) keys.add(key); });
  return keys;
}

// The keys of every record a call to `method` writes, a record built in a variable first included.
export function writtenKeys(source: ts.SourceFile, method: string) {
  const keys = new Set<string>();
  walk(source, (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === method) {
      for (const argument of node.arguments) {
        for (const key of literalKeys(argument)) keys.add(key);
        if (ts.isIdentifier(argument)) for (const key of bindingKeys(node, argument.text)) keys.add(key);
      }
    }
  });
  return keys;
}

// The keys of every object literal that writes all of `shape`, with the fields assigned on
// the variable it is bound to.
export function shapedKeys(source: ts.SourceFile, shape: readonly string[]) {
  const keys = new Set<string>();
  walk(source, (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    const own = node.properties.flatMap(named);
    if (!shape.every((key) => own.includes(key))) return;
    for (const key of own) keys.add(key);
    const name = boundName(node);
    if (name) for (const key of bindingKeys(node, name)) keys.add(key);
  });
  return keys;
}
