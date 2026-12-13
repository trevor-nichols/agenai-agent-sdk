// ------------------------------------------------------------------------------------------------
//                check-markdown-links.mjs - Relative Markdown links and heading anchors
// ------------------------------------------------------------------------------------------------

import { createRequire } from "node:module";
import { posix as path } from "node:path";
import { pathToFileURL } from "node:url";

// Resolve the parser from its workspace owner so it is available before packages are built.
const fromProviderKit = createRequire(import.meta.resolve("@agen-ai/provider-kit/package.json"));
const [{ toString }, { decodeString }, { remark }, { remarkGfm }] = await Promise.all(
  ["mdast-util-to-string", "micromark-util-decode-string", "remark", "remark-gfm"]
    .map((name) => import(pathToFileURL(fromProviderKit.resolve(name)).href)),
);
const markdown = remark().use(remarkGfm).freeze();

// ------------------------------------------------------------------------------------------------
//                Markdown Links and Anchors
// ------------------------------------------------------------------------------------------------

function* walk(node) {
  yield node;
  for (const child of node.children ?? []) yield* walk(child);
}

function addHeadingSlug(headings, text) {
  const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replaceAll(" ", "-");
  let slug = base;
  let suffix = 0;
  while (headings.has(slug)) slug = `${base}-${++suffix}`;
  headings.add(slug);
}

function decodeHtmlReferences(value) {
  // Pass only references to the decoder so Markdown escapes stay literal in HTML.
  return value.replace(/&(?:#(?:\d+|x[\da-f]+)|[a-z][a-z\d]*);/giu, decodeString);
}

function collectHtmlAnchors(html, heading, headings, explicit) {
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|textarea|title)(?=\s|>)[^>]*>[\s\S]*?<\/\1\s*>/giu, "");
  let previousEnd = 0;
  for (const match of markup.matchAll(/<(\/?)([a-z][a-z\d-]*)(?=\s|\/?>)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/giu)) {
    const [token, closing, name, attributes] = match;
    const tag = name.toLowerCase();
    if (heading) heading.text += decodeHtmlReferences(markup.slice(previousEnd, match.index));
    previousEnd = match.index + token.length;
    if (/^h[1-6]$/u.test(tag)) {
      if (!closing) {
        heading = { tag, text: "" };
      } else if (heading?.tag === tag) {
        addHeadingSlug(headings, heading.text);
        heading = undefined;
      }
    }
    if (closing || tag !== "a") continue;
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(
      /\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/gu,
    )) {
      const value = doubleQuoted ?? singleQuoted ?? unquoted;
      if (value && /^(?:id|name)$/iu.test(name)) explicit.add(decodeHtmlReferences(value));
    }
  }
  if (heading) heading.text += decodeHtmlReferences(markup.slice(previousEnd));
  return heading;
}

function indexMarkdown(contents) {
  const nodes = [...walk(markdown.parse(contents))];
  const definitions = new Map();
  const headings = new Set();
  const explicit = new Set();
  let htmlHeading;
  for (const node of nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    } else if (node.type === "heading") {
      addHeadingSlug(headings, toString(node, { includeHtml: false, includeImageAlt: false }));
    } else if (node.type === "html") {
      htmlHeading = collectHtmlAnchors(node.value, htmlHeading, headings, explicit);
    } else if (htmlHeading && (node.type === "text" || node.type === "inlineCode")) {
      htmlHeading.text += node.value;
    }
  }

  const links = [];
  for (const node of nodes) {
    let target;
    if (node.type === "link" || node.type === "image") target = node.url;
    if (node.type === "linkReference" || node.type === "imageReference") {
      target = definitions.get(node.identifier);
    }
    if (target !== undefined) links.push({ target, line: node.position.start.line });
  }
  return { anchors: new Set([...headings, ...explicit]), links };
}

// ------------------------------------------------------------------------------------------------
//                Public Tree Resolution
// ------------------------------------------------------------------------------------------------

export function isMarkdownFile(file) {
  return /\.md$/iu.test(file);
}

function resolvesLink(source, target, entriesByPath, documents) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) return true;
  const fragmentStart = target.indexOf("#");
  const address = fragmentStart === -1 ? target : target.slice(0, fragmentStart);
  let destination;
  let fragment;
  try {
    destination = decodeURIComponent(address.split("?", 1)[0]);
    fragment = fragmentStart === -1 ? "" : decodeURIComponent(target.slice(fragmentStart + 1));
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }

  const fromRoot = address.startsWith("/");
  const resolved = destination === "" ? source
    : path.join(fromRoot ? "." : path.dirname(source), fromRoot ? destination.slice(1) : destination)
      .replace(/\/$/u, "");
  const kind = entriesByPath.get(resolved);
  if (kind === undefined || (destination.endsWith("/") && kind !== "directory")) return false;
  if (fragment === "") return true;

  if (kind === "directory") {
    return documents.get(path.join(resolved, "README.md"))?.anchors.has(fragment) ?? false;
  }
  // Other file types can use fragments for their own viewer, such as source line ranges.
  return !isMarkdownFile(resolved) || documents.get(resolved)?.anchors.has(fragment) === true;
}

export function findBrokenMarkdownLinks(markdownByPath, entriesByPath) {
  const documents = new Map();
  for (const [file, contents] of markdownByPath) documents.set(file, indexMarkdown(contents));

  const errors = [];
  for (const [file, { links }] of documents) {
    for (const { target, line } of links) {
      if (!resolvesLink(file, target, entriesByPath, documents)) {
        errors.push(`${file}:${line}: broken relative Markdown link ${JSON.stringify(target)}`);
      }
    }
  }
  return errors;
}
