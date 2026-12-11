// ------------------------------------------------------------------------------------------------
//                check-markdown-links.test.mjs - Public documentation link contract
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { test } from "node:test";
import { findBrokenMarkdownLinks } from "../check-markdown-links.mjs";

function check(lines, readme = "# Release notes") {
  return findBrokenMarkdownLinks(
    new Map([
      ["docs/Guide.md", lines.join("\n")],
      ["docs/README.md", readme],
      ["Release Notes.md", "# Café & Changes!"],
    ]),
    new Map([
      [".", "directory"],
      ["docs", "directory"],
      ["docs/Guide.md", "file"],
      ["docs/README.md", "file"],
      ["docs/figure.png", "file"],
      ["Release Notes.md", "file"],
    ]),
  );
}

test("checks bare, relative and root-relative file, directory and image destinations", () => {
  assert.deepEqual(check([
    "[Bare](README.md) [Current](./README.md) [Parent](../Release%20Notes.md)",
    "[Directories](./) [Parent directory](../) [Root directory](/)",
    "[Root file](/docs/README.md) [Directory README](./#release-notes)",
    "![Local image](figure.png \"A title\")",
    "[Missing](Missing.md)",
    "[Missing current](./Missing.md)",
    "[Missing parent](../Missing.md)",
    "[Missing directory](../missing/)",
    "![Missing image](./gone.png)",
    "[Incorrect case](readme.md)",
    "[File as directory](README.md/)",
    "[Outside](../../README.md)",
  ]), [
    'docs/Guide.md:5: broken relative Markdown link "Missing.md"',
    'docs/Guide.md:6: broken relative Markdown link "./Missing.md"',
    'docs/Guide.md:7: broken relative Markdown link "../Missing.md"',
    'docs/Guide.md:8: broken relative Markdown link "../missing/"',
    'docs/Guide.md:9: broken relative Markdown link "./gone.png"',
    'docs/Guide.md:10: broken relative Markdown link "readme.md"',
    'docs/Guide.md:11: broken relative Markdown link "README.md/"',
    'docs/Guide.md:12: broken relative Markdown link "../../README.md"',
  ]);
});

test("checks GitHub heading slugs and case-sensitive fragments", () => {
  assert.deepEqual(check([
    "# Hello, `Foo.bar()` & *Friends*!",
    "Setext heading",
    "--------------",
    "## Repeat",
    "## Repeat",
    "## Repeat",
    "## Label",
    "## Label-1",
    "## Label",
    "",
    "[This page](#hello-foobar--friends) [Setext](#setext-heading)",
    "[Repeated](#repeat) [Second](#repeat-1) [Third](#repeat-2) [Collision](#label-2)",
    "[Wrong case](#Repeat) [Extra duplicate](#repeat-3)",
    "[Missing elsewhere](README.md#missing) [Missing in directory](./#missing)",
  ]), [
    'docs/Guide.md:13: broken relative Markdown link "#Repeat"',
    'docs/Guide.md:13: broken relative Markdown link "#repeat-3"',
    'docs/Guide.md:14: broken relative Markdown link "README.md#missing"',
    'docs/Guide.md:14: broken relative Markdown link "./#missing"',
  ]);
});

test("omits badge captions from heading slugs and duplicate numbering", () => {
  assert.deepEqual(check([
    "## Build ![passing](README.md)",
    "## Build ![queued][Badge]",
    "",
    "[First](#build-) [Second](#build--1) [Alt text](#build-passing) [Alt text reference](#build-queued)",
    "",
    "[Badge]: README.md",
  ]), [
    'docs/Guide.md:4: broken relative Markdown link "#build-passing"',
    'docs/Guide.md:4: broken relative Markdown link "#build-queued"',
  ]);
});

test("preserves accented letters and Unicode connector punctuation in slugs", () => {
  assert.deepEqual(check([
    "## Integration‿Tests",
    "",
    "[Accent](../Release%20Notes.md?plain=1#caf%C3%A9--changes)",
    "[Undertie](#integration‿tests) [Missing undertie](#integrationtests)",
  ]), [
    'docs/Guide.md:4: broken relative Markdown link "#integrationtests"',
  ]);
});

test("checks heading fragments in uppercase Markdown filenames with exact path case", () => {
  assert.deepEqual(findBrokenMarkdownLinks(
    new Map([
      ["Guide.md", "[Valid](Notes.MD#setup) [Invalid](Notes.MD#absent) [Wrong case](Notes.md#setup)"],
      ["Notes.MD", "## Setup"],
    ]),
    new Map([["Guide.md", "file"], ["Notes.MD", "file"]]),
  ), [
    'Guide.md:1: broken relative Markdown link "Notes.MD#absent"',
    'Guide.md:1: broken relative Markdown link "Notes.md#setup"',
  ]);
});

