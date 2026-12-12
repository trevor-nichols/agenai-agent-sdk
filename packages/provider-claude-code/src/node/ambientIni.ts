// ------------------------------------------------------------------------------------------------
//                ambientIni.ts - AWS's shared config and credentials files, parsed as Claude Code's AWS SDK parses them
// ------------------------------------------------------------------------------------------------
// A port of the ini parser and file merge Claude Code bundles (`@smithy/shared-ini-file-loader`, pinned
// by tests/support/releases/2.1.328/ambient-stores.json): a comment starts at `;` or `#` at a line's start
// or after whitespace; `[profile NAME]`, `[sso-session NAME]` and `[services NAME]` are typed sections,
// any other two-word section is ignored, and a bare `[NAME]` is itself; a key line needs an `=` past its
// first character; an empty value opens a sub-section that the next unindented line closes; a later key
// wins. A `__proto__` section fails the whole file, which the SDK then reads as empty. The config file
// keeps only typed sections (its `profile ` prefix dropped, `[default]` kept, `[profile default]` over
// it); the credentials file keeps every section by its name; a profile in both takes the credentials
// file's keys over the config file's.

export type AwsProfile = Readonly<Record<string, string>>;
export type AwsProfiles = Readonly<Record<string, AwsProfile>>;

const SECTION_TYPES = ['profile', 'sso-session', 'services'];
const TYPED = /^([\w-]+)\s(["'])?([\w\-@+.%:/]+)\2$/u;
const BLOCKED = ['__proto__', 'profile __proto__'];

/** A name the SDK's plain-object maps resolve to an inherited member, never to a section it parsed. */
const inherited = (name: string) => name in Object.prototype;

/** One file, as `parseIni` reads it; undefined when the SDK's parser throws (it then uses an empty file). */
export function parseAwsIni(text: string): AwsProfiles | undefined {
  const map: Record<string, Record<string, string>> = Object.create(null) as Record<string, Record<string, string>>;
  let section: string | undefined;
  let subsection: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.split(/(?:^|\s)[;#]/u)[0]!.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      [section, subsection] = [undefined, undefined];
      const name = trimmed.slice(1, -1);
      const typed = TYPED.exec(name);
      if (!typed) section = name;
      else if (SECTION_TYPES.includes(typed[1]!)) section = `${typed[1]}.${typed[3]}`;
      if (BLOCKED.includes(name)) return undefined;
      continue;
    }
    if (!section) continue;
    const equals = trimmed.indexOf('=');
    if (equals <= 0) continue;
    const [key, value] = [trimmed.slice(0, equals).trim(), trimmed.slice(equals + 1).trim()];
    if (value === '') {
      subsection = key;
      continue;
    }
    if (subsection && line.trimStart() === line) subsection = undefined;
    const name = subsection ? `${subsection}.${key}` : key;
    if (inherited(section) || name === '__proto__') continue;
    (map[section] ??= {})[name] = value;
  }
  return map;
}

/** The config file's profiles, as `loadSharedConfigFiles` keeps them. */
export function awsConfigProfiles(parsed: AwsProfiles): AwsProfiles {
  const profiles: Record<string, AwsProfile> = parsed.default ? { default: parsed.default } : {};
  for (const [key, value] of Object.entries(parsed)) {
    const dot = key.indexOf('.');
    const type = dot < 0 ? undefined : key.slice(0, dot);
    if (!type || !SECTION_TYPES.includes(type)) continue;
    const name = type === 'profile' ? key.slice(dot + 1) : key;
    if (!inherited(name)) profiles[name] = value;
  }
  return profiles;
}

/** Every profile the SDK resolves a name against (`parseKnownFiles`): the config file's, with the credentials file's keys over them. */
export function awsKnownProfiles(config: AwsProfiles, credentials: AwsProfiles): AwsProfiles {
  const merged: Record<string, AwsProfile> = {};
  for (const file of [config, credentials]) {
    for (const [name, profile] of Object.entries(file)) merged[name] = { ...merged[name], ...profile };
  }
  return merged;
}
