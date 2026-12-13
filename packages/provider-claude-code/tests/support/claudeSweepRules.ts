// ------------------------------------------------------------------------------------------------
//                claudeSweepRules.ts - How the sweep classifies a variable or a path, by rule (census sweep)
// ------------------------------------------------------------------------------------------------
// Each rule names a class, the evidence for it, and a test over a name; tests/support/releases/2.1.328/
// ambient-sweep.json classifies by hand, with its evidence, every name no rule settles. A rule never
// settles a name that could hold or locate a credential by its shape alone: those are the hand-classified
// ones, and the census stores that read them. No rule settles a wildcard (a name holding `*`).

export interface ClaudeCodeSweepRule {
  readonly id: string;
  readonly class: string;
  readonly evidence: string;
  readonly test: (name: string) => boolean;
}

/** A term of a name that may hold or carry a credential (`HEADERS`: a header map, which may carry a bearer). */
const CREDENTIAL = /KEY|TOKEN|SECRET|PASS|PWD|CRED|COOKIE|SIGNATURE|JWT|BEARER|DSN|AUTH|CERT|PRIVATE|IDENTITY|OAUTH|LOGIN|SESSION|HEADERS?/iu;
const LOCATION = /(?:^|_)(?:FILE|PATH|DIR|DIRECTORY|URI|URL|HOME|CONFIG|DESCRIPTOR|FD|SOCKET|SOCK|ENDPOINT|PROFILE|CACHE|LOCATION|ROOT|STORE|PROXY|BASE|HOSTS?)(?:_|$)/iu;
const NUMBER = /(?:_MS|_S|_TTL|_TTL_MS|_TTL_S|_TIMEOUT|_TIMEOUT_MS|_PORT|_COUNT|_LIMIT|_THRESHOLD|_TOKENS|_SIZE|_PCT|_PAGES|_PAGES_PER_[A-Z]+|_STRIKES|_MAX_STALE_S|_BUDGET|_TURN|_WAIT_MS|_GRACE_MS|_IDLE_MS)$|^MAX_|_MAX_[A-Z_]*TOKENS$/u;
const SWITCH = /^(?:CLAUDE_CODE_|CCR_|CLAUDE_|AZURE_IDENTITY_|AWS_USE_)?(?:DISABLE|ENABLE|SKIP|USE|FORCE|SIMULATE|RESTRICT|HAS|KICK|NORMALIZE|PIN|RELAUNCH|SHOW|PLAIN)_|_(?:DISABLED|ENABLED|ON_[A-Z_]+|FIX|WARNING|PROBE|WATCH(?:_EVENTS)?|VERIFY|EVICT|REMINDER(?:_[A-Z_]+)?|ATTACHMENT|SEND_CERTIFICATE_CHAIN|DISABLE_[A-Z_]+|PREFETCH|STARTUP|MULTI_FILE|BY_PATH|USE_ZIP_CACHE|DIR_WATCH|MODE|LIMITS_DISABLED|LOCAL_ONLY|IS_EGRESS_BOUNDARY|RESOLVES_HOSTS|NO_STABLE_PATH|STABLE_PATH|ASK_AT_START|RUNS_API_KEY_HELPER)$/u;

export const CLAUDE_CODE_VARIABLE_RULES: readonly ClaudeCodeSweepRule[] = [
  { id: 'plain', class: 'configuration', evidence: 'its name holds no credential or location term; where Claude expands it, the name rule judges its value (credentialVariables.ts)',
    test: (name) => !CREDENTIAL.test(name) && !LOCATION.test(name) },
  { id: 'number', class: 'configuration', evidence: 'a number Claude reads (a duration, a size, a count, a port, a token budget): never a credential',
    test: (name) => NUMBER.test(name) },
  { id: 'switch', class: 'configuration', evidence: 'an on/off switch or a mode Claude reads: never a credential', test: (name) => SWITCH.test(name) },
  { id: 'endpoint', class: 'endpoint', evidence: 'a URL whose userinfo or query Claude or a bundled library sends (a base URL, a proxy, a credential endpoint): a password or credential query in it is learned by the literal URL rule (environment.ts); one that sends neither is classified by hand',
    test: (name) => /(?:_URL|_URI|_ENDPOINT|_BASE|_API_BASE|_APPS_BASE|_CONSOLE_BASE|_AUTHORITY_HOST|_PROXY)$|_proxy$/u.test(name) },
];

