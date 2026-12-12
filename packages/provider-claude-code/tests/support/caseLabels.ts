// ------------------------------------------------------------------------------------------------
//                caseLabels.ts - Every string-literal case label in a JavaScript text, as the language reads it
// ------------------------------------------------------------------------------------------------

import ts from 'typescript';

/**
 * Every string-literal `case` label in `text`, in order, as JavaScript reads it (the repository's TypeScript parser): a clause whose
 * expression is a string or a template without a substitution, its value decoded.
 */
export function caseLabels(text: string): readonly string[] {
  const labels: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCaseClause(node) && (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression))) labels.push(node.expression.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('loader.js', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS));
  return labels;
}
