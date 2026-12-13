// ------------------------------------------------------------------------------------------------
//                ownerSyntax.ts - The syntax the owner trace reads: function bodies, wrappers and value positions - Dependencies: typescript
// ------------------------------------------------------------------------------------------------

import ts from 'typescript';

export type Body = ts.SignatureDeclaration & { readonly body: ts.ConciseBody };

export const isBody = (node: ts.Node): node is Body => ts.isFunctionLike(node) && 'body' in node && node.body !== undefined;
/** The expression without parentheses, casts, `!` or `satisfies`, none of which changes the value. */
export const strip = (expression: ts.Expression): ts.Expression => ts.isParenthesizedExpression(expression)
  || ts.isAsExpression(expression) || ts.isNonNullExpression(expression) || ts.isSatisfiesExpression(expression)
  || ts.isTypeAssertionExpression(expression) ? strip(expression.expression) : expression;
export const ancestors = (node: ts.Node) => {
  const found: ts.Node[] = [];
  for (let at = node.parent; at; at = at.parent) found.push(at);
  return found;
};
export const enclosingFunction = (node: ts.Node) => ancestors(node).find(isBody);
export const assigning = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken]);

/** The type a value position expects, and the value's own type: an argument, an initializer, a member, a return. */
export function valuePosition(checker: ts.TypeChecker, node: ts.Node): readonly [ts.Type, ts.Type] | undefined {
  const parent = node.parent;
  if (!parent) return undefined;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
    const expected = checker.getContextualType(parent.parent)?.getProperty(parent.name.text);
    const own = checker.getShorthandAssignmentValueSymbol(parent);
    return expected && own ? [checker.getTypeOfSymbolAtLocation(expected, parent), checker.getTypeOfSymbolAtLocation(own, parent)] : undefined;
  }
  if (!ts.isExpression(node)) return undefined;
  const valued = ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(node))
    || (ts.isPropertyAssignment(parent) && parent.initializer === node) || (ts.isVariableDeclaration(parent) && parent.initializer === node)
    || ts.isReturnStatement(parent) || ts.isArrayLiteralExpression(parent) || (ts.isArrowFunction(parent) && parent.body === node)
    || (ts.isBinaryExpression(parent) && parent.right === node && assigning.has(parent.operatorToken.kind));
  const expected = valued ? checker.getContextualType(node) : undefined;
  return expected ? [expected, checker.getTypeAtLocation(node)] : undefined;
}