/** Paths that are not files: a DNS suffix, a protobuf name, a code fragment. */
export const CLAUDE_CODE_PATH_RULES: readonly ClaudeCodeSweepRule[] = [
  { id: 'extension', class: 'not_a_store', evidence: 'a file extension', test: (path) => /^\.[A-Za-z0-9]{1,10}$/u.test(path) || /^\.(?:d|generated|min|bundle)\.[a-z]+$|^\.d\.json\.ts$/u.test(path) },
  { id: 'domain', class: 'not_a_store', evidence: 'a DNS suffix Claude matches hosts against', test: (path) => !path.includes('/')
    && /^\.(?:[a-z0-9-]+\.)*(?:com|net|org|io|ai|dev|me|site|host|local|testing|box|co|gd|direct|arpa|internal|localdomain|localhost|st|xip\.io|nip\.io|sslip\.io|ts\.net)$/u.test(path)
    && path.split('.').length > 2 },
  { id: 'protobuf', class: 'not_a_store', evidence: 'a protobuf type name', test: (path) => path.startsWith('.google.protobuf') },
  { id: 'fragment', class: 'not_a_store', evidence: 'a fragment of code or text, not a path', test: (path) => /\.\.|^\.[A-Za-z]*\.$|^\.[^/]*-$|^\.[A-Z]+\.$|^\.[a-z]{2,3}\.$/u.test(path) || /^\.[A-Z.]+$/u.test(path) },
  { id: 'temporary', class: 'not_a_store', evidence: 'a suffix Claude gives a file it writes and renames (a temporary, a lock, a backup)', test: (path) => /\.(?:tmp|lock|superseded-|compact\.tmp)\.?$|\.tmp\.$|^\.(?:json|jsonl|txt|md|zip)\.(?:tmp|lock)/u.test(path) },
  { id: 'claude', class: 'claude', evidence: 'Claude Code\'s own configuration and state, under its configuration directory or a project\'s `.claude`: read by the provider\'s configuration readers where it holds configuration (configurationFiles.ts)',
    test: (path) => /(?:^|\/)\.claude(?:\/|$|\.json)|^~\/\.claude|^\/etc\/claude-code/u.test(path) },
  { id: 'system', class: 'not_a_store', evidence: 'a system path Claude inspects (the platform, its sandbox, a program), holding no credential of the user\'s',
    test: (path) => /^\/(?:proc|sys|dev|usr|System|Library|opt|bin|sbin|private|run|Applications|var\/(?:folders|db|log|lib|run|tmp|root|home|roothome|empty|lock))(?:\/|$)|^\/etc\/(?!claude-code)|^\/(?:etc|var|tmp|home)\/?$/u.test(path) },
];

/** A traced name that may hold a credential: only a hand group with its evidence classifies it, or a public CA certificate. */
export const CLAUDE_CODE_TRACE_SECRET_NAME = /credential|token|secret|password|auth|\.key(?:$|\.)/iu;

/** The public CA certificates TLS reads (named after their authority): in a certificate directory, or by name relative to one. */
export const CLAUDE_CODE_TRACE_CA_CERTIFICATE = /^(?:\/(?:etc\/(?:ssl|pki\/tls|pki\/ca-trust\/extracted\/pem|openssl)\/certs|usr\/share\/ca-certificates|System\/Library\/OpenSSL\/certs|var\/ssl\/certs)\/)?[^/<~][^/]*\.(?:pem|crt|\d+)$/u;

/** Paths the run-time trace sees (claudeTrace.ts) that are not stores: the system, the run itself, and Claude's own files. */
export const CLAUDE_CODE_TRACE_RULES: readonly ClaudeCodeSweepRule[] = [
  { id: 'system', class: 'not_a_store', evidence: 'the system Claude runs on: its libraries, certificates, name service, processes, devices and the shells and programs it looks up',
    test: (path) => /^\/(?:usr|lib|lib64|bin|sbin|proc|sys|dev|opt|System|var\/(?:ssl|lib|run|tmp))(?:\/|$)|^\/etc\/(?!claude-code(?:\/|$))|^\/(?:etc|\.dockerenv)$/u.test(path)
      // A certificate directory's entries, opened relative to it, and a stat of an open descriptor (an empty path).
      || /^(?:<n>|[^/<~])[^/]*\.(?:\d+|pem|crt)$|^mozilla$/u.test(path) || path === '' },
  { id: 'run', class: 'not_a_store', evidence: 'the traced run itself: the executable and the programs it looks for in its own directory (first on the launch\'s PATH), Node and the programs it finds beside Node, the SDK, and the trace\'s own MCP server and markers',
    test: (path) => /^<(?:claude|claude-directory|node|sdk)>(?:\/|$)/u.test(path) || /^<root>\/(?:server\.cjs|started|plugin-started)$/u.test(path) },
  { id: 'plugin', class: 'claude', evidence: 'the traced plugin\'s own files and its meta file: its MCP servers, hooks, LSP servers and monitors are read by the provider\'s configuration readers',
    test: (path) => /^<plugin>(?:\/|$)|^<root>\/plugin\.meta\.json$/u.test(path) },
  { id: 'memory', class: 'claude', evidence: 'the memory, rules, settings and MCP files Claude looks for in the project and each directory above it, and the git root it walks to',
    test: (path) => /(?:^|\/)(?:CLAUDE\.md|CLAUDE\.local\.md|AGENTS\.md|\.mcp\.json|HEAD|\.gitignore|\.ignore|\.rgignore|\.git(?:\/HEAD|\/info\/exclude)?|\.claude(?:\/[\w.-]+)*)$/u.test(path) },
  { id: 'walk', class: 'workspace', evidence: 'a directory on the walk from the project to the root of the file system', test: (path) => ['/', '/tmp', '<tmp>', '<above>', '<root>', '<project>', '~'].includes(path) },
  { id: 'state', class: 'claude', evidence: 'Claude Code\'s own state: its configuration directory, its cache and its temporary directories (its session sockets\' default `/tmp/cc-socks` or `/tmp/cc-socks-<uid>` included), and the managed configuration folder',
    test: (path) => /^~\/\.claude(?:\/|$)|^~\/\.cache\/claude-cli-nodejs\/|^\/tmp\/claude-<uid>(?:\/|$)|^\/tmp\/cc-socks(?:-<uid>)?$|^\/etc\/claude-code(?:\/|$)|^<root>\/tmp(?:\/(?:claude-<uid>|cc-socks)(?:\/|$)|$)/u.test(path) },
];
