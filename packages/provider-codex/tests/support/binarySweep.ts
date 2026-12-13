// ------------------------------------------------------------------------------------------------
//                binarySweep.ts - Every environment variable name and file path the Codex binary names, found mechanically - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * Rust keeps string literals back to back without separators, so a name can run into the next literal. A run is
 * split into names the binary also holds on their own, else where a name of a known family begins after a character
 * that cannot end one inside it.
 */
const FAMILIES = ['AWS_', 'CODEX_', 'OPENAI_', 'GOOGLE_', 'AZURE_', 'GITHUB_', 'GH_', 'HTTP_', 'HTTPS_', 'ALL_', 'NO_', 'SSL_', 'XDG_', 'RUST_', 'NODE_', 'NPM_',
  'GIT_', 'SSH_', 'TERM_', 'ZELLIJ_', 'TMUX', 'KITTY_', 'WT_', 'WEZTERM_', 'VSCODE_', 'ALACRITTY_', 'LC_', 'CARGO_', 'REQUESTS_', 'CURL_', 'BUNDLE_', 'YARN_',
  'ELECTRON_', 'SECRET_', 'ACTIONS_', 'CI_', 'OTEL_', 'MCP_', 'SANDBOX_', 'DISPLAY', 'WAYLAND_', 'DBUS_', 'TMPDIR', 'TERMUX_', 'PYTHON', 'VIRTUAL_ENV', 'CONDA_'];

function splitRun(run: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let index = 1; index < run.length; index += 1) {
    const before = run[index - 1]!;
    if (before === '_' || /\d/u.test(before)) continue;
    if (FAMILIES.some((family) => run.startsWith(family, index) && index + family.length < run.length)) {
      parts.push(run.slice(start, index));
      start = index;
    }
  }
  parts.push(run.slice(start));
  return parts;
}

const NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u;
const LOWER_NAME = /^(?:[a-z]+_proxy|npm_config_[a-z0-9_]+)$/u;
/** Variables of one word that the binary reads beside its other environment names. */
const ONE_WORD = ['HOME', 'PATH', 'SHELL', 'USER', 'LOGNAME', 'TMPDIR', 'TERM', 'LANG', 'PWD', 'EDITOR', 'VISUAL', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'DISPLAY', 'TMUX', 'CI'];

/** A run split into names the binary also holds on their own, longest first; undefined when it cannot be. */
function segment(run: string, clean: ReadonlySet<string>): string[] | undefined {
  const best: (string[] | undefined)[] = [[]];
  for (let end = 1; end <= run.length; end += 1) {
    for (let start = Math.max(0, end - 64); start < end; start += 1) {
      const previous = best[start];
      const piece = run.slice(start, end);
      if (previous && clean.has(piece) && (!best[end] || previous.length + 1 < best[end]!.length)) best[end] = [...previous, piece];
    }
  }
  return best[run.length];
}

/** Every environment-variable-shaped name in `binary`, sorted. */
export function sweepVariableNames(binary: string): readonly string[] {
  const clean = new Set<string>();
  for (const match of binary.matchAll(/(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]{2,}(?![A-Za-z0-9_])/gu)) clean.add(match[0]);
  const names = new Set<string>();
  for (const match of binary.matchAll(/(?<![A-Z0-9_])[A-Z][A-Z0-9_]{2,}/gu)) {
    const run = match[0];
    // Before a lowercase letter the last capital may open the next literal's word (`KEYNot`) or end the name
    // (`DIRECTORYaccessToken`), so both readings are kept.
    const readings = /[a-z]/u.test(binary[match.index + run.length] ?? '') ? [run, run.slice(0, -1)] : [run];
    for (const reading of readings) {
      for (const part of segment(reading, clean) ?? splitRun(reading)) if (part.length >= 4 && part.length <= 64 && NAME.test(part)) names.add(part);
    }
  }
  for (const match of binary.matchAll(/(?<![A-Za-z0-9_])[a-z][a-z0-9_]{3,}/gu)) if (LOWER_NAME.test(match[0])) names.add(match[0]);
  for (const word of ONE_WORD) if (new RegExp(`(?<![A-Za-z0-9_])${word}(?![a-z0-9_])`, 'u').test(binary)) names.add(word);
  return [...names].sort();
}

