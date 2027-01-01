// ------------------------------------------------------------------------------------------------
//                help.ts - Scope Grok option evidence to installed declarations and their value lists
// ------------------------------------------------------------------------------------------------

interface Option {
  readonly declaration: string;
  readonly block: string;
}

/** Clap aligns long names, including rows with a short alias. Ignore nested examples and
 * withhold ambiguous options, including duplicate declarations with a different syntax. */
export function grokBuildOptions(help: string, probedSwitch?: string) {
  const lines = help.split(/\r?\n/u);
  const headings = lines.flatMap((line, index) => /^[A-Za-z][\w -]*:[ \t]*$/u.test(line) ? [index] : []);
  const sections = headings.filter(index => lines[index]!.trim() === 'Options:');
  if (headings.length && sections.length !== 1) return new Map<string, Option>();
  const start = sections[0] ?? -1;
  const rows = lines.slice(start + 1, headings.find(index => index > start));
  let column = Infinity;
  const declarations = rows.flatMap((line, index) => {
    const match = /^([ \t]*(?:-[\w?],[ \t]*)?)(--[\w-]+)/u.exec(line);
    if (!match) return [];
    const indent = match[1]!.length;
    column = Math.min(column, indent);
    return [{ name: match[2]!, indent, index, declaration: line.slice(indent).trimEnd().replace(/[ \t]+/gu, ' ') }];
  });
  const options = new Map<string, Option>();
  // Count all spellings before deciding which rows can confer eligibility. An unfamiliar
  // layout may withhold an option, but must never turn conflicting syntax into a grant.
  const counts = new Map<string, number>();
  for (const { name } of declarations) counts.set(name, (counts.get(name) ?? 0) + 1);
  const aligned = new Map(declarations.filter(entry => entry.indent === column).map(entry => [entry.index, entry]));
  const boundaries = rows.flatMap((line, index) => {
    const short = /^([ \t]*)-[\w?](?:,|[ \t]|$)/u.exec(line);
    return aligned.has(index) || (short && short[1]!.length <= column) ? [index] : [];
  });
  for (const [offset, index] of boundaries.entries()) {
    const entry = aligned.get(index);
    if (!entry || counts.get(entry.name) !== 1) continue;
    const { name, declaration } = entry;
    const description = rows.slice(index + 1, boundaries[offset + 1]).join('\n');
    // Never use a list below an ambiguous declaration as positive evidence for a mode.
    // For tool/rule names a list can only narrow an otherwise eligible option.
    if (name === '--permission-mode' && /^[ \t]*-/mu.test(description)) continue;
    options.set(name, { declaration, block: declaration + '\n' + description });
  }
  // A switch already accepted on this invocation may be hidden. If declared,
  // do not confuse an ambiguous, unaligned or value-taking row with omission.
  if (probedSwitch && counts.has(probedSwitch)) {
    const option = options.get(probedSwitch);
    if (option?.declaration !== probedSwitch || listedGrokBuildValues(option.block) !== undefined
      || /\n[ \t]*[<[=]/u.test(option.block)) options.clear();
  }
  return options;
}

export function listedGrokBuildValues(block: string): readonly string[] | undefined {
  const markers = block.match(/possible\s+values?\b/giu);
  if (!markers) return undefined;
  const list = /\[possible values:\s*([^\]]+)\]/u.exec(block);
  if (markers.length !== 1 || !list) return [];
  const values = list[1]!.split(',').map(name => name.trim());
  if (values.some(name => !/^[\w-]+$/u.test(name)) || new Set(values).size !== values.length) return [];
  return values;
}
