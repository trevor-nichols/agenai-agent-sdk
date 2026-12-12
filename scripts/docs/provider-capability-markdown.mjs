// ------------------------------------------------------------------------------------------------
//                provider-capability-markdown.mjs - Provider text that GFM renders exactly as written
// ------------------------------------------------------------------------------------------------

export const NOT_EXPORTED = "not exported";

// ASCII characters with no meaning in GFM table text. `:` and `@` are left out so a parser that finds autolinks in the
// source (micromark) never builds a link around an entity. A renderer that links decoded text (remark-gfm, GitHub) can
// still link a URL; its label and destination are then the literal URL.
const ASCII_SAFE = /^[A-Za-z0-9 .,;/()+='"{}-]$/u;
const VISIBLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;
const HIDDEN = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2800]$/u;
// Inside a backtick code span GFM recognizes no autolink, so these are inert there too.
const CODE_SPAN_ONLY = new Set(["_", ":", "@"]);

function safe(character) {
  return character.codePointAt(0) < 0x80 ? ASCII_SAFE.test(character) : VISIBLE.test(character) && !HIDDEN.test(character);
}

/** The source-level guard's last case: a `www.` that begins a word (`_` counts as a break) loses its dot to an entity. */
function unlinked(markup) {
  return markup.replace(/(^|[^\p{L}\p{N}])(www)\./giu, "$1$2&#46;");
}

/** Text for a table cell: safe characters as written, every other character as a numeric entity. */
export function text(value) {
  return unlinked(Array.from(value, (character) => safe(character) ? character : `&#${character.codePointAt(0)};`).join(""));
}

/** An identifier: a code span when every character is inert inside one, otherwise `<code>` around encoded text. */
export function code(value) {
  const content = String(value);
  const inert = content !== "" && content.trim() === content
    && Array.from(content).every((character) => CODE_SPAN_ONLY.has(character) || safe(character));
  return inert ? `\`${content}\`` : `<code>${text(content)}</code>`;
}

export const list = (values) => values.length === 0 ? "none" : values.map(code).join(", ");

/** A finished cell: outside code spans, the generator's own punctuation gets the same source-level guard as provider text. */
export function cell(markup) {
  return markup.split(/(`[^`]*`)/u)
    .map((part, index) => index % 2 === 1 ? part : unlinked(part.replaceAll(":", "&#58;").replaceAll("@", "&#64;")))
    .join("");
}

/** Any text in a gap line: invisible characters spelled as escapes, then encoded like cell text. */
export function prose(value) {
  return text(Array.from(String(value), (character) =>
    character !== " " && HIDDEN.test(character) ? `\\u{${character.codePointAt(0).toString(16)}}` : character).join(""));
}

/** The text a cell shows, from the only markup this module writes. */
export function shownText(markup) {
  return markup.replace(/<\/?code>|`/gu, "").replace(/&#(\d+);/gu, (_, digits) => String.fromCodePoint(Number(digits)));
}

/** Text as a reader compares it: invisible characters dropped, white space collapsed, case ignored. */
export function normalized(value) {
  return value.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "").replace(/[\p{White_Space}\u2800]+/gu, " ").trim().toLowerCase();
}

export function series(values) {
  return values.length < 2 ? values.join("") : `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`;
}