/** A file or directory the binary names: a dotted name, a path of them, or a name with a store's extension. */
const PATH = /(?<![A-Za-z0-9._~/-])(?:~\/|\/)?(?:[A-Za-z0-9_-]+\/|\.[A-Za-z0-9_-]+\/)*(?:\.[a-z][A-Za-z0-9_.-]*|[A-Za-z0-9_-]+\.(?:json|jsonl|toml|yaml|yml|ini|conf|cfg|pem|crt|key|p12|pfx|sqlite|db|lock|netrc|npmrc))(?![A-Za-z0-9_-])/gu;
/** Source locations of panics, URLs and media types are not paths Codex reads. */
const NOT_READ = /\.rs$|\/rustc\/|\.cargo\/|registry\/src|^\/Users\/runner|^\/home\/runner|^application\/|^text\/|^image\/|^\.\.?$|^\.[0-9]/u;

/**
 * A path from the home (`~/.aws/config`) or a dotted name or directory (`.credentials.json`, `.aws/sso/cache`), which
 * may follow the previous literal's letters directly.
 */
const DOTTED_PATH = /(?<![._~/-])(?:~\/[A-Za-z0-9._-]+|\.[a-z][A-Za-z0-9_-]*\/[A-Za-z0-9._-]+|\.[a-z][A-Za-z0-9_.-]*\.(?:json|jsonl|toml|yaml|yml|ini|pem|key|sqlite|db))(?:\/[A-Za-z0-9._-]+)*/gu;
/** Codex's secret files follow their directory's name, or one another after it (`secretslocal.agecodex_auth.age`). */
const SECRET_FILE = /(?<=secrets\/?(?:[a-z][a-z_]*\.age)*)[a-z][a-z_]*\.(?:age|json)/gu;
/** A store's name can follow a variable name's capitals directly (`IDENTITY_TOKEN_FILEenvironments.toml`). */
const AFTER_CAPITALS = /(?<=[A-Z])[a-z][a-z0-9_-]*\.(?:json|toml|yaml|yml)/gu;
/** An absolute or home path whose last name is a credential's, whatever its extension (`/var/run/secrets/…/token`). */
const CREDENTIAL_PATH = /(?<![A-Za-z0-9._~/-])~?\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]*(?:token|secret|credential|passw|\.key)[A-Za-z0-9_.-]*(?![A-Za-z0-9_-])/giu;
/** A path runs into the next literal where a lowercase letter meets a capital (`.jsonMCP_OAUTH`). */
const cut = (path: string) => path.replace(/(?<=[a-z])[A-Z].*$/u, '');
/** Or after a store's extension, where the next file or word begins (`plugin.json.claude-plugin/plugin.jsonevent`). */
const AFTER_EXTENSION = /(?<=\.(?:jsonl|json|toml|yaml|yml))(?=[.a-z])(?!l(?![a-z]))/u;

/** Every file or directory name the binary names, sorted. */
export function sweepPaths(binary: string): readonly string[] {
  const paths = new Set<string>();
  for (const match of [...binary.matchAll(PATH), ...binary.matchAll(DOTTED_PATH), ...binary.matchAll(SECRET_FILE), ...binary.matchAll(AFTER_CAPITALS), ...binary.matchAll(CREDENTIAL_PATH)]) {
    const before = binary.slice(Math.max(0, match.index - 3), match.index);
    if (before.endsWith('://')) continue;
    for (const path of cut(match[0]).split(AFTER_EXTENSION)) {
      if (/[./]/u.test(path) && !NOT_READ.test(path) && path.length >= 4) paths.add(path);
    }
  }
  return [...paths].sort();
}
