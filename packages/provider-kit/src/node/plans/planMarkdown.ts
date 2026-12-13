// ------------------------------------------------------------------------------------------------
//                planMarkdown.ts - Markdown syntax, visible text, and destination inspection
// ------------------------------------------------------------------------------------------------

import { toString } from 'mdast-util-to-string';
import { remark } from 'remark';
import remarkGfm from 'remark-gfm';

const PLAN_MARKDOWN_PARSER = remark().use(remarkGfm).freeze();

interface PlanMarkdownNode {
  readonly type?: unknown;
  readonly url?: unknown;
  readonly children?: unknown;
}

function parsePlanMarkdown(value: string) {
  return PLAN_MARKDOWN_PARSER.parse(value);
}

function collectPlanMarkdownDestinations(
  node: unknown,
  destinations: string[],
): void {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  const markdownNode = node as PlanMarkdownNode;
  if (
    ['definition', 'image', 'link'].includes(String(markdownNode.type))
    && typeof markdownNode.url === 'string'
  ) {
    destinations.push(markdownNode.url);
  }
  if (!Array.isArray(markdownNode.children)) return;
  for (const child of markdownNode.children) {
    collectPlanMarkdownDestinations(child, destinations);
  }
}

function hasPlanMarkdownRawHtmlNode(node: unknown): boolean {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const markdownNode = node as PlanMarkdownNode;
  if (markdownNode.type === 'html') return true;
  return (
    Array.isArray(markdownNode.children)
    && markdownNode.children.some(hasPlanMarkdownRawHtmlNode)
  );
}

export function planMarkdownPlainText(value: string): string {
  return toString(parsePlanMarkdown(value), {
    includeHtml: true,
    includeImageAlt: true,
  });
}

export function planMarkdownDestinations(value: string): readonly string[] {
  const destinations: string[] = [];
  collectPlanMarkdownDestinations(parsePlanMarkdown(value), destinations);
  return Object.freeze(destinations);
}

export function hasPlanMarkdownRawHtml(value: string): boolean {
  return hasPlanMarkdownRawHtmlNode(parsePlanMarkdown(value));
}

export function hasProviderPlanMarkdownContent(value: string): boolean {
  return parsePlanMarkdown(value).children.some(
    (node) => node.type !== 'definition',
  );
}
