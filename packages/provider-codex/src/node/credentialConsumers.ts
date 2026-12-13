import type { CodexCredentialSourceKey } from './credentialSources.js';

type Spelling = 'parsed' | 'rust-trim' | 'python-strip';
type Consumer = Readonly<{ spelling: Spelling; evidence: string }>;

/**
 * Parser boundaries checked against the frozen native sources and binaries' archived disassembly.
 * Scalar/byte positions below are translated to UTF-16 only for projection into JavaScript strings.
 */
export const CODEX_RUST_CREDENTIAL_READERS = {
  dotenv: {
    syntax: 'State scanner, no regex dot. LF/CRLF physical lines and quoted continuations. Rust White_Space at line and assignment boundaries, space/tab inside unquoted values.',
    rejection: 'Strict UTF-8 per physical line. Invalid lines and empty/malformed assignment names do not produce values.',
    spelling: 'Single quote is literal. Double-quoted and unquoted escapes and variable substitution have their own states. Scanner advances over Unicode scalars.',
    evidence: 'Codex Cargo.lock (dotenvy 0.15.7); dotenvy eval_end_state and parse_line, disassembled from the Codex 0.163.0 darwin-arm64 binary.',
  },
  toml: {
    syntax: 'No regex dot or Unicode syntax whitespace. ASCII space/tab in assignments. LF/CRLF in multiline strings, normalized to LF.',
    rejection: 'Strict UTF-8 and whole-document syntax and table validation. Bare names are ASCII and nonempty, quoted names may be empty. Duplicate keys and tables, out-of-range scalars and invalid escapes fail.',
    spelling: 'Basic strings process escapes. Multiline basic also removes escaped newline and following syntax whitespace. Literal strings keep backslashes. Unicode escapes decode to scalars, with two UTF-16 units for astral scalars.',
    evidence: 'Codex exec-server/src/environment_toml.rs (auth_bearer_token: Option<RedactedString>; toml::from_str on the whole file) and Cargo.lock (toml 0.9.11+spec-1.1.0); a literal comparison of a decoded multiline literal string.',
  },
  awsProfile: {
    syntax: 'Line-oriented INI uses LF/CRLF. Assignment trim uses ASCII space/tab and property folding is ASCII-only. Unicode whitespace does not stand in for either trim byte.',
    rejection: 'Strict UTF-8 at profile file read. Only parsed, named credential properties are selected.',
    spelling: 'Quotes and backslashes in assignment values stay literal. Native bytes and ASCII case folding retain non-ASCII scalars.',
    evidence: 'aws-config 1.8.12 src/profile/parser.rs:8; aws-runtime 1.5.17 disassembled from the Codex 0.163.0 darwin-arm64 binary at 0x1001a4778, 0x1001a4794 and 0x1001a4920–0x1001a4930.',
  },
  awsWebIdentity: {
    syntax: 'No regex, line delimiter, or trim. The entire file goes to String::from_utf8.',
    rejection: 'Malformed UTF-8 is rejected. The file is a scalar token and has no member name.',
    spelling: 'No escapes. Rust consumes UTF-8 bytes and all Unicode scalars retain their original text.',
    evidence: 'aws-config 1.8.12 src/web_identity_token.rs:264–267.',
  },
  otlp: {
    syntax: 'Comma-separated list and the first equals sign. Rust White_Space trims each pair, name, and the candidate value. LF/CRLF/CR are whitespace at those boundaries.',
    rejection: 'Empty names and values are discarded. Percent bytes decode as strict UTF-8. On failure the value retains its original right-hand side after pair trimming.',
    spelling: 'A percent escape is two Rust chars read as a radix-16 byte. Plus is literal outside an escape. Unicode scalar/byte spans map to UTF-16 for authored forms.',
    evidence: 'opentelemetry-otlp 0.31.0 src/exporter/mod.rs:320–367 and src/exporter/http/mod.rs:487–490.',
  },
  http: {
    syntax: 'No regex dot, whitespace trim or line continuation in HeaderValue. HTAB is legal. All other C0 characters and DEL, including CR/LF, are invalid.',
    rejection: 'HeaderName accepts nonempty ASCII token names. HeaderValue accepts octets, including obs-text. A non-UTF-8 byte sequence does not become a Unicode replacement-character credential.',
    spelling: 'No escapes. Validation is over bytes. Non-ASCII UTF-8 emits obs-text bytes.',
    evidence: 'Codex model-provider-info/src/lib.rs (HeaderName::try_from and HeaderValue::try_from on configured headers), opentelemetry-otlp 0.31.0 src/exporter/http/mod.rs:487–490, and aws-config 1.8.12 src/ecs.rs:115 (http HeaderValue).',
  },
} as const;