test("counts rendered HTML headings in the Markdown heading sequence", () => {
  assert.deepEqual(check([
    "<h2>Setup</h2>",
    "",
    "## Setup",
    "",
    "<h3>Docs &amp; <em>Tips</em></h3>",
    "",
    "Before <h4>Inline *markup*</h4> after",
    "",
    "[HTML](#setup) [Markdown](#setup-1) [HTML text](#docs--tips) [Inline HTML](#inline-markup)",
    "[Missing](#setup-2) [Outside heading](#before-inline-markup-after)",
  ]), [
    'docs/Guide.md:10: broken relative Markdown link "#setup-2"',
    'docs/Guide.md:10: broken relative Markdown link "#before-inline-markup-after"',
  ]);
});

test("resolves full, collapsed and shortcut references at their use sites", () => {
  assert.deepEqual(check([
    "[Good full][One] [Good collapsed][] [Good shortcut] ![Good image][Figure]",
    "[Bad full][Two] [Bad collapsed][] [Bad shortcut] ![Bad image][Missing Figure]",
    "",
    "[one]: <../Release Notes.md#café--changes> 'Release title'",
    "[Good collapsed]: ./README.md",
    "[Good shortcut]: #heading",
    "[Figure]: figure.png",
    "[Two]: Missing.md",
    "[Bad collapsed]: #absent",
    "[Bad shortcut]: ../missing/",
    "[Missing Figure]: gone.png",
    "[Unused]: unused.md",
    "",
    "## Heading",
  ]), [
    'docs/Guide.md:2: broken relative Markdown link "Missing.md"',
    'docs/Guide.md:2: broken relative Markdown link "#absent"',
    'docs/Guide.md:2: broken relative Markdown link "../missing/"',
    'docs/Guide.md:2: broken relative Markdown link "gone.png"',
  ]);
});

test("checks explicit HTML anchor IDs and names", () => {
  assert.deepEqual(check([
    '[ID](#ExactID) [Name](README.md#old-name) [Unquoted](#plain)',
    '[Wrong case](#exactid) [Comment](#hidden) [Other attribute](#fake) [Quoted tag](#quoted)',
    "",
    '<a id="ExactID" title="greater > than"></a> <a id=plain></a>',
    '<!-- <a name=hidden></a> -->',
    "<a title='id=\"fake\"' data-id='fake'></a>",
    '<span title="<a id=quoted>"></span>',
  ], "<a name='old-name'></a>"), [
    'docs/Guide.md:2: broken relative Markdown link "#exactid"',
    'docs/Guide.md:2: broken relative Markdown link "#hidden"',
    'docs/Guide.md:2: broken relative Markdown link "#fake"',
    'docs/Guide.md:2: broken relative Markdown link "#quoted"',
  ]);
});

test("decodes HTML anchor references while preserving literal backslashes", () => {
  assert.deepEqual(check([
    '[Literal](#v%5C-1) [Named reference](#release%26notes) [Numeric reference](#build-1)',
    '[Without backslash](#v-1)',
    "",
    '<a id="v\\-1"></a> <a name="release&amp;notes"></a> <a id="build&#x2d;1"></a>',
  ]), [
    'docs/Guide.md:2: broken relative Markdown link "#v-1"',
  ]);
});

test("ignores code examples and external destinations", () => {
  assert.deepEqual(check([
    "[Web](https://example.invalid/none) [HTTP](http://example.invalid/none)",
    "[Email](mailto:example@example.invalid) [Remote](//example.invalid/none)",
    "`[Inline](inline-missing.md)` and ``[Inline with `](inline-missing.md)``",
    "",
    "    [Indented](indented-missing.md)",
    "",
    "```markdown",
    "# Only in code",
    "[Fenced](fenced-missing.md)",
    "```",
    "",
    "> ~~~markdown",
    "> [Quoted fence](quoted-missing.md)",
    "> ~~~",
    "",
    "`<a id='inline-id'></a>`",
    "[Missing heading](#only-in-code) [Missing HTML anchor](#inline-id)",
  ]), [
    'docs/Guide.md:17: broken relative Markdown link "#only-in-code"',
    'docs/Guide.md:17: broken relative Markdown link "#inline-id"',
  ]);
});
