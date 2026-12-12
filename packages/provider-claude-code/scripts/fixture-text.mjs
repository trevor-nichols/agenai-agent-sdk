// ------------------------------------------------------------------------------------------------
//                fixture-text.mjs - Synthetic catalog text and names in recordings - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------
// Claude Code's catalog descriptions, argument hints, model descriptions, context-usage category labels, the
// verbs of tool progress labels and built-in skill, command, agent and plugin names have no basis to be
// redistributed, so recordings carry repository-written text in their place. Rules are structural: they name
// fields, never Claude Code's words.
// Replaced descriptions and hints keep their length, so offsets, fitting and catalog budgets replay as recorded.
// Tool names stay, and so do `compact` and `general-purpose`, which the provider maps, and the recording
// workspace's own `reviewer`.

import { createHash } from 'node:crypto';

const KEPT_NAMES = new Set(['compact', 'general-purpose', 'reviewer']);
const SYNTHETIC_NAME = /^fixture-[0-9a-f]{8}$/u;
const NAME_LISTS = ['slash_commands', 'terminal_slash_commands', 'skills', 'agents'];
const AGENT_FIELDS = new Set(['name', 'description', 'model']);

export function syntheticName(name) {
  if (typeof name !== 'string' || KEPT_NAMES.has(name) || SYNTHETIC_NAME.test(name)) return name;
  return `fixture-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

const FILLER = ['Synthetic', 'fixture', 'text.'];

/** `seed`'s words, then filler words, as many as fit in exactly `length` UTF-16 units, padded with dots. */
export function fill(seed, length) {
  const words = seed.split(' ');
  let text = '';
  for (let index = 0; ; index += 1) {
    const word = index < words.length ? words[index] : FILLER[(index - words.length) % FILLER.length];
    const next = text ? `${text} ${word}` : word;
    if (next.length > length) return (text || word.slice(0, length)).padEnd(length, '.');
    text = next;
  }
}

const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const rows = (value) => Array.isArray(value) && value.length > 0 && value.every(isRecord) ? value : undefined;
const hasKeys = (row, keys) => keys.every((key) => Object.hasOwn(row, key));

function commandRow(row) {
  row.name = syntheticName(row.name);
  if (Array.isArray(row.aliases)) row.aliases = row.aliases.map(syntheticName);
  if (typeof row.description === 'string') row.description = fill(`Synthetic description of the ${row.name} command.`, row.description.length);
  if (typeof row.argumentHint === 'string' && row.argumentHint) row.argumentHint = fill('<synthetic argument>', row.argumentHint.length);
}

function agentRow(row) {
  if (row.name === 'reviewer') return;
  row.name = syntheticName(row.name);
  if (typeof row.description === 'string') row.description = fill(`Synthetic description of the ${row.name} agent.`, row.description.length);
}

function modelRow(row) {
  if (typeof row.description === 'string') row.description = fill(`Synthetic description of the ${row.value} model.`, row.description.length);
}

const AGENT_TOOLS = new Set(['Agent', 'Task']);

/** A tool call's progress label: the harness's verb, then the call's own description or file. The verb becomes synthetic. */
function progressLabel(frame) {
  if (typeof frame.description !== 'string' || typeof frame.last_tool_name !== 'string' || AGENT_TOOLS.has(frame.last_tool_name)) return;
  const space = frame.description.indexOf(' ');
  if (space > 0) frame.description = `${fill('Action:', space)}${frame.description.slice(space)}`;
}

/** A context-usage report's category labels, named by position, and the grid cells that name them. */
function contextCategories(report) {
  const names = new Map(report.categories.map((category, index) => [category.name, `Synthetic category ${index + 1}`]));
  for (const category of report.categories) category.name = names.get(category.name);
  for (const cell of (Array.isArray(report.gridRows) ? report.gridRows : []).flat()) {
    if (isRecord(cell) && names.has(cell.categoryName)) cell.categoryName = names.get(cell.categoryName);
  }
}

/** Rewrites, in place, every catalog row and built-in name the recording carries. */
export function synthesizeCatalogText(value, key) {
  if (Array.isArray(value)) {
    const list = rows(value);
    if (list && list.every((row) => hasKeys(row, ['name', 'description', 'argumentHint']))) list.forEach(commandRow);
    else if (list && list.every((row) => hasKeys(row, ['value', 'displayName', 'description']))) list.forEach(modelRow);
    else if (list && (key === 'agents' || key === 'result') && list.every((row) => hasKeys(row, ['name', 'description'])
      && Object.keys(row).every((field) => AGENT_FIELDS.has(field)))) list.forEach(agentRow);
    else value.forEach((entry) => synthesizeCatalogText(entry));
    return;
  }
  if (!isRecord(value)) return;
  if (value.type === 'system' && value.subtype === 'init') {
    for (const field of NAME_LISTS) if (Array.isArray(value[field])) value[field] = value[field].map(syntheticName);
    for (const plugin of rows(value.plugins) ?? []) {
      const name = syntheticName(plugin.name);
      if (typeof plugin.source === 'string' && plugin.source.startsWith(`${plugin.name}@`)) plugin.source = `${name}${plugin.source.slice(plugin.name.length)}`;
      plugin.name = name;
    }
  }
  if (value.type === 'system' && value.subtype === 'task_progress') progressLabel(value);
  if (rows(value.categories)?.every((category) => typeof category.name === 'string' && typeof category.tokens === 'number')) contextCategories(value);
  if (Array.isArray(value.skillFrontmatter)) for (const skill of rows(value.skillFrontmatter) ?? []) skill.name = syntheticName(skill.name);
  if (typeof value.subagent_type === 'string') value.subagent_type = syntheticName(value.subagent_type);
  for (const [field, entry] of Object.entries(value)) synthesizeCatalogText(entry, field);
}

/** A JSON string token's raw content, decoded; a token cut inside an escape is decoded up to it. */
function decodeString(raw) {
  try { return JSON.parse(`"${raw}"`); } catch { /* cut inside an escape */ }
  try { return JSON.parse(`"${raw.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/u, '')}"`); } catch { return undefined; }
}

/** Each string-valued member of a JSON text that may be cut short: its decoded key, and its value's raw span and whether it closed. */
function stringMembers(text) {
  const tokens = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '"') continue;
    let end = index + 1;
    while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
    tokens.push({ start: index + 1, end: Math.min(end, text.length), closed: end < text.length });
    index = end;
  }
  const members = [];
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const [key, value] = [tokens[index], tokens[index + 1]];
    if (key.closed && /^\s*:\s*$/u.test(text.slice(key.end + 1, value.start - 1))) {
      members.push({ key: decodeString(text.slice(key.start, key.end)), start: value.start, end: value.end, closed: value.closed });
    }
  }
  return members;
}

/**
 * The spans of a JSON text holding a `subagent_type` value to rename, keys and values decoded. A value the text ends
 * inside (an interrupted call's stream) is renamed as it stands, still open: no final input exists to agree with.
 */
export function subagentTypeSpans(text) {
  return stringMembers(text).filter((member) => member.key === 'subagent_type').flatMap((member) => {
    const name = decodeString(text.slice(member.start, member.end));
    if (name === undefined || syntheticName(name) === name) return [];
    return [{ start: member.start, end: member.end, text: JSON.stringify(syntheticName(name)).slice(1, -1) }];
  });
}

/**
 * The streamed tool inputs whose names disagree with their call. A call with a final input that names a subagent type
 * needs its joined stream to parse and name the same type; a final input naming none needs a stream naming none. An
 * interrupted call, with no final input, needs every name in its stream, closed or cut, already synthetic or kept.
 */
export function streamedNameMismatches(fixture, streamed) {
  const finals = new Map();
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isRecord(value) || value.type === 'stream_event') return;
    if (value.type === 'tool_use' && typeof value.id === 'string' && isRecord(value.input)) finals.set(value.id, value.input);
    Object.values(value).forEach(visit);
  };
  visit(fixture);
  return streamed.flatMap(({ id, text }) => {
    if (finals.has(id)) {
      const name = finals.get(id).subagent_type;
      let input;
      try { input = JSON.parse(text); } catch {
        return typeof name === 'string' ? [`${id}: its stream does not parse, and its final input names ${name}`] : [];
      }
      return input?.subagent_type === name ? [] : [`${id} streams ${JSON.stringify(input?.subagent_type)}, its final input names ${JSON.stringify(name)}`];
    }
    return stringMembers(text).filter((member) => member.key === 'subagent_type').flatMap((member) => {
      const name = decodeString(text.slice(member.start, member.end));
      return name !== undefined && syntheticName(name) !== name ? [`${id}: its interrupted stream names ${name}`] : [];
    });
  });
}

/**
 * Applies `rewrite` to each tool input the recording streams in `input_json_delta` chunks, as one text, and
 * splits the result at the original chunk boundaries. A boundary inside a changed span moves to the span's
 * end, so each replacement lies whole in one chunk: the scripted session maps the recorded workspace to the
 * replay's within each string. The stream still joins to the final input. Returns each streamed input, joined,
 * with the id of the tool call that started it.
 */
export function rewriteStreamedInputs(fixture, rewrite) {
  const streams = new Map();
  const ids = new Map();
  let message = 0;
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isRecord(value)) return;
    if (value.type === 'message_start') message += 1;
    if (value.type === 'content_block_start' && value.content_block?.type === 'tool_use') ids.set(`${message}:${value.index}`, value.content_block.id);
    if (value.type === 'content_block_delta' && value.delta?.type === 'input_json_delta' && typeof value.delta.partial_json === 'string') {
      const key = `${message}:${value.index}`;
      if (!streams.has(key)) streams.set(key, []);
      streams.get(key).push(value.delta);
      return;
    }
    Object.values(value).forEach(visit);
  };
  visit(fixture);
  for (const deltas of streams.values()) {
    const joined = deltas.map((delta) => delta.partial_json).join('');
    const spans = rewrite(joined);
    if (spans.length === 0) continue;
    const ends = [];
    let total = 0;
    for (const delta of deltas) ends.push(total += delta.partial_json.length);
    let rewritten = '';
    let cursor = 0;
    const map = [];
    for (const { start, end, text } of spans) {
      rewritten += joined.slice(cursor, start);
      map.push({ start, end, newStart: rewritten.length, newLength: text.length });
      rewritten += text;
      cursor = end;
    }
    rewritten += joined.slice(cursor);
    const shift = (offset) => {
      let delta = 0;
      for (const span of map) {
        if (offset <= span.start) break;
        if (offset < span.end) return span.newStart + span.newLength;
        delta = span.newStart + span.newLength - span.end;
      }
      return offset + delta;
    };
    let previous = 0;
    deltas.forEach((delta, index) => {
      const next = index === deltas.length - 1 ? rewritten.length : Math.max(previous, shift(ends[index]));
      delta.partial_json = rewritten.slice(previous, next);
      previous = next;
    });
  }
  return [...streams].map(([key, deltas]) => ({ id: ids.get(key), text: deltas.map((delta) => delta.partial_json).join('') }));
}