/** The native consumers shared by the 0.167.2 and 0.172.0 source censuses unless noted. */
const readers = {
  application: { spelling: 'rust-trim', evidence: 'Provider options and local PEM conversion. Their unpadded spelling is protected as well.' },
  environment: { spelling: 'rust-trim', evidence: 'Codex auth, model-provider-info and named native/library variables in ambientSweep.json. The sites share a source key and include consumers without a verified trim rule, so retain raw and trimmed.' },
  dotenv: { spelling: 'rust-trim', evidence: 'codex-rs/arg0/src/lib.rs delegates to dotenvy 0.15.7 iter.rs and parse.rs. The parser uses Rust White_Space at line and assignment boundaries, then quote/escape/substitution rules and space/tab inside unquoted values. Downstream variable consumers can also trim.' },
  toml: { spelling: 'rust-trim', evidence: 'Codex config/src/types.rs and exec-server/src/environment_toml.rs use TOML/Serde. TOML uses space/tab outside fields and keeps decoded string contents. Downstream string use can vary, so retain raw and trimmed.' },
  command: { spelling: 'rust-trim', evidence: 'Codex resolves TOML command arguments into process args. gateway_oauth.credential_export starts in 0.172.0. Downstream command semantics depend on the executable, so retain raw and trimmed.' },
  http: { spelling: 'rust-trim', evidence: 'Codex model-provider-info/src/lib.rs and rmcp-client/src/oauth.rs send HTTP headers. A site may take a raw value or a trimmed env value. The receiver may also strip HTTP whitespace.' },
  url: { spelling: 'rust-trim', evidence: 'Codex model-provider and exec-server URL readers and reqwest proxy path. Parse the URL and its escapes before credential classification. Retain raw component and trimmed spelling where the downstream auth consumer is unknown.' },
  otlp: { spelling: 'rust-trim', evidence: 'opentelemetry-otlp 0.31.0 exporter/mod.rs parse_header_key_value_string trims before percent decoding (0.172.0 adds exporter env sources). A malformed escape retains the untrimmed right-hand side of the trimmed pair. Invalid HTTP names and values are discarded.' },
  codexJson: { spelling: 'rust-trim', evidence: 'Codex login auth/storage.rs and oauth_session_storage.rs use Serde JSON and exact field names. Some downstream Codex auth code trims and others pass the string intact, so retain both.' },
  pluginJson: { spelling: 'rust-trim', evidence: 'Codex and Agent Plugin JSON MCP definitions in ambientTrace.json and plugin schema. The decoded fields reach MCP env or HTTP consumers, so retain raw and trimmed.' },
  pem: { spelling: 'parsed', evidence: 'rustls PEM and google-auth transport/_mtls_helper.py _KEY_REGEX select private key blocks. Each decoded/derived PEM block has its own spelling.' },
  workload: { spelling: 'rust-trim', evidence: 'Codex login/src/auth/workload_identity.rs and Azure token-file route in the release census. The Azure trim path was not verified from exact dependency source. The file value defines admission and readings.' },
  awsProfile: { spelling: 'parsed', evidence: 'aws-config 1.8.12 profile/parser.rs delegates to aws-runtime 1.5.17 env_config/parse.rs. AWS Runtime 1.5.17 bundle code trims U+0020/U+0009 around both sides of = and lowercases ASCII A–Z bytes.' },
  awsToken: { spelling: 'parsed', evidence: 'aws-config 1.8.12 web_identity_token.rs load_credentials decodes the complete UTF-8 file, and ecs.rs uses the complete file bytes as an HTTP header value.' },
  awsJson: { spelling: 'rust-trim', evidence: 'aws-config 1.8.12 sso/token.rs and login.rs load specific cache formats. Downstream trim of all token types was not verified, so retain raw and trimmed.' },
  googleJson: { spelling: 'rust-trim', evidence: 'google-auth _default.py and pluggable.py select exact JSON keys. Downstream handling of every account and executable token is not verified, so retain raw and trimmed.' },
  googleSubject: { spelling: 'parsed', evidence: 'google-auth 2.62.0 (gcloud core 2026.11.21), 2.62.1 and 2.63.1 identity_pool.py _FileSupplier opens UTF-8 text with universal newlines. _parse_token_data returns the complete text or the exact selected JSON string. credentialPythonReference.py mirrors archived identity_pool.py:106–110 and 236–256.' },
  gcloudProperties: { spelling: 'parsed', evidence: 'gcloud named configs and installation properties use Python RawConfigParser. _read/optionxform strip Python whitespace per line, join continuations and lowercase option names. Section names retain case and can contain U+2028 and U+2029. Invalid input discards the file.' },
  gcloudToken: { spelling: 'python-strip', evidence: 'gcloud auth/access_token_file (release ambient census). The exact external CLI token-file trim path was not available, so retain raw, the trimmed reading, and the Python-stripped reading.' },
} as const satisfies Record<string, Consumer>;

