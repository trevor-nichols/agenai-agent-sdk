import { pythonRstrip, pythonStrip, pythonUniversalNewlines } from './pythonStrings.js';

/** RawConfigParser defaults: strict, two delimiters, full-line comments, empty lines in values. */
export function parsePythonProperties(text: string): ((section: string, name: string) => string | undefined) | undefined {
  const defaults = new Map<string, string[]>();
  const sections = new Map([['DEFAULT', defaults]]);
  let options: Map<string, string[]> | undefined;
  let value: string[] | undefined;
  let indent = 0;

  for (const raw of pythonUniversalNewlines(text).split('\n')) {
    const { text: line, start } = pythonStrip(raw);
    if (line.startsWith('#') || line.startsWith(';')) continue;
    if (line === '') { value?.push(''); continue; }
    if (value !== undefined && start > indent) { value.push(line); continue; }
    value = undefined;
    indent = start;
    // Python's dot includes every Unicode line separator other than LF.
    const header = /^\[(.+)\]/su.exec(line);
    if (header !== null) {
      const name = header[1]!;
      if (name !== 'DEFAULT' && sections.has(name)) return undefined;
      options = name === 'DEFAULT' ? defaults : new Map();
      sections.set(name, options);
      continue;
    }
    const delimiter = line.search(/[=:]/u);
    if (options === undefined || delimiter <= 0) return undefined;
    const name = pythonStrip(line.slice(0, delimiter)).text.toLowerCase();
    if (options.has(name)) return undefined;
    value = [pythonStrip(line.slice(delimiter + 1)).text];
    options.set(name, value);
  }

  return (section, name) => {
    const options = sections.get(section);
    if (options === undefined) return undefined;
    const lines = options.get(name.toLowerCase()) ?? defaults.get(name.toLowerCase());
    // _join_multiline_values: a value whose first line is empty keeps the line feed before its continuation.
    return lines === undefined ? undefined : pythonRstrip(lines.join('\n'));
  };
}
