import { pythonDocument, pythonStr, type PythonNode } from './pythonRepr.js';
import { codexParseStoreJson, type CodexStoreLiterals } from './storeFields.js';

const floats = new WeakMap<object, Set<string>>();
/** Each parsed list and dict, as `json.loads` built it in document order, with the text the file writes. */
const nodes = new WeakMap<object, PythonNode>();

/** json.loads adds three numeric literals to JSON. Leave the original string tokens intact for the spelling recorder. */
export function parsePythonJson(text: string, literals: CodexStoreLiterals): unknown {
  const reserved = new Set(text.match(/0e0[0-9]*/gu));
  let sequence = 0;
  let nan = '0e00';
  while (reserved.has(nan)) nan = '0e0' + String(++sequence);
  const translated = text.replace(/"(?:\\[\s\S]|[^"\\])*"|-?Infinity|NaN/gu, (token: string, index: number) => {
    if (token.startsWith('"')) return token;
    const before = text[index - 1];
    const after = text[index + token.length];
    if ((before !== undefined && !' \t\r\n[:,'.includes(before)) ||
        (after !== undefined && !' \t\r\n,]}'.includes(after))) {
      throw new SyntaxError('Invalid Python JSON constant');
    }
    return token === 'NaN' ? nan : token === 'Infinity' ? '1e999' : '-1e999';
  });
  const parsed = codexParseStoreJson(translated, literals, (owner, name, value, raw) => {
    if (/[eE.]/u.test(raw)) {
      const fields = floats.get(owner) ?? new Set<string>();
      fields.add(name);
      floats.set(owner, fields);
    }
    return raw === nan ? NaN : value;
  });
  // A document nested past this runtime's stack has no document-order view; its lists and dicts stay untraced.
  try { link(parsed, pythonDocument(text)); } catch { /* untraced */ }
  return parsed;
}

function link(value: unknown, node: PythonNode): void {
  if (node.kind === 'dict' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    nodes.set(value, node);
    for (const [name, child] of node.entries) link((value as Record<string, unknown>)[name], child);
  } else if (node.kind === 'list' && Array.isArray(value)) {
    nodes.set(value, node);
    node.items.forEach((child, index) => link(value[index], child));
  }
}

/** Python list indexing accepts bool and int, including negative integers, with floats rejected. */
export function pythonIndex(owner: Readonly<Record<string, unknown>>, name: string): number | undefined {
  const value = owner[name];
  if (typeof value === 'boolean') return Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && !floats.get(owner)?.has(name) ? value : undefined;
}

export function pythonTruthy(value: unknown): boolean {
  if (typeof value === 'number') return value !== 0; // Python considers NaN true.
  if (Array.isArray(value)) return value.length !== 0;
  if (value !== null && typeof value === 'object') return Object.keys(value).length !== 0;
  return Boolean(value);
}

/**
 * What a consumer's `str()` makes of the JSON value at `owner[name]`: the text it sends (two candidates, with `dependent`,
 * where a list's or dict's `repr` depends on the consumer's Unicode version), and the value as the file writes it.
 * Undefined for `None` or an absent member; `untraced` where the document has no document-order view.
 */
export function pythonJsonSent(owner: object, name: string):
  Readonly<{ texts: readonly string[]; written: string; dependent: boolean }> | 'untraced' | undefined {
  if (!Object.hasOwn(owner, name)) return undefined;
  const parent = nodes.get(owner);
  const node = parent?.kind === 'dict' ? parent.entries.get(name) : parent?.kind === 'list' ? parent.items[Number(name)] : undefined;
  if (node === undefined) return 'untraced';
  if (node.kind === 'constant' && node.text === 'None') return undefined;
  return { ...pythonStr(node), written: node.raw };
}