const sourceConsumers = {
  application: 'application', decryptedKey: 'pem',
  nativeVariable: 'environment', libraryVariable: 'environment', designatedVariable: 'environment',
  dotenvAssignment: 'dotenv', dotenvConstituent: 'dotenv', dotenvPercentConstituent: 'dotenv',
  proxyPassword: 'url', proxyBasic: 'url', oauthBasic: 'http', publicUrlPart: 'url', otlpList: 'otlp',
  mcpEnvironmentHeader: 'http', modelEnvironmentHeader: 'http', forwardedVariable: 'environment',
  modelBearer: 'toml', messageBoardBearer: 'toml', mcpClientSecret: 'toml', enterpriseClientSecret: 'toml',
  mcpLiteral: 'http', processEnvironment: 'toml', redactedMap: 'http', managedHeader: 'http', modelQueryParameter: 'toml',
  redactedArgument: 'command', catalogUrl: 'url', oauthUrl: 'url', catalogPassword: 'url', catalogQuery: 'url',
  pluginClientSecret: 'pluginJson', pluginLiteral: 'pluginJson', pluginEnvironment: 'pluginJson',
  environmentsBearer: 'toml', environmentsMap: 'toml', environmentsUrl: 'url', environmentsPassword: 'url',
  authStore: 'codexJson', identityClaims: 'codexJson', oauthStore: 'codexJson', gatewayStore: 'codexJson',
  otlpPrivateKey: 'pem', azureFederatedToken: 'workload', openaiIdentityToken: 'workload',
  awsProfile: 'awsProfile', awsTokenFile: 'awsToken', awsSsoCache: 'awsJson', awsLoginCache: 'awsJson',
  googleAccount: 'googleJson', googleSubjectText: 'googleSubject', googleSubjectJson: 'googleSubject',
  googleExecutable: 'googleJson', googleHeader: 'http', googlePrivateKey: 'pem', gcloudProxy: 'gcloudProperties',
  gcloudAccessToken: 'gcloudToken',
} as const satisfies Record<CodexCredentialSourceKey, keyof typeof readers>;

export const codexCredentialConsumer = (key: CodexCredentialSourceKey): Consumer => readers[sourceConsumers[key]];
