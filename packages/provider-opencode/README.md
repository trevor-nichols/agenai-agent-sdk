# @agen-ai/provider-opencode

Runs the native [OpenCode](https://opencode.ai) harness through the AgenAI Agents SDK. The provider starts or attaches
to `opencode serve` and speaks to it over its HTTP API. OpenCode runs as shipped: its own tools, agents, plugins, MCP
servers, permissions, logins and self-updater stay exactly as OpenCode configures them. `0.5.0` is the native
design under this existing name; the published `0.4.14` package contains the earlier controlled implementation.
The provider uses OpenCode's 2.x HTTP API on macOS and Linux with Node.js 22 or newer.

| Entry | Use |
| --- | --- |
| `@agen-ai/provider-opencode` | `OPENCODE_PROVIDER_KEY`, `OPENCODE_PROVIDER_DESCRIPTION` (the provider's `ProviderDescription`), `createOpenCodeCapabilities` and the instance configuration types. |
| `@agen-ai/provider-opencode/node` | `createOpenCodeProviderDriver` and its options, limits and diagnostics. |
| `@agen-ai/provider-opencode/testing` | Recorded OpenCode 2.2.5 traffic and a scripted `opencode serve` for offline tests. |

The package includes sanitized OpenCode 2.2.5 HTTP traffic, its served OpenAPI document and native
messages used by the scripted server and adapter. OpenCode text is distributed under the MIT
license. See the [third-party notice](fixtures/NOTICE.md).

## Installing OpenCode

Install OpenCode with its own installer: `curl -fsSL https://opencode.ai/v2/install | bash`. The provider uses the
first executable `opencode` on the child's `PATH`, or `binaryPath` when you give one, and readiness is
`missing_executable` only when there is none. It reads the installed version at run time (`opencode --version` for
readiness, `GET /api/info` from each server) and runs any version; a version newer than the recorded release (2.2.5)
adds a readiness advisory. A `--version` that fails, times out after 10 seconds or prints no version leaves the
version unknown: readiness stays `ready` with the `opencode_version_unreported` advisory, and opening a session still
starts `opencode serve`, which alone decides whether OpenCode can run.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { createOpenCodeProviderDriver } from '@agen-ai/provider-opencode/node';

const host = await createAgentHost({
  drivers: [createOpenCodeProviderDriver()],
  instances: [{ providerKey: 'opencode', instanceId: 'opencode:main',
    driverConfiguration: { credentials: { providerEnv: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY! } } } }],
});
const session = await host.openSession({ instanceId: 'opencode:main', cwd: '/path/to/project' });
await session.run('Explain this repository');
```

## Authentication

OpenCode keeps every credential itself. Choose one route per instance with `credentials`:

- `{ providerEnv: { NAME: value } }` adds variables to the environment of the spawned `opencode serve`, under the names
  OpenCode reads: for example `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
  `GOOGLE_GENERATIVE_AI_API_KEY`, or `OPENCODE_API_KEY` for OpenCode Zen and Go. OpenCode's provider catalog
  (`opencode models`, <https://opencode.ai/docs/providers>) lists the names. Names are letters, digits and
  underscores; `HOME`, `PATH` and OpenCode's server-password variables are refused.
- `'harness-login'` (the default) uses the accounts OpenCode already has in its home, saved with `opencode auth login`
  or `/connect`.

## What masking covers

Each instance replaces learned credentials with `[REDACTED]` in the text it publishes. The guarantee covers string
credentials in fields the vendor documents, writes, or reads as secrets, when the provider can trace their source
and the value meets that source's admission rule. The same rule applies to hand-edited configuration in those formats.
Ordinary configuration such as client IDs, regions and file paths stays visible.

The provider protects the credential as the consumer reads it, as JSON writes it (a PEM's line breaks as `\n`, for
example), and in the authored and derived spellings described below. An encrypted private key (`ENCRYPTED PRIVATE KEY`,
or PEM's `Proc-Type: 4,ENCRYPTED`) is tried with each protected value of one line and at most 1,023 bytes as its
passphrase, its decrypted forms protected as soon as one opens it, however late that value arrives. The attempts run
off the event loop, once the reads in flight have learned their values, in rounds each bounded by OpenCode's request
timeout (`limits.requestTimeoutMs`, 10 seconds without it), one round at a time, each in a helper process the provider
stops at its bound or the instance's dispose (a key derivation cannot be interrupted inside a thread). The helper holds
nothing of the application's process open and ends with it, and a new round starts only once the last helper exited.
Under Electron (an editor's extension host) the helper runs as Node (`ELECTRON_RUN_AS_NODE`). A key is protected as the
attempt that opened it reports it, so a round its bound then cuts short keeps every key it opened, and a passphrase
counts as tried for a key only once it failed to open it; a key whose derivation outlasted a round goes to the back, so
the next round tries the others first.
A round new values start holds output while it runs; one that runs out is reported late (`opencode_credential_read_late`),
never cutting a read short or delaying OpenCode's work, and what it did not try is tried by a later round in the
background, never dropped, after a wait that grows while rounds try nothing new. A turn warns once
(`opencode_credential_keys_pending`) when it starts or ends with attempts pending, or when attempts begin while it runs.

### Environment and application credentials

- Declared `providerEnv` values at the eight-character floor.
- every value the application declares with the driver option `extraSecretValues`, on every route (an API key,
  OpenCode's own sign-in, an attached server), for configuration the provider cannot classify itself: a literal MCP
  server `environment` value or a request header written as a literal (see below). A declared value, like a
  `providerEnv` value, is protected whole, PEM text in it included, and also gives each private key it holds, alone
  and in the forms a tool converting it prints (PKCS#8, and PKCS#1 or SEC1): only a value the provider learns from a
  PEM file gives just its private keys (below);
- the variables OpenCode's own integration catalog names for signing in (the `env` methods `GET /api/integration`
  lists, such as `ANTHROPIC_API_KEY`), the variables a provider's `env` list in OpenCode's configuration names, and the variables of the AWS default
  credential chain OpenCode's Amazon Bedrock provider signs with (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN` and the container route's `AWS_CONTAINER_AUTHORIZATION_TOKEN`), as the environment OpenCode
  receives holds them, inherited ones included. Documented sign-in variables are admitted at any length. Inferred
  variables and the bundled libraries' ambient variables use the eight-character floor.
  The Linux 2.6.7 inventory includes `GEMINI_API_KEY`, `GOOGLE_API_KEY` and `DEEPGRAM_API_KEY`
  as direct sign-in variables at any length. The bundled terminal library's `OSC7577_TOKEN`
  uses the eight-character minimum. Integration-specific gateway keys still come from the
  native method catalog.

### Configuration fields

- the values of OpenCode's credential fields in its configuration (`OPENCODE_CONFIG_CONTENT`, and what
  `GET /api/config` reports), at any length, and what OpenCode substituted into them: in a provider's, model's or
  variant's settings, the fields OpenCode 2.2.5's own provider loaders read as credentials
  (`tests/support/settingCredentials.json`, checked against every settings destructuring in its binary, the helpers
  OpenAI's, Azure's, Venice's and Bedrock Mantle's loaders map their settings through included): `apiKey`, Anthropic's `authToken`, Google
  Vertex's `accessToken`, Amazon Bedrock's `bearerToken` and its `accessKeyId`, `secretAccessKey` and `sessionToken`
  (at the top level or under `credentials`), every value of OpenRouter's `api_keys` (sent as `X-Provider-API-Keys`),
  and a TLS key and passphrase; and an MCP server's OAuth client secret. Keys those loaders pass on unread (`token`,
  `clientSecret` on an openai-compatible provider) stay ordinary;
- what OpenCode substitutes for a reference (`{env:NAME}`, `{file:path}`) anywhere else in the files it loads, map keys
  included. `GET /api/config` names each file by its `path`; the provider reads each once and read-only (a regular file
  of at most 1 MiB, opened without blocking and within the read's deadline, so a FIFO or a mount that does not answer
  leaves it untraced rather than waiting, and the read did not finish: a content-free diagnostic, and the turn's
  `opencode_credential_read_late` warning). OpenCode 2.2.5 lists policy, integration, well-known, global, explicit,
  direct and project documents, then `OPENCODE_CONFIG_CONTENT`, then system and preference documents; the integration,
  well-known and inline documents have no path, and the report names no integration. So the inline document is the
  last one with no path, and only where `OPENCODE_CONFIG_CONTENT` is set and its text, substituted as below, parses to
  an object: otherwise OpenCode dropped it (a wrong-typed field does not), and that last document is another. Any
  other document with no path is untraced, and the values it reports under a credential-named header or variable, or
  in a documented credential field, are learned as reported.
  - For a server the provider starts, it evaluates every reference itself, as OpenCode 2.2.5's
    `ConfigVariable.substitute` does over each file's text: each `{env:NAME}` takes the value in the exact environment
    it gave OpenCode (empty when unset, never trimmed), verbatim; then each `{file:path}` outside a `//` line takes the
    file's text, trimmed and JSON-escaped (a missing file is empty, and a `{env:…}` inside a file's text stays text),
    read as OpenCode resolves it (relative to its file, or to the server's directory for `OPENCODE_CONFIG_CONTENT`; `~/`
    from OpenCode's `HOME`, untraced without one, since OpenCode then takes its account's home). If that text does not
    parse as JSONC, OpenCode substitutes again with each environment value JSON-escaped, so the value is the one the
    environment holds. If it parses, the parser decodes the escapes in a value (`\t`, `\n`, `\\`, `\/`, `\"`,
    `\uXXXX`): `pa\tss` becomes `pa`, a tab, `ss`. The provider protects both forms, and a value that decodes only with
    the text around it (a trailing backslash, a raw quote) is untraced. The provider parses the substituted text and
    traces the bytes each edit contributes to an accepted string. A file's contents can supply one component of a
    credential, including when another substitution writes the field and its opening quote. Values used only to
    select the file stay visible. The provider starts the same evaluation for inline configuration during process
    startup. Inline configuration without references can supply credentials immediately. Pending file reads hold
    publication within the configured wait. The launched process's report identifies effective fields and pairs
    MCP client members. A file it could not read, and anything nested more than 16 levels deep, is untraced.
  - For an attached server, whose environment the provider cannot know, it reads what OpenCode substituted off the
    report, but only at the very position the reference is written. A reference in a section the report renames or
    reshapes, one in a map key, and one the report does not resolve there are untraced, so protection is incomplete:
    with 2.2.5 that holds for most sections but formatters', LSPs' and top-level fields. When several references in one
    string split the reported value more than one way (`{env:DB_PASSWORD}@{env:DB_HOST}` with an `@` in the password,
    or `{env:GH_TOKEN}{env:USER}`), the provider anchors the report to literal text shared by every alignment.
    Each ambiguous span between those anchors is untraced and is protected if any of its references carries a credential.
    An authored query that is byte-identical across the alignments keeps its configured origin.
  What OpenCode substituted is a credential, at least 8 characters, as the reference's position and names say, every
  name judged in its original spelling. Credential terms and authentication schemes use ASCII case-insensitive
  comparison, including a term inside `apiToKen`. The single-token rule uses the registered spelling.
  The exact environment names `PWD`, `OLDPWD`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `TMPDIR` and `LANG`
  are process configuration. A stored metadata key named `pwd` can carry a credential. Names ending in a location,
  such as `X-Key-File`, `tokenDirectory`, `SSH_KEY_PATH` or `tokenUri`, describe configuration. A credential term
  otherwise wins over a configuration category:
  - in a request header (a provider's, its models' and variants', an agent's, an MCP server's), or a query parameter
    OpenAI's, Azure's and Venice's loaders send (`queryParams`), unless its name says configuration (`api-version`);
  - in an `environment` or `env` map (an MCP server's, a formatter's, an LSP's), unless both the entry's key and the
    reference's name (its variable, or its file's name) are configuration: a credential name on either side makes it
    one, and an unclassified name fails closed (`environment: { HOME: "{env:HOME}" }` and
    `{ SSH_KEY_PATH: "{env:SSH_KEY_PATH}" }` stay ordinary);
  - in a map key, as the reference's name says;
  - elsewhere (an MCP server's `command` and its arguments, a `url`, any other field), a `{env:NAME}` when its
    variable's name says it holds a secret, by the same rule as a sign-in variable, and a `{file:path}` unless it sits
    in a field OpenCode reads as prose (`prompt`, `instructions`, `template`, `description`) and neither that field nor
    the file's name carries a credential term. Terms match inside words, so a prompt file named `token-budget.md`
    becomes a protected value;
- each key the providers OpenCode reports say it sends (`GET /api/provider`: a provider's and each model's `apiKey`,
  `accessToken`, `authToken`, `bearerToken`, the AWS keys, `tls` key and passphrase, and every value of `api_keys`), at
  8 characters or more in every form the set protects, so OpenCode's own placeholder for its free models, `public`,
  stays text; the guard only holds such a value in memory;
- in a header, query parameter, or MCP, LSP or formatter environment map, when the whole value is a scheme and one token, that token: in an
  `Authorization` or `Proxy-Authorization` header after any first word (Discord's `Bot`, Azure's `SharedKey`), and under
  an entry whose name carries a credential term after any genuine scheme (the one list in `src/node/authSchemes.ts`:
  IANA's HTTP Authentication Scheme Registry and the widely deployed `AWS4-HMAC-SHA256` and `Signature`) in any
  case, both at 8 characters or more. Under any name, the single-token rule accepts `Bearer`, `Basic`, `Token`, `ApiKey`,
  `Api-Token`, `Api-Key` or `DPoP` in that exact case before a token of at least 16 characters. Configuration headers
  such as `X-Release-Version` admit that token on its own. Stored MCP, settings and host-handoff environment entries
  and legacy auth-file metadata keep their names and token boundaries, so a cut inside a scheme word contributes
  zero token characters. HTTP's first-word
  grammar protects `inventory` in `Authorization: ApiKey inventory`. `X-Auth-Mode: Api-Token inventory` and
  `X-Title: Digest summarizer-for-release-notes` stay ordinary. What the entry's references substitute is learned
  whichever branch takes the token, but not a reference written first, before the token, whose value, trimmed, is the
  scheme word (`Authorization: {env:SCHEME} {env:TOKEN}` with `SCHEME=Splunk`), under `Authorization` only a word that
  is a scheme there (below: `{env:KEY_PATH}` as `SharedKey` is learned), unless its own name carries a
  credential term (`{env:KEY_ID} {env:KEY_SECRET}` learns both); a name that says where (a file, path, directory, URL
  or host: `KEY_PATH`, `X-Token-File`) is not credential-named for these branches. Values containing only whitespace or
  format characters stay ordinary across all sources. So do values whose trimmed text is a genuine or registered
  single-token scheme name in any ASCII case, such as `Negotiate` or `Api-Token`.
  An attach password, a stored key or token, a credential variable's value, and a value OpenCode
  substitutes from its inherited environment or a file are learned with their raw origin. A genuine scheme followed by
  one token keeps its token boundary in every credential source, including scalar values and URL query components.
  The boundary applies to a protected whole value at any token length. Standalone token admission follows the field's floor.
  OpenCode 2.2.5 keeps the decoded bytes of configured and saved API keys, including padding, when loading credentials.
  Google's subject-token files keep the UTF-8 text or the selected JSON field. The Google library requires a
  nonempty selector in JSON mode and accepts a space as the selector. AWS reads web-identity token files as ASCII,
  including padding, and container authorization token files as UTF-8, rejecting CRLF. npm trims before
  interpolation. A configured service override keeps its origin
  when a catalog entry, configuration substitution or model URL expansion reads the merged environment. npm
  credential fields use npm's `${NAME}` and `${NAME?}` syntax, including after a genuine scheme. A bare `$NAME` is literal.
  URL component masking starts from the URL as written and uses WHATWG URL parsing. The parsed password and form-decoded query values
  carry their input positions through decoding, so substitute bytes in a host do not change an authored query value.
  The stream guard follows token positions through percent-encoded padding and token characters. These JavaScript sources retain
  U+0085 as literal data.
  In a URL-valued npm credential, the whole configured value can be protected while a component consisting solely
  of an unresolved npm reference contributes no standalone value. Escaped or percent-encoded dollars remain literal.
  Query values follow form decoding, so `+` means space,
  valid escapes decode and a malformed percent escape stays literal. Header maps parsed from inherited variables follow
  the configured-header rules. The bundled OTLP exporter trims and percent-decodes each pair up to its first semicolon,
  drops pairs with a malformed key or value, and keeps the last accepted value for a repeated key. OpenCode's separate
  raw builder reads only `OTEL_EXPORTER_OTLP_HEADERS` and retains the complete right-hand side, including padding,
  properties and malformed percent escapes. A shared percent spelling keeps the decoded credential's token boundary.
  The source table in `src/node/credentialSources.ts`
  governs each reader's default origin, grammar and encodings. Each span of the effective value retains its origin.
  The guard classifies the effective span, then uses the source offsets to protect its exact written spellings.
  An admitted credential also has two whole-match readings. One removes surrounding Unicode or JavaScript whitespace
  and Unicode format characters, including U+FEFF. The other removes one final LF, CRLF or CR. Each inherits admission
  from the exact value, including when the reading falls below the floor. Only the exact value and its written
  spellings contribute prefix and continuation matches in streamed text. If exact spellings coincide, every independent claim
  contributes its range. OpenCode trims `{file:…}` before substitution. The guard also protects a whole echo of the
  original file with its final line ending.
  The public matrix checks the exact set of required source, value shape,
  name and encoding combinations. The reader census compares each source choice with the independent contract and
  checks every boundary between decoded characters in each required written spelling.
  OpenCode's configured reference syntax covers one
  reference or more, side by side or apart (`${GITHUB_TOKEN}`, `${A}${B}`), each `${NAME}`, `${env.NAME}`,
  `$NAME`, or an operator whose word is empty or itself only references (`${GITHUB_TOKEN:-}`, `${GITHUB_TOKEN-}`,
  `${GITHUB_TOKEN:=}`, `${GITHUB_TOKEN:?}`, `${A:-${B}}`, `${A:-${B:-}}`), alone, after a genuine scheme's name
  (`Bearer ${A} ${B}`), or in an `Authorization` or `Proxy-Authorization` header, OpenTelemetry's and
  `ANTHROPIC_CUSTOM_HEADERS`'s included, after its scheme: a genuine scheme's name at any length (`Negotiate`,
  `SCRAM-SHA-256`) or any other first word shorter than 8 characters (`Bot $DISCORD_TOKEN`). A longer first word may
  be a raw token, never a scheme, so there the whole value and that word alone stay protected
  (`tv0000raw-token-0040 ${SUFFIX}`; `SharedKey ${AZURE_KEY}` masks whole, an accepted cost), and before a literal
  token the whole value, the token and the word each, the word whatever follows it (two tokens or more included). This holds in a header, an MCP environment or a credential
  field; only a model's `baseURL` expands `${…}`. Elsewhere `Bot ${NAME}` is a literal mixed with a reference, so `echo ${GITHUB_TOKEN:-}` stays as
  written, while a value mixing a qualifying literal with a reference (`DB_PASSWORD: hunter2-9 $SUFFIX`) keeps its
  whole value's protection, a non-empty default (`${GITHUB_TOKEN:-value}`), alternate (`:+`) or message (`:?`), which
  OpenCode sends as written, is a literal protected wherever it is printed, alone too, a nested one's included
  (`${A:-${B:-value}}`). The inferred floor counts literal characters in a configured value or default.
  A credential-named variable's default is protected even under a configuration header such
  as `X-Release-Version`. The same rules keep a default containing only references (`${A:-${B}}`) or a genuine scheme
  name (`${A:-Negotiate}`) visible. A lower-case word after `$` is literal text. The credential set applies these rules
  to configuration, stores, header maps, named credential fields, saved accounts, and catalog-named variables. An
  entry whose name says credential (`Authorization` included) keeps its whole
  expanded value beside the token, whether or not a scheme matched, so `DB_PASSWORD: mutual octopus-river`,
  `Authorization: Bot {env:SHORT}` and `X-Db-Password: hunter2-{env:X}` show no word of it; and a literal under a name that says credential (a header or query parameter with a
  credential term, `api-key` among them, an environment key the rule above calls a credential: `PRIVATE-TOKEN`,
  `GITHUB_TOKEN`) at 8 characters or more. Any
  other literal, such as `X-Team: platform`, `X-Label: Token budget` or `LOG_LEVEL: info`, stays ordinary;
- what OpenCode expands into a model's `baseURL` (`${NAME}`, see Where OpenCode expands variables): for a server the
  provider starts, the value its environment holds, a credential as the variable's name says, at 8 characters or more;
#### Credential names and ordinary values

Only sign-in variables that carry a secret are protected. OpenCode's
catalog names its sign-in variables without marking which hold one, so each is judged by its documented meaning:
an account, gateway, tenant, product or project id, a region or location, a project, profile, role, session or
resource name, an endpoint, a file's path, a home or directory, a user, a model, a version, a port, a mode or level,
an expiry, a scope or a switch (`CLOUDFLARE_GATEWAY_ID`, `AWS_REGION`, `GOOGLE_APPLICATION_CREDENTIALS`) is
configuration and stays ordinary text, and every other designated variable (a key, token, secret or password) is a
secret. A credential term (key, token, secret, auth, pass, pwd, cred, cookie, signature, jwt, bearer, dsn) wins over
every other category (`AWS_ACCESS_KEY_ID`, `FOO_SECRET_NAME`) except a credential's location or expiry (a file, path,
directory, URI, endpoint, expiry or scope: `AWS_WEB_IDENTITY_TOKEN_FILE`, `SSH_KEY_PATH`, `AWS_CREDENTIAL_EXPIRATION`),
and the process's own variables (`PWD`, `OLDPWD`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `TMPDIR`, `LANG`) are
configuration whatever their name holds. Declared and documented credential values follow the same exclusions
for blanks and public scheme names. A request header OpenCode fills
from the environment fails closed: its value is a secret unless the header's name names configuration by a category
term anywhere in it (region, project, account, org or organization, version, content type, user agent, trace, span,
request id: `OpenAI-Organization`, `anthropic-version`, `api-version`, `x-datadog-trace-id`), and always when it
carries a credential term (`x-goog-api-key`, `PRIVATE-TOKEN`, `X-Account-Key`, `X-Account-Cookie`). A value protected
only by inference from its name (a credential term, which also matches inside longer words such as `X-Bypass-Cache`,
or failing closed) is a credential at 8 characters or more, so `X-Example-Features: 1`, `X-Bypass-Cache: 1`,
`X-Compass-Mode: on` and `X-Credit-Tier: gold` leave ordinary text as written; only what OpenCode documents as a
secret (its credential fields, the AWS credential chain's variables) and `extraSecretValues` are protected at any
length.
A variable is learned only where `GET /api/config` shows OpenCode substituted it: a `{env:NAME}` it reports as
written teaches nothing. Padded credentials follow the stream matching rules for the value the consumer reads. Their trimmed readings
are protected in whole matches. Proxy credentials follow the URL rules described above.

### OpenCode server credentials

The instance masks its server password and the token in its `Basic` authorization header. This covers the attached
server or each server the instance launches. The credentials stay in memory for the instance's lifetime so output
that arrives after a server stops is still masked.

### Ambient credential stores

OpenCode 2.2.5 and the libraries it bundles read credential stores of their own, beside its configuration. Two censuses
of its binary find them, each with a drift check that fails on anything new. `tests/support/ambientSweep.json` comes
from a mechanical sweep (`tests/support/binarySweep.ts`) of its darwin-arm64 and linux-x64 builds: every environment
variable name (every `.env` access, whatever its receiver: `process.env`, `globalThis.process?.env`, `Bun.env`,
`import.meta.env`, another object's `env`, destructured or aliased), file or directory path and credential-file field
its JavaScript reads, by read shape, each classified as a credential store, a credential variable, ordinary or not
applicable, with its reason, the binary text it came from and how often each build's shapes find it. It also records a
trace (`tests/support/openCodeTrace.ts`): the linux-x64 build under strace (`open`, `openat`, `stat` and `execve`, and the
stat, access and readlink calls Bun makes in their place), offline in a network namespace with a throwaway home and fake
values, through startup, a session whose loopback model has it run its `read` and `shell` tools, an npm plugin it
installs from a loopback registry and loads, and a Vertex session whose token Google's library derives from a planted
impersonated account over a nested external source reading a subject-token file, its token exchange and impersonation
both on the loopback (`openCodeTraceCloud.ts`). Every file the trace names is a census entry, those the sweep's templates do
not cover recorded as `traced`; `tests/ambientTrace.test.ts` fails on any file a trace sees that the census lacks, and
traces again on Linux where strace and `bwrap --unshare-net` are available: the Linux OpenCode that
`AGEN_AI_OPENCODE_TRACE_BINARY` names (the one file under the real home the home guard lets it name), its throwaway
folders under `AGEN_AI_OPENCODE_TRACE_ROOT`, else the temporary directory.
`tests/support/ambientCredentials.json` classifies the cloud and package-manager markers and npm's own lists of a
registry entry's fields. A later release's drift is recorded beside the recorded release's, never by pinning: each
census's `later` block holds, by version, what that release's drift checks found, each item with its disposition, and
a drift check accepts those items only for a binary reporting that version. OpenCode 2.4.2 adds the PTY daemon and
machine identity stores below and two documented sign-in variables. For a server the
provider starts, each is read as its library reads it, in OpenCode's environment and working directory, and every
credential it holds is learned at 8 characters or more, whichever entry a route would select. The provider never
mirrors OpenCode's choice among a store's entries. Real ambient credentials are long (an AWS access key id is 20
characters, its secret 40), so placeholders such as LocalStack's `test` and moto's `testing` stay ordinary text, while
a stored value of 8 or more (a MinIO `minioadmin`) is masked wherever it appears. A credential shorter than 8 characters
is not protected. A learned value that is a PEM file gives only its private-key blocks, each the section a TLS stack
extracts, with the forms a tool converting it prints (PKCS#8, and PKCS#1 or SEC1 for an RSA or EC key); its
certificate and public-key blocks are public and never learned, so a certificate printed alone stays visible, whatever
share of the file it is, and printing the whole file shows the certificate with the key replaced (`credentialForms.ts`).
A file consisting of a private-key block and its final line ending is protected as a whole. A worker's complete PEM
export also includes its final line ending. The trimmed reading matches the whole value. Stream cuts use the exact export.
A JSON store's value is also protected as the file writes it (a service account's `private_key` with its newlines
escaped, a `\/` a writer chose), so a tool printing the file shows none of it. Every entry a credential store holds is
learned by its credential fields, as its own writers define them, never its configuration: Claude Code's plaintext
credentials (`.credentials.json`) by the fields Claude Code's own writers give each section, each classified
(`ambient/claudeStore.ts`: every OAuth slot's tokens, every MCP server's tokens and client secret, an identity
provider's id token and client secret, the gateway's JWT and refresh token, the trusted device's token, the discovery
cache's key, a device's private key, and every plugin secret; never a server's name or URL, a client id, an issuer, a
redirect URI, scopes, a subscription or tier, an email, an organization or a TLS pin), with a drift check against the
installed Claude Code's code that fails on a field the list does not classify, a key a writer nests inside a
configuration field included (an MCP server's `discoveryState` is a record classified field by field). Until then a
field the list does not classify fails closed: it holds a credential unless its name is configuration's
(`tokenEndpoint`, `serverUrl`), as a variable named for signing in does, and an object in a configuration field is read
the same way. The legacy `slackTag` section 2.1.325 still reads is classified by its binding (`lastBinding`, a
credential). Its device keys (`.device-keys.json`) give each device's private key with its
PEM forms, and its host credentials their bearer (below). Any other store's credentials come from its owner's own list
of fields, never from a field's name; a map of names to values is judged by the literal rule (an entry whose name the name classifier calls a
credential, such as `ANTHROPIC_API_KEY` but not `ANTHROPIC_MODEL`) or, for headers a configuration writes, by the one
literal header rule OpenCode's own configuration is read by: the token after an authorization scheme, and the value of
a header whose name carries a credential term, so `X-Environment: production` stays ordinary. The keys and tokens a library derives when it runs are untraced once OpenCode can use a provider
that derives them: one it reports (`GET /api/provider`, its available providers, read again on `provider.updated`), or,
for an OpenCode without that route, one its configuration names or its environment loads.

- npm's configuration, for the packages OpenCode installs (a provider it does not bundle, a plugin): the bundled
  `@npmcli/config`'s chain once per package folder under OpenCode's cache (`<cache>/npm/<package>`, a scoped one
  nested under its scope, a symbolic link to a folder included, each listing within the read's deadline) and once for a
  folder not made yet. The
  `npm_config_*` variables, then the project `.npmrc` (skipped when it is the user file, or in global mode), the file
  `userconfig` names, the file `globalconfig` names (else `<folder>/etc/npmrc`), each setting looked up through the
  layers loaded so far: `globalconfig` set in the user or project file is followed, as is `userconfig` set in the
  project file, never either in the file it would replace. Both are paths: `~/` resolves against `HOME`, anything else
  against OpenCode's working directory. Each file is decoded as the bundled `ini` decodes it (an unquoted value cut at
  its first unescaped `;` or `#`, `\;` and `\#` unescaped, a quoted one JSON-parsed). npm trims file and
  environment fields before expansion. Bytes supplied by the expansion retain their padding.
  From every layer every load reads, a key another layer overrides included, paired as npm's merged view pairs them so
  a field in one layer meets its partner in another: each registry entry's (`//host/path/:<field>`, its fields npm's own
  list, `nerfDarts`) and the unscoped settings' `_authToken`, `_auth` and `_password`, on any host. The `.npmrc` field
  selectors and scoped `npm_config_*` registry selectors match exactly. npm lowercases unscoped environment keys
  with JavaScript's `toLowerCase()`. The guard also
  learns the `Basic` token of each `username` with each `_password`, and, for each `certfile` with each `keyfile`, the TLS client key in the file
  `keyfile` names (read as utf8, as `npm-registry-fetch` reads it; untraced when it cannot be read in time); the
  top-level client key `key` and one-time password `otp`, so a 6-digit code stays ordinary; and a proxy setting's password;
- Amazon Bedrock's AWS stores: every section's static keys (`aws_access_key_id`, `aws_secret_access_key`,
  `aws_session_token`) in the shared config and credentials files (`AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`,
  else `~/.aws/config` and `~/.aws/credentials`), parsed as the bundled shared-ini loader parses them (a `;` or `#`
  after whitespace starts a comment), each file's own value of a key both set included; every token in the SSO cache
  and the login cache (`AWS_LOGIN_CACHE_DIRECTORY` against OpenCode's working directory, else `~/.aws/login/cache`);
  each web identity token file a profile or `AWS_WEB_IDENTITY_TOKEN_FILE` names; and the container's authorization token
  file. Each is read on its own: a file that cannot be read (an unreadable `~/.aws/config`, a token "file" that is a
  directory) or a cache directory that cannot be listed is untraced, and never costs another profile's keys. The environment's access key is a documented sign-in variable; its session token and the container's
  authorization token are the SDK's own, learned at the floor. Once OpenCode can use a Bedrock
  provider, the keys the SDK derives (an assumed role, `credential_process`, SSO, a login session's refresh, web
  identity, the container endpoint, instance metadata unless `AWS_EC2_METADATA_DISABLED` is set) are untraced;
- Google Vertex's application default credentials, every place the Vertex loader can find them: the file
  `GOOGLE_APPLICATION_CREDENTIALS` names, and `application_default_credentials.json` in `CLOUDSDK_CONFIG` (`~` its home)
  and in `$HOME/.config/gcloud`. For each file, the guard follows `GoogleAuth.fromJSON` by credential type and
  validates the client and any nested client before following a supplier. This includes the signing key
  in a valid Google Distributed Cloud v1 service account with a named identity and no client email. Rejected JSON
  and rejected client configurations contribute no spellings. The guard protects each accepted private key, client
  secret or refresh
  token, and the Basic authentication value the external account routes construct from `${client_id}:${client_secret}`
  as Google's template literal builds it (an external authorized user without a client ID sends `undefined:<secret>`).
  A value Google sends in a form body (a refresh route's token, the OAuth client's secret, the subject token of the STS
  exchange) is also protected in its exact form-encoded spelling, including space padding encoded as `+`.
  Only an impersonated account follows `source_credentials` (a chain deeper than eight is untraced). External
  accounts dispatch to the AWS, executable or identity-pool reader. The identity-pool reader validates the format
  and accepts one file, URL or certificate source. A file supplies its text or the selected JSON field (a number or
  an array as STS stringifies it). A URL supplies its own headers and query values: a record or `[name, value]` pairs,
  as `new Headers` takes them, names matching in any case also learned joined with `, `. A URL given as an array is
  read as `new URL` converts it, and a service account's `private_key` given as a key object gives its `key`,
  `passphrase` and JWK private members, as the bundled jwa signer hands it to `Sign.sign`. An enabled executable
  source with a parseable command can supply a token from a valid cached response in `output_file`. Certificate configurations supply `cert_configs.workload.key_path`
  after the workload certificate parses as X.509. They come from an accepted source's `certificate_config_location`,
  `GOOGLE_API_CERTIFICATE_CONFIG` or gcloud's `certificate_config.json`. OpenCode's Vertex plugin also reads gcloud's
  `active_config` and `configurations/config_*` for their `project` and `region` only. When OpenCode can use a Vertex provider,
  it obtains its own access token. The guard has no copy of that value and readiness reports incomplete protection.
- the credential variables only a bundled library reads (`ambient/environment.ts`): the Anthropic, OpenAI, Azure and
  Claude agent SDKs' own, sigstore's CI tokens, the AWS SDK's per-service bearer tokens (`AWS_BEARER_TOKEN_<SERVICE>`),
  the files `ANTHROPIC_IDENTITY_TOKEN_FILE`, `CLAUDE_SESSION_INGRESS_TOKEN_FILE`, `CLAUDE_CODE_HOST_CREDS_FILE`,
  `CLAUDE_CODE_CLIENT_KEY` and OpenTelemetry's client keys name (Claude Code's host credential documents,
  `{ env, expiresAt, pid, procStart }`, by the fields of a valid document: the bearer, `env[CLAUDE_CODE_HOST_AUTH_ENV_VAR]` or else
  `env.ANTHROPIC_AUTH_TOKEN` as Claude Code picks it, and their `env` by the literal rule and read as the launch
  environment is, its proxy URLs and credential files included), the tokens in the background handoff files the Claude
  Code the agent SDK runs reads (`CLAUDE_BG_SOCKET_TOKENS_PATH`'s `claimAuth`, `ptyAuth` and `rvAuth`,
  `CLAUDE_BG_AUTH_SNAPSHOT_PATH`'s `gatewayToken` or `accessToken`), OpenTelemetry's and the Claude agent SDK's header
  variables, parsed as each consumer parses them. A later bare name clears OpenCode's raw general OTLP assignment.
  The bundled exporter keeps the last valid pair for each decoded name, and Claude's request builder keeps the last
  line with each exact name. The configured-header rules protect a credential-named value,
  Honeycomb's `x-honeycomb-team` API key, and a scheme's token when its branch admits it. A proxy URL also contributes
  its userinfo password. The rule covers `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, the two WebSocket proxy
  variables and their lowercase aliases, and the proxy settings npm and Claude Code read.
- the credential files OpenCode and its bundled Claude agent SDK read (`ambient/stores.ts`): OpenCode's earlier sign-in
  file (`auth.json` in its data directory, by 2.2.5's legacy schema: an API key and a credential its `metadata` holds
  by the literal rule, which 2.2.5 copies into its credential database while the file can still be printed, OAuth's
  tokens, a well-known provider's `token`, never the variable its `key` names), its background service's password
  (`service.json` in its state directory) and the `Basic` token it sends with it, the ticket of the PTY restart handoff
  it leaves beside that record (`service.json.pty-handoff`) or hands its replacement in `OPENCODE_PTY_HANDOFF`, its
  saved service configuration. The reader looks for `service.json` under the absolute `OPENCODE_CONFIG_DIR`, or
  under `$XDG_CONFIG_HOME/opencode` or `$HOME/.config/opencode`. It learns the saved password and its Basic token
  and applies the environment rules to the record's `env`. For the recorded service it checks the same configuration
  root and its project overlays, explicit and inline sources, both identifiable service homes and the requested
  project's ancestor files. These are candidates evaluated with the saved environment over the launcher's, with
  `XDG_STATE_HOME` inherited. Provider entries in `providers` take precedence over migrated entries in `provider`.
  A provider's `env` list and an integration report designate variables only in the process that loaded them.
  Documented variables are checked in each process. The reader learns unknown record fields as credentials and
  keeps ordinary settings such as `hostname`, `port` and `cors` visible. See [Untraced sources](#untraced-sources).
  The stores also include each OpenTunnel profile's token and
  private key (a profile that is a symbolic link to a folder included, as OpenTunnel loads one by path), from 2.4.2
  each PTY daemon's token, which every request to its socket carries (`pty/<name>/service.json` in the state
  directory), and the seed of the machine identity every paired machine trusts (`machine/home-key` there, 32 raw bytes,
  as base64url, base64 and hex; a key file of another length OpenCode refuses, so it teaches nothing), Claude Code's
  files by their writers' fields, including `.credentials.json` and `.device-keys.json` with the PEM forms of each
  device's `privateKeyPkcs8B64`. The reader follows the parent `CLAUDE_CONFIG_DIR` and each `claude-agent` connection
  `settings.configDir` it can identify in local configuration or provider reports, up to the first 256 distinct resolved
  configured directories. A connection can name one directory or a list for account rotation. Relative paths resolve
  against OpenCode's working directory and `~/` against its home. For `.credentials.json`, the reader keeps
  the parent directory's original spelling alongside the NFC-normalized configuration and secure-storage paths.
  A blank or unset `CLAUDE_CONFIG_DIR` uses `~/.claude`, as does a blank `CLAUDE_SECURESTORAGE_CONFIG_DIR`.
  Other Claude files
  include `.device-keys.json` in `~/.claude`, `.config.json`, `.claude.json` and each OAuth
  environment's (`.claude-staging-oauth.json`, `-local-oauth`, `-custom-oauth`: `primaryApiKey`, and each MCP server's,
  global or a project's, `headers` by the literal header rule and `env` by the literal rule), and its settings files,
  `cowork_settings.json` included (`env` by the literal rule, and read as the launch environment is, so its header
  variables, proxy URLs and credential files count as they would there), and the Kubernetes service account token Effect's cluster client reads. Claude
  Code's credential helpers (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`,
  `otelHeadersHelper`, `proxyAuthHelper`) and an MCP server's `headersHelper` and `envHelper` are commands, so their
  text stays ordinary. Once OpenCode can use its Claude agent provider, what each prints is untraced, and so is the
  macOS keychain the Claude agent SDK falls back to.

### Saved OpenCode accounts

OpenCode's saved accounts, in its own database (`opencode.db` in its data directory, as the trace finds it; the sweep's
literal `opencode-next.db` is another channel's), are learned from OpenCode's own report, `GET /api/credential`
(`savedAccounts.ts`). A saved key's `key` and OAuth's `access` and `refresh` join the in-memory credential set at any
length. The reader keeps each `metadata` entry's name so the guard can learn a credential field at any length and
record its scheme-token boundary. For a vendor-written MCP OAuth account it also classifies direct string fields of
`metadata.client`, including the stored `client_secret`. Registration fields such as `client_id`, `redirect_uris`
and `token_endpoint_auth_method` stay ordinary, along with account IDs and labels. The read happens at every opening
(within the shared credential-read budget), before each turn (that turn's output waits for it, bounded), once a login completes, after a sign-out, and
again on `credential.updated`, `credential.switched`, `integration.updated` and `provider.updated`. Nothing else keeps
the answer: it is never logged, never cached, and never reaches readiness or a diagnostic. A read that fails or runs past its budget makes protection partial (`ambient_credentials_untraced`) until
a later one finishes, with the content-free `opencode_credential_read_late` warning in the turn it held, ahead of the
output OpenCode sent meanwhile, whether held or still queued, never in the next turn (a reading that skipped output
left for the next one takes the warning first), and never fails a turn. Compaction currently omits this warning.

OpenCode 2.2.5 bundles no Azure identity library: Azure reads its key from settings or the variables its catalog names,
or, when the Azure CLI is on its `PATH`, signs in through it ("Microsoft Entra ID (Azure CLI)") and sends the token
`az account get-access-token` prints, which the CLI derives from its own store. That token is untraced once OpenCode
reports an Azure provider and an executable `az` is on the server's `PATH` (`ambient/azure.ts`), and so is a `PATH`
lookup the file system does not answer within the read's deadline, bounded as the file reads are. An attached server's
stores, home and environment are unknown, and OpenCode may install a package with npm in any session, so they are
untraced.

A literal value in a header or MCP environment map under a name with no credential term is ordinary to the provider:
only the application knows whether `X-Team: platform` or `X-Upstream: ghp_…` is a credential. Declare the ones that are:

```ts
createOpenCodeProviderDriver({ extraSecretValues: [upstreamKey, gatewayKey] });
```

The values are matched exactly, so declare each as OpenCode receives it, and declare a literal secret anywhere else in
the configuration you give OpenCode (an MCP server's command arguments, a token in a URL) the same way. A value that is
not a string fails the driver with `OpenCode extraSecretValues must be a list of strings.`, naming no value.

### Derived spellings

- For a credential already learned, the provider also masks matching JSON spellings it can trace to authored
  string bodies. For a launched server, it maps each parsed string body back to the authored text, including when
  a substitution supplies a quote. When the readable text cannot be parsed, it checks for matching spellings with
  a lexical scan.
  For URLs, the guard traces unchanged query spans back to their exact percent encoding and enclosing JSON escapes,
  including after a substituted prefix. A spelling can occur in another field or document. The guard uses the
  effective name of an evaluated configuration key and waits to classify an unresolved key expression.
- OpenCode's MCP OAuth client encodes the same account's client ID and secret as Latin-1 `btoa(id + ":" + secret)`
  when it sends Basic authentication. It can also send the secret and refresh token as form fields. The provider
  masks those bytes for saved MCP accounts and for the configured client fields `client_id` and `client_secret`
  (also `clientId` and `clientSecret` in the legacy layout). A nonempty effective static client ID enables the
  admitted secret's form encoding. Basic uses both effective members of the same server and requires Latin-1
  characters. OpenCode substitutes references in the file text before parsing JSON, so an opening brace written
  as `\u007b` stays literal. Both encodings are protected when the report agrees with the evaluated file or
  with literal tokens in a readable attached file. The scheme and form field names remain visible.
- The inherited `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `WS_PROXY` and `WSS_PROXY` URLs and their lowercase
  aliases supply raw and percent-encoded userinfo passwords at the eight-character floor in each process
  environment. Only the proxy selected by that process's HTTP or WebSocket transport supplies a Basic token.
  The WebSocket-specific variables contribute no query values. Each transport constructs its Basic token from
  the paired percent-decoded userinfo. Bun encodes the decoded bytes directly. Its HTTP client accepts userinfo
  in a scheme-relative URL beginning with `//` and preserves a backslash inside a domain-login username.
  Bun WebSocket requires HTTP(S). Node's WebSocket agents use UTF-8 and send HTTP proxy authentication for a hostname-bearing
  SOCKS URL, which they treat as an HTTP proxy. A URL without a password teaches no Basic token.
- For Claude Code running under OpenCode, the enterprise gateway's `idpRefreshToken` also has its form-encoded
  spelling protected. The hybrid login, gateway and binding sections contribute their stored string credentials.
  OpenCode's strict MCP configuration leaves Claude's MCP OAuth and cross-app access request encodings outside its
  sessions. The raw values of those stored credentials still follow the file rules above.
- The npm Basic pair, the AWS SSO JSON request fields and Google's form and Basic spellings follow their users'
  encoders, as described under [Ambient credential stores](#ambient-credential-stores).

### Where OpenCode expands variables

`tests/support/expansionSites.json` records every place OpenCode 2.2.5 expands a variable, each found once in its
binary as a regular expression, a literal string template or the converter it runs through (a test with
`AGEN_AI_OPENCODE_BINARY` fails on any it does not account for, so removing an entry fails too), and the provider's
handling of each. The censuses record code as the darwin-arm64 build has it and find it in any build whatever local
names its minifier chose (`tests/support/minifiedText.ts`), so they read the linux-x64 build too; the Bun runtime's
native names, which each build packs end to end differently, are read one by one, with linux-x64's own counts where
they differ. OpenCode blanks no variable first: each reads the environment the server received.

| Site | What OpenCode expands | The provider |
| --- | --- | --- |
| Configuration text | `{env:NAME}` and `{file:path}` in every document it loads | Evaluates it, as above; a document whose text it cannot know is untraced |
| A model's `baseURL` | `${NAME}` when the model's package loads: `AWS_REGION` from the settings' `region` when a string, else the environment; an unset one stays as written and OpenCode refuses the model | Evaluates it for a server it starts (recorded against OpenCode itself); for an attached one, a secret-named variable is untraced |
| A well-known integration's `remote_config` | `{env:NAME}` in its URL and headers, from the stored key, then the environment | Untraced, not counted: OpenCode sends them only to that origin and names the URL only in its own log |
| macOS managed preferences | a plist converted with `plutil`, then substituted as configuration text | Untraced, counted: reported with the plist's path, its text unknown |
| A PowerShell command's directory arguments | `${env:NAME}`, `$env:NAME`, `$HOME`, `$PWD`, `$PSHOME`, into an `external_directory` approval | Untraced, counted, when OpenCode's shell is `pwsh` or `powershell` (a launched server's `SHELL`, or a configuration's `shell`); bash, zsh and sh expand none here |
| npm's configuration for OpenCode's own package installs | `${NAME}` in every key and value of every file npm's chain loads (see Ambient credential stores) | Evaluates it for a server it starts, as the bundled `@npmcli/config` and `ini` do; for an attached one, untraced, counted always |
| Provider endpoint templates | `${AWS_REGION}`, `${AZURE_RESOURCE_NAME}`, `${DATABRICKS_HOST}`, Vertex's project, location and endpoint, `${SNOWFLAKE_ACCOUNT}` | Nothing to protect: each fills a URL with configuration |
| Effect's dotenv expander | `$NAME`, `${NAME}` | Unreachable: 2.2.5 loads no workspace `.env` |

The provider reads each server's integration catalog and configuration as it connects, and tries each read three
times. OpenCode registers more integrations after it listens (2.2.5 lists about a hundred more sign-in variables a few
seconds later) and says so with `integration.updated`; when it reloads its configuration it says `config.updated`. The
provider reads that route again as the event arrives (`GET /api/config` and the files it names the same way, never
rewriting them or changing what OpenCode loads). Opening a session, a probe or any other OpenCode process waits, like
a handshake, for its own learning reads before anything else reaches OpenCode: its configuration and integration
catalog (and the files they name), OpenCode's agents, models and defaults, `model.json` and its MCP servers, and, for a
session it resumes, that session's subagents' lists. They share one budget, OpenCode's request timeout
(`limits.requestTimeoutMs`, 30 seconds by default) counted from the first of them, retries included, so the first turn
knows every setting it needs; after each turn the provider reads OpenCode's agents, models and defaults again for the
next. The reads the native operation itself needs keep OpenCode's ordinary request timeout each: the readiness
`/api/info` and the session record a resume requires. The session's creation or fork is a write and has none: its
answer or its server's exit settles it, so an opening waits for a server that is alive but never answers. Each caller of a catalog read (a probe) has its own read, ended by its own abort. A
catalog OpenCode did not answer within the budget, failed or refused is unknown, never empty, and says so in a
content-free `opencode_catalog_read_late` diagnostic; subagents' lists it did not answer in time are left out, with
`opencode_ancestry_read_late`. OpenCode's own document (`/openapi.json`) gates nothing, and says so with
`opencode_openapi_read_late` when it fails or answers after the budget. A catalog read that could not reach OpenCode as
it failed (an exit closes its connections a moment before the exit is seen) is that failure, reported once, waited for
no longer than what is left of the budget; a configuration read that did not finish, its server's failure included,
still says so (`opencode_credential_read_late`). A reply that arrives after its request timed out is ignored entirely,
and an abort ends a fork's wait for what OpenCode advertises at once. What the provider could not read
never silently changes or blocks a turn: a choice that needs it (a variant for OpenCode's default model) is not applied
and the turn says so in a content-free `opencode_setting_unapplied` warning, OpenCode running with its own (a session's
configuration port answers `failed` with that code); images for a model whose capabilities were not read are sent, for
OpenCode to decide. The wait is the opening's own: the opening's abort signal, the turn's (when a turn starts OpenCode
again), an interrupt, closing the session or disposing the instance ends it at once, with its timers, and once it has
ended nothing more of that opening reaches OpenCode: every request checks for it before it is sent, a request in flight
is aborted, the readiness read and `opencode --version` included, so no session is created and no prompt is sent. A
probe ends with the instance, whatever signal its caller gave. A steer meanwhile is refused at once
(`opencode_steer_turn_inactive`) and never sent later, and an answer to a request no turn holds open is `unavailable` at
once. While a read is in flight (from before a server is spawned until
its own reads answer, and from a change notice until its read answers) output waits for it: OpenCode's stderr (in the
order OpenCode wrote it; at most 1 MiB waits to be forwarded, and the rest is left out and counted in a content-free
`opencode_stderr_withheld` diagnostic, yet still matched: a credential the cut splits is replaced as one, and a run
that diverges in the text left out stays ordinary unless what is published joins it into one: the text shown before
and after the cut is matched as published too, so a credential's beginning kept before it and its rest after it are
replaced as one placeholder, and a beginning that reaches the cut waits for what follows it), diagnostics, account quota snapshots, the authentication state,
a turn's outputs and stream steps, catalogs and readiness, and errors. A session, a turn and a receipt (a request's
answer, an interrupt's result, a steer's acknowledgement) carry no OpenCode text and return at once. Once a session is
open, a change notice's wait delays only publication: the provider answers requests, steers, interrupts and cancels
meanwhile, and records what OpenCode sends as it arrives (which requests are open or retired, which executions run,
which steers were delivered), but maps those events to output only once the read answers, so their text meets the set
that knows it (a credential whose beginning streamed before still has its rest replaced). Output that waited is
published again as it leaves when the set grew since, and a collaboration node's identity is fixed only then; held
output a turn ends with goes to the next turn, in order. Every read that teaches the set holds output, bounded from
when it is sent, never before. A read that did not finish (it failed, was refused, had not answered by the bound, or
was cut short by its opening's abort), or one process's held output reaching its own bound (4,096 events or 64 MiB of
OpenCode's frames, whichever comes first), releases
what waited for that process's reads
through the guard with the set as it stands, and says so: a content-free `opencode_credential_read_late` diagnostic,
and a `runtime.warning` with that code in the turn the output belongs to (the session's first turn, for a read at its
start). Disposing the instance ends every wait and clears its timers. When a read still fails, it also reports a
content-free `opencode_sign_in_routes_unread` diagnostic. Readiness reports in `diagnostics.data.outputProtection`
the service limitation with `{ status: 'incomplete', reasonCode: 'opencode_background_service_untraced' }`.
The session opening reports the same shape in the `onDiagnostic` callback's `outputProtection`. Readiness includes
it even when the executable is missing or the attached server is unreachable. Readiness can also include `reasons`
from the observed routes. A connection learns each report's fields and starts its source reads as soon as it answers.
A read that needs a companion report uses only that connection's information, within the existing deadline. The reasons include
`sign_in_routes_unread` for a failed current configuration or integration read, `configuration_values_untraced`
for values whose written source or references cannot be traced, and `ambient_credentials_untraced` when a store,
attached server's environment, or applicable derived credential remains untraced. `configuration_values_undeclared`
marks an ordinary literal for which the application has not supplied a value. A variable
whose name only looks secret (`PASSWORD_MIN_LENGTH=8`, `GCM_CREDENTIAL_STORE=cache`, a keybinding) is not a credential
and changes nothing. Credential values are replaced with `[REDACTED]` wherever they occur, whatever carried them, in
every string the instance returns: turn outputs, the configuration catalog, collaboration nodes, the environment,
readiness (its version and advisory included), the authentication state, login methods and progress, account quota
snapshots (each whole), errors, diagnostics and OpenCode's stderr, each time it is returned. Every port of the instance
returns through one boundary: an error any port throws, an application callback's included, keeps its class and fields
with the credentials replaced in every string it carries, its cause and inner errors included, and an environment
snapshot is replaced whole as it is returned. Text read before a
credential was known (a display policy's remembered result, a login method's label) is replaced again with the
credentials known then. Text cut to a bound is replaced first, so a cut
never leaves a credential's beginning. The replacement runs before the display policy or any other application callback
sees the text, in one pass that never matches into a placeholder. The stream guard (`credentialStream.ts`) reads a
public stream (an item's text or reasoning, a command's output, a tool's other
text, a file change's diffs, OpenCode's stderr) is fed native values one after another (a streamed part, one text
part of a tool's result, an approval's preview field, a diff, the stderr pipe), and its text is read in two views:
each native value on its own, ending where it ends, and the stream's whole text, ending when the stream settles (its
item ends, or a cut or teardown). In each view a whole credential is replaced; a run that matches a credential's
beginning and then diverges is ordinary text, whatever its length; and a run still pending when that view's text ends
is replaced if it is at least half the credential (half its token, for a scheme and its token, by the branch that
learned the value: under `Authorization` its scheme as above, a longer first word none, so `tv0000raw-0040 ${KEY}`
counts whole; a genuine scheme in any case under a credential-named entry,
and otherwise a distinct scheme as registered, decided on the value trimmed (a header written `  Bot S0-1234 `
counts as `Bot S0-1234` does), so `Bot S0-` counts only the token's half and a declared `bearer abcdefgh` counts
whole; each protected value by its own rule, so a token protected on its own does not keep
its whole value's run from being replaced: `DB_PASSWORD: mutual octopus-river` cut at `mutual octopus` shows
`[REDACTED]`), and otherwise stays ordinary. The stream publishes OpenCode's text with the
replacements of both views, those that share characters as one placeholder, and holds text until both views have
resolved it: a credential's beginning that ends one value waits for the next value on the same stream, which either
completes it (the whole credential becomes one placeholder) or diverges from it. Matching runs on OpenCode's text,
never on what was published, so a placeholder never interrupts a run. A credential learned after its beginning was
published (a late catalog) still has its rest replaced. Every other native string the provider publishes (a tool's
title or summary, a request's text, a form's prose, a label, a notice, evidence) is a native value of its own and its
own view: a whole credential in it is replaced, and so is a run still pending at its end from half a credential on.
So is OpenCode's rewritten ended text, published apart from its part's stream: a run at its start that is a
credential's end, from half the credential on, is replaced too.
Text in another field is a view of its own: OpenCode's rewritten ended text, an item of its own, never releases the
streamed item's pending run, and adds a replacement to it only by position (when it holds the stream's text up to the
run, then the whole credential there; `Use the keys` against `Use the key <credential> now` stays as written). OpenCode continues a
cut response in a new assistant message (after an interrupted response, and after an output-limit finish), so a native
value or field that begins with a credential's last characters, from half of it on, has them replaced too, as does
one that is all a run starting inside a credential and cut before its end, from half of it on, or that
begins with such a run and goes on with other text, the run replaced whatever follows it (28 of a
32-character key), and each value's start waits until that is known. For a scheme value only the token characters a run covers count toward half its token, so a run inside the scheme word
alone (`gnat landed.` against `Signature keyId=xx`) stays ordinary text; whether a value is a scheme value is decided where it
is learned (the branch that learns a scheme value records its scheme), never from its shape, and any other value is opaque, judged
against its whole length even when it reads `word token`. Where the provider composes several native strings into one
text (a form field's hint around OpenCode's pattern and suggested answer, a Console budget's model names, an approval's
action, resources and patterns), each is replaced as a value of its own before the text joins them. A native value ends
where OpenCode ends it: when OpenCode schedules a retry of a model call (`session.retry.scheduled`, naming the failed
attempt's message), every part of that message still open, this turn's or one an earlier turn carried, ends its value
there. Only the redaction state ends: items, their reconciliation and their streams continue with what OpenCode sends
next, and only OpenCode's own events end them. Every field the protocol bounds (titles, summaries, request text, plan
steps, labels, notices, the turn's input summary) goes through credential masking as a complete native value. The
fitter then cuts between whole characters or placeholders. The field is the longest such prefix that fits its bound in its form, a canonical
field without surrounding whitespace and measured that way, so it never shows more than masking publishes for the whole
value: a credential is never partly shown, and a run that diverges in OpenCode's text is ordinary where the cut falls
too. A marker such as `…` is added after the cut, as the provider's text. A composed text settles each of OpenCode's
strings in it whole, joins them with the provider's words, and is then fitted the same way; in a Console budget's
label each model name gets the room the names before it left, on one line (a tab or newline in a name becomes a
space). An approval's subject title is its tool's title cut by the same fitter, and a cut title is marked
(`truncated: title`) like any cut part of a prompt. A field derived from text a stream already published (a
summary mirroring an approval's preview, a display policy's projection) is checked again for whole credentials with
the credentials known then, never judged again by the rules above, and cut between its units the same way; a summary
of a value the stream has not yet published is that value settled as the stream would settle it. Placeholders are
known from the settlement itself, so `[REDACTED]` written by OpenCode is ordinary text: a native value is never split
on it, and a credential beside it (`Login <credential>[REDACTED] done`) is replaced like any other. A check of text
already published treats each placeholder in it as one unit, so replacing twice is replacing once. OpenCode's text is typed as it
is decoded (its JSON, the application's own text), so a field settles OpenCode's text, never text already replaced.
A published observation never changes. A subagent's node returned again (by `inspect`, a steer's or a stop's answer,
or an event repeating a state) is returned exactly as it was published, its progress, outcome and timestamp included,
before any guard or display policy sees it: no policy call, no rendering, so a policy failure never aborts it; the
runtime refuses a changed state without a newer one. Its title and objective cannot change once published at all (the
protocol keeps a collaboration node's identity; a node is published when it leaves the instance, so one built while the
credential set was being read is rendered again as it leaves), and neither can its outcome once set, its error message included: a
later observation of a terminal node (a call OpenCode reports after the failure) carries the outcome as first
published, never rendered or shown to the policy again. A credential learned after a node was published therefore
stays in what was published, and as soon as it is known the provider publishes a warning without the credential, so
the application can scrub its own copy: `opencode_credential_learned_after_identity` for the title or objective and
`opencode_credential_learned_after_publication` for the outcome's message, both kept for good, and for the progress,
which the node's next observation, from OpenCode's next event, renders with the credential replaced. The warning names
the node in `context.component` (its collaboration id) and the field in `context.operation` (`title`, `objective`,
`progress` or `outcome`), which no display policy rewrites; a policy that refuses its prose leaves the code, the node
and the field, with the withheld message. The turn never fails for it, and every other field, later text included, has
the credential replaced. A node first published once the credential is known (a
subagent's next execution) has nothing to keep: its title and objective are settled whole from OpenCode's own title,
then cut between units. A cached field published again (a call carried into the next turn, its start and its end) is rendered
again from OpenCode's text within its bound, in the kind the item was first published with, whatever OpenCode's MCP
catalog says since; an item whose details its publication still refuses completes with its identity, kind and status
alone, through no display policy and with no provider reference, with `opencode_item_details_withheld`. A warning (the
provider's own, or one of OpenCode's notices) never holds back OpenCode's other events: one the display policy refuses,
while the provider builds it from OpenCode's text or when it is published, is published where it stood in a fixed form
with its code and no content. A part's text reaches the provider twice, as
OpenCode's deltas and as the whole text OpenCode ends the part with: every delta advances the part's one position, the
ended text publishes only what extends past it, through the same hold, and nothing OpenCode sends for a part after its
end is published, so each character is published once and in OpenCode's order. An ended text that what streamed
carries whole (one leaving out a trailing run its deltas sent) publishes nothing more: it is compared at its native
position with what streamed, which the part keeps as text for its first mebibyte and its last 4,096 characters, and
as a digest between them. A shorter ended text ending past that first mebibyte and before those last characters is
the memory bound's one residual: nothing kept shows it is a prefix, so it is published whole, as a rewrite, and a
`runtime.warning` (`opencode_ended_text_unverified`) says so. Only text one channel provably lacks comes from the other. An ended text that does not extend what streamed (OpenCode rewrote the part) is published
whole, as a stream of its own, as the next item of the same kind ("…, as OpenCode ended it"), and the streamed item's
stream settles where its deltas ended: the protocol has no field for a text item's final value. A character OpenCode splits across two
deltas is published whole, and a NUL or an unpaired surrogate, which the protocol carries, is published as written. No
provider quota bounds a part or a turn: every character OpenCode sends is published, cut only into the protocol's
4,000-character deltas, and the provider keeps a part's last 4,096 characters and a digest of the rest rather than the
text, so memory does not grow with it. A turn plan holds what the protocol allows (100 steps of 4,000 characters, within the protocol's 32 KiB
event); a longer list is cut there, the step at the bound cut by the one fitter and ending in `…`, the rest left out,
with an `opencode_plan_truncated` warning, while a subagent's plan, which is text, keeps every step.

OpenCode runs subagents in the background, so a subagent's part can still be streaming when OpenCode ends the parent's
execution. Items belong to a turn, so that part's item ends there as the turn's segment of it (`completed`, which says
nothing about the part's outcome), and the part continues in the next turn's item with the same position and held
tail: nothing is flushed at the boundary, where it could expose half a credential. A text part's continuation item's
`providerRefs.itemId` is the first item's with `:continuation` appended; strip it to join a part's items in turn order,
and their text is OpenCode's text exactly once. The part's outcome comes only from the subagent's own evidence:
OpenCode's end of the part, or the end of the subagent's own execution, which ends what it left open (failed, or
canceled when interrupted). A subagent's text that arrives between turns, or before the next turn's prompt is
delivered, is published in the next turn. A cut (a crash, a stream failure, a close) ends carried parts in the turn
it cuts, their held tails resolved. A tool's native result text and error message stream as `command_output` for commands and
`unknown` for other tools, each result part a native value on the call's stream of that kind (an approval's preview
fields come first on the `unknown` stream), whose held text is published when the call's item ends, and the display
policy sees the text before it is split into protocol chunks. A snapshot field such as a title, plan or progress is
replaced whole. Every field that mirrors text a stream carries is derived from the stream: a tool item's command,
query and action summary show the call's input as its stream published it, and, before the stream has resolved it, as
the stream would publish it were it to settle then, scanned in the preview's order. A plan agent's answer becomes the
plan artifact as its stream published it.

The replacement is not a display policy: only the credential inside a field becomes the placeholder, the rest of the
field is published as OpenCode wrote it, nothing is withheld, and no OpenCode prompt is refused because a field carried
a credential. It rewrites only text, read from the protocol's own schemas: item kinds, statuses, states, enum members,
reason and warning codes, field names, timestamps and the ids the protocol validates by shape are never altered, so a
credential that spells part of one (`tool` in `dynamic_tool_call`, `completed`, `in_progress`) never makes an invalid
event; neither are a thrown error's codes and class name, while its message, cause and other fields are guarded as
text. A text field a whole replacement would grow past its bound is cut again by the one fitter, and text the
provider already fitted is only checked again for whole credentials, never judged again as a value that ends there.
Fitted text is a type of its own, an object holding the text and its spans, from the fitter to publication: a built
event, catalog, node or snapshot records where it holds fitted text, and a later guard rechecks only what it finds
there, between its spans. A string is never taken for fitted text because of what it says: every other string is raw
OpenCode text (a login's URL and code, OpenCode's JSON) and is settled whole by the fitter.
Machine identifiers and digests are not text: OpenCode's session id (in the binding and every event), message, part,
call and request ids, history anchors, configuration option ids, login method ids and OAuth attempt ids, the ids and
digests in OpenCode's own JSON (`id`, `sessionID`, `callID`, `sha256`), and a binary artifact's bytes pass verbatim,
never rewritten, aliased or refused, so a credential that happens to occur in one never breaks routing, resume, a fork
or a selection. The one exception is an optional identifier that is, as a whole, one of the instance's credentials: an
event's `itemId` or `requestId` reference of that kind is left out, the event published beside
`opencode_identifier_withheld` (content-free, naming the field in `context.operation`), after it, or before it when the
event ends the turn; a login attempt id of that kind is left out of the progress, with a content-free
`opencode_login_id_withheld` diagnostic (an authentication progress has no warning field of its own, and `error` would
report a failure the login does not have). The login continues, answered and cancelled by the application's own
attempt id. What the application supplied or hands back is never left out: its turn id, OpenCode's session id (and the
binding) and a history anchor.
A live request routes its choices through the provider's own local ids. Session metadata reaches the `sessionMarker`
as OpenCode holds it, so the identifiers the marker wrote compare verbatim.

Readiness reports the connections OpenCode itself lists (`GET /api/integration`): each provider's saved accounts and
the environment variables it found, copied field by field from an allowlist, never a credential value; the saved
accounts' keys the provider learns from `GET /api/credential` are only redacted, never reported. It also reports the provider of the model the instance
runs (OpenCode's configured model, else its default model) and whether OpenCode lists that provider as active
(`GET /api/provider`). OpenCode serves some models with no account at all: in a fresh home, OpenCode 2.2.5's default
model is its free `opencode/big-pickle`. A harness-login instance reports `missing_credentials` only when OpenCode
lists no connection and does not list that provider as active; sessions still open, and OpenCode's own error explains
a failed turn.

On the `providerEnv` route, `authenticationState` reports `api_key`. On the harness-login route, a successful login
binds the instance to that integration and credential ID. State reads use only that usable OAuth account. If a later
read cannot find it, the state is `unknown`. Another saved account, an environment key or a free model cannot
stand in for it. The binding stays in memory on this instance until another login succeeds. It does not change
OpenCode's configured model, select an inference account, or prove which account OpenCode will charge.

Readiness diagnostics show at most 64 connections. The state checks all connections on the relevant integration,
including those outside that sample. A login that finishes while being canceled binds its account as soon as
OpenCode confirms the save, even if the caller closes the reader at the prompt.

Before a login, the state uses the model provider's own `integrationID`. One usable saved account yields
`harness_login` and its label. Multiple possible accounts or a mix of an account and a variable yield `unknown`.
Environment-only connections yield `api_key`. An active model provider without a usable connection can still
run through OpenCode's own configuration and yields `harness_login` without an account label. An inactive provider
without a connection yields `unauthenticated`. A failed refresh cannot renew stale account evidence.

OpenCode's own provider logins are available through the runtime authentication port.

1. `listMethods()` refreshes OpenCode's integrations and lists the OAuth methods that finish without typing into
   OpenCode. Each has a `methodId` of the form `<integration>:<method>`, a native label and a `browser` or
   `device_code` flow. Discovery fails if the catalog exceeds 2,048 integrations or 256 eligible methods,
   since a partial list could hide an ambiguous choice. Use `opencode auth login` or `/connect` for key, form, pasted-code and command methods.
2. `start({ attemptId, flow, methodId })` rechecks the ID and flow against the live catalog and the selected
   integration before asking OpenCode to start OAuth. Without `methodId`, the same single method must still be
   available for the flow. A stale or ambiguous choice fails before the OAuth request. A plugin may offer login
   independently of the model currently configured. The interaction supplies an authorization URL or a verification
   URL and code.
3. Follow the yielded outputs. To confirm a login, the selected integration must list exactly one newly saved
   credential, and it must be a usable OAuth account. The attempt status has no credential ID, so this comparison
   cannot distinguish another client saving a single OAuth account concurrently. Avoid other logins on the same
   store during the attempt. The terminal output follows login cleanup and release of the auth store.
4. `cancel` before the first read returns `canceled` and the iterator ends without starting OAuth. For a started
   attempt the provider sends OpenCode's cancel and reads its status after the 204. A cancel caller still waiting
   receives the cancel's own result: `canceled` once the attempt is gone or its spawned server has stopped,
   `completed` if OpenCode already saved the account, and `accepted` while OpenCode's answer is unknown; an unread
   status keeps the attempt owned for a later check. A cancel of an attempt that already ended, read or not, returns
   that outcome: `completed` if OpenCode saved the account, else `canceled`. The attempt's terminal outcome goes to its
   reader once, and nothing else reports it. Once no reader is left to read it (it returned, threw or aborted), it is
   reported once, even when a cancel caller received the cancel's own result: as that cancel's settlement
   (`opencode_write_settled_unawaited`, `integration.oauth.cancel`) when OpenCode's cancel decided it, and otherwise as
   `opencode_login_outcome_unread` with its `authenticationStatus`. On the registry, a terminal the runtime's released
   reader had already pulled is the runtime's to report (`authentication_terminal_unread`).

Logins and sign-outs are serialized per OpenCode auth store: the data directory a spawned OpenCode uses
(`$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`), or the attached server. Every instance in the process on
the same store shares one owner. While a login is in progress on any of them, another login is refused with
`opencode_login_in_progress` and `signOut` fails with the same code, removing nothing; an unsettled sign-out refuses
logins with `opencode_sign_out_in_progress`. A login keeps the store until OpenCode settles its attempt, even after its
iterator has ended or its instance was disposed; the next login or sign-out on the store asks OpenCode once more first.
Concurrent sign-outs on one instance share the same operation. A different instance can join if it already
participated in that removal or its login binding identifies the same integration, credential ID and method. Otherwise it receives
`opencode_sign_out_in_progress` and must try again after settlement. Callers canceling the same login share one operation.
An already-aborted call rejects before starting work. A cancel caller that aborts while the shared native work continues receives `accepted`.
A sign-in reader remains live between reads and owns the OAuth write through response recovery and cleanup.
An abort ends its outstanding `next()` or `return()` wait while native recovery continues. Every cancellation the
attempt sends (at its expiry, as its reader leaves, or for a cancel caller) carries the attempt's outcome for its reader,
reported once through `opencode_write_settled_unawaited` once no reader is left, after the response or after the receipt
that follows it (the status and account reads, the login server's stop). A sign-out caller who leaves after OpenCode
answered a removal but before the result, or before OpenCode answered it, gets one such report for each removal.
Disposal waits for outstanding sign-in and sign-out work without taking it: a caller that leaves keeps its reports.

A start whose answer was lost (a dropped connection, a timeout or a 5xx after OpenCode may have created the attempt)
leaves no attempt id to cancel, and OpenCode 2.2.5 has no route or event that names one: it keeps OAuth attempts only
in its process's memory. On a spawned server the provider stops that server and then reports `failed`. On an attached
server the login iterator throws `opencode_login_start_unconfirmed`, and `cancel` returns `accepted`, until
`GET /api/info` reports another OpenCode process (`pid` or `hostname`); restart the server to release it. Until the
POST settles, disposal of the sending instance reports `opencode_instance_dispose_deadline_exceeded` with
`integration.connect.oauth` in `owed`. A start
OpenCode refuses with one of its declared errors (400, 401, 404) created nothing and fails at once.

`signOut()` is available on the harness-login route. It removes at most one saved credential with OpenCode's
`DELETE /api/credential/{id}`. After a successful login it targets that exact integration, credential ID and
credential method (`oauth`), even if the default model changes. Repeating sign-out keeps the same target.

Without a login binding, the provider reads the configured model from `GET /api/config`, falling back to
`GET /api/model/default` when no model is set. It uses `integrationID` from `GET /api/provider/{id}` to locate the
integration and checks its full account list through `GET /api/integration/{id}`. Multiple saved accounts without
a binding, a missing credential method or a method that conflicts with the login binding cause a new sign-out to
fail with `opencode_sign_out_account_ambiguous`. An unclear integration fails with
`opencode_sign_out_integration_undetermined`. An unknown connection type fails with
`opencode_sign_out_connection_unrecognized`. These checks run before any removal. Use `opencode auth logout`
to choose an account manually. Environment variables remain untouched.

A sign-out reports `completed` when the target account is gone. An unconfirmed removal returns `accepted` and
keeps the store reserved. An explicit retry from the original instance, an instance bound to the same account
or an unbound instance uses the original integration, credential ID and method. A different binding receives
`opencode_sign_out_in_progress`. If another instance settles the removal, the next `signOut()` on an instance
still awaiting confirmation returns the settled result once without another request. This includes cleanup
during host disposal. A later fresh sign-out on an unbound instance resolves the model integration again.
A successful new login on that same instance establishes a new binding for subsequent sign-outs.

An abort while waiting for the store or selecting the account fails with `opencode_sign_out_unavailable`.
Before the first removal, at least one caller must still be waiting. Once a removal has been dispatched,
a caller that stops waiting receives `accepted`. The same target stays reserved if the subsequent account
list contains a connection type the provider cannot interpret.

If OpenCode still lists that ID with a different or missing method, the retry returns `accepted` without another
removal and keeps the store reserved. A retry can remove the credential once the original method is visible again.
To resolve a persistent mismatch, inspect the account in OpenCode and use `opencode auth logout` if you want
to remove it. Call `signOut()` again to confirm the ID is gone and release the store. If another client recreates
a credential with the same integration, ID and method, the provider cannot distinguish it from the original.

When a native login attempt settles, every instance sharing its store discards earlier account and catalog
observations. This includes an unconfirmed save and cancellation of an attempt OpenCode has already forgotten.
Only a confirmed new OAuth account replaces a login binding. A refreshed list after sign-out or a conflict
during account selection also invalidates cached observations. A paused login reader still receives its original completion after sign-out
without restoring the earlier account. A session keeps the catalog it requested before the change, but that
response cannot replace the instance's newer catalog.

## Working directories and server modes

Each session runs in its own `cwd`, which must be an existing directory. `server` chooses how OpenCode runs:

- `{ kind: 'spawn' }` (default) starts one `opencode serve --hostname 127.0.0.1 --port 0` per session in the session's
  directory, with a fresh random server password, and stops it when the session closes. `limits.maxLiveProcesses`
  caps concurrent servers. `homePath` sets `HOME` and drops inherited XDG cache, configuration, data and state
  directories. Pass an explicit minimal `env` to replace the parent environment. Otherwise OpenCode still inherits
  variables such as `CLAUDE_CONFIG_DIR` and provider keys. The workspace, machine-wide managed settings, service
  account files and absolute paths can remain accessible. Use an isolated filesystem or VM when those must be
  separate too. The masking pass follows the native credential sources visible to that environment.
- `{ kind: 'attach', url, password?, stateDirectory? }` uses a server the application runs and never stops. The
  provider addresses each session's directory through OpenCode's own directory routing. `binaryPath`, `homePath`,
  `credentials` and `env` are refused in attach mode. A request from a session OpenCode places under another root, or
  does not hold for this session's directory, is another client's and is left for it; one from a session OpenCode has
  not placed within 2 seconds reaches the application.

`catalogWorkingDirectory` (default: the user's home) is where the provider asks OpenCode for the instance catalog and
logins.

### Inherited environment

A spawned server receives the caller's environment, or `env` in its place, plus `providerEnv`. OpenCode and every
tool, plugin and MCP server it runs can read that environment, so pass only what the harness should see. An
`OPENCODE_CONFIG*` variable you set reaches OpenCode as it would on your own machine; the provider sets none.

## What a session does

| Area | Behavior |
| --- | --- |
| Permissions | OpenCode's own replies are `once`, `always` and `reject`, labeled “Allow once”, “Always allow” and “Reject”. OpenCode offers `always` for nonempty saved patterns and keeps the remembered answer itself. An unreadable save list keeps remembrance available. The prompt shows OpenCode's action and resources within the protocol's bounds, preserving interior newlines and whitespace. When display or protocol bounds change the scope, `runtime.warning` with code `opencode_permission_display_altered` precedes `request.opened` on that request's OpenCode references. Its structured evidence lists altered, hidden, truncated and unreadable fields by name and counts omitted entries. The warning message remains readable under the application's policy. The application receives every native decision and OpenCode receives what the application chooses. If the request names a tool that already ended, a separate live item represents the approval. An unreadable presentation keeps the readable request data and options available where possible, with a marked fallback for an unpublishable request. |
| Request identity | Every permission and question reaches the application with OpenCode's own identifiers: its provider references name the OpenCode session that asked (`conversationId`) and OpenCode's request id (`requestId`). A reference the display policy refuses gets a stable provider-owned id derived from it. `request.opened` carries the evidence `{ sessionID, requestID }` from `permission.asked` or `form.created`. Where the session belongs never decides whether a request is shown. A subagent past the 256 followed sessions, a session OpenCode places under another root on a spawned server (every session on a server the provider spawned is its own), and a session OpenCode has not placed within 2 seconds each ask on a subject item of their own. On an attached server, a request from a session OpenCode places under another root, or does not hold for this session's directory, belongs to another client: it is neither shown nor answered. A request that reached the application before OpenCode placed its session stays the application's. |
| Questions | An OpenCode form becomes an elicitation request carrying OpenCode's title, message and fields within protocol bounds. The message has priority over the title. Choices beyond the protocol's 100 can be given as one's own answer. Fields retain their native optionality and answer types. Number and integer fields use text read with `Number`, and external fields offer confirmation after opening the URL. Field descriptions give answer constraints priority over defaults, placeholders and descriptions. A condition the provider cannot interpret leaves the field available for OpenCode to validate. Forms over 16 fields give required fields the first 15 slots and reserve the last for **Additional answers (JSON object)**. Its description fits every required field's complete key, type, options and constraints first, whole, before any optional field or notice; optional fields then leave room for the notice of what stays out. Titles and descriptions use the remaining space. The description counts omitted entries and says when any required details are missing; when that notice has no room left, the form's display mark before the request still names the cut. Unreadable fields also get the JSON answer field. The provider merges and validates the JSON and direct answers against the readable native fields before sending. The application's answers keep OpenCode's keys and values, including `__proto__`. Known invalid answers return `opencode_question_answer_invalid` and leave the form open. The application's cancellation invokes OpenCode's form cancel. |
| Plan mode | `interactionMode: 'plan'` runs the turn with OpenCode's own `plan` agent; the turn fails if OpenCode lists none, and with `opencode_plan_agent_unrestorable` before anything is written when there is no agent to give back (no member's choice, no agent the session holds and no OpenCode default). When OpenCode did not tell its agents in time and an agent to give back is known, `plan` is written and OpenCode decides: its refusal fails the turn. When the turn ends, however it ends, the session gets back the agent it held before the provider changed it, or, when it held none and followed OpenCode's default (OpenCode 2.2.5 cannot clear a session's agent), OpenCode's default as read at that moment, never one read before; when that read fails the session keeps `plan` and the next turn says so. A `opencode_plan_mode_not_restored` warning says when OpenCode did not confirm the agent put back, and close tries again. The bound session's todo list becomes the turn plan each time OpenCode changes it, and the empty list OpenCode reports when the list is cleared ("Todos cleared") is the empty plan. A subagent's todo list is its own, never the turn plan (see Subagents). |
| File changes | OpenCode's `edit`, `write` and `patch` calls are file changes, and every kind comes from OpenCode's own evidence, never a default: the call's result (`metadata.files`, each file's `status`, or, for a file without one OpenCode names, a `/dev/null` side of its diff's header), else the `metadata.files` preview of the permission OpenCode asked for that call (`source.id`), else the patch as OpenCode's own parser reads it (`*** Add File` `created`, `*** Delete File` `deleted`, `*** Update File` `modified`), else the one path the call was given, which only an `edit` (it never creates) makes `modified`; any other tool's path is `unknown`. A `write` is `created` or `modified` as its result says (`Created file successfully` or `Wrote file successfully`), else as its permission previewed it (`added` or `modified`). A move (`*** Update File: old.txt`, then `*** Move to: moved.txt`), which OpenCode names only as `moved.txt` modified, is `moved.txt` `renamed` and `old.txt` `deleted`: the Agent Protocol's rename names only the destination. A move onto its own path is an update. An edit or write approval shows the proposed change kind and each native diff on its subject before `request.opened`. The command, path, pattern, URL, query, subagent details or LSP operation and position that OpenCode shows when asking also reach the subject when the prompt resources do not already carry them. On success, the call publishes any new or revised result diff, preserving OpenCode's order. The proposed and resulting diffs use `file_change_output` and go through the display policy and credential guard before being split into protocol chunks. A rejected approval keeps its proposal visible and has no applied diff. |
| Subagents | OpenCode's child sessions become collaboration nodes; their requests and usage belong to the turn, and a resumed session finds its existing children. Everything a subagent does that the bound session's mapping publishes is published the same way, in OpenCode's order, as the subagent's own items of the running turn: its text and reasoning, each with its own content stream and OpenCode's exact chunks, its tool calls and file changes, compactions and retries. Each carries the subagent's OpenCode session as its `providerRefs.conversationId`, and none changes the turn's plan, agent or outcome. A subagent's todo list is a `plan` item of the subagent, one for each list OpenCode changes, whose `plan_text` is one line per step: OpenCode's own marker for the step's status (`[x]`, `[>]`, `[-]` or `[ ]`) before the step's text. A subagent's answer from OpenCode's `plan` agent stays its own message; only the bound session's is offered as the turn's plan. A request a subagent opens names the subagent's own tool item. If OpenCode ends the parent execution and the connection stays open, a running child tool closes its current item as a segment and continues in a later turn's item. The continuation appends `:continuation` to the first item's `providerRefs.itemId`, keeps the tool's earlier evidence, and takes its outcome from the child's own evidence. A cut or the child's own execution end closes carried calls with the evidence available then. A node's title and objective are OpenCode's title for the session, for every execution of it. A subagent's node always names its parent's running node: when the parent has none yet (a restored parent that has not run in this session, or whose last execution ended), the parent's node is published first. OpenCode has up to 2 seconds to place a session first seen in an event. Its events hold their place in the connection's queue during the lookup. If the lookup expires, its requests reach the application without subagent attribution; its other content requires a known descendant. A running subagent can be steered (OpenCode's steer delivery into its own inbox, taking what a prompt takes) and stopped (OpenCode's interrupt). A steer uses OpenCode's inbox events for delivery evidence. A steer completes once OpenCode delivers it into the subagent's running execution (or its first one, when OpenCode created the subagent and has not started it yet), within 30 seconds while event reads continue. A full ingress queue returns `opencode_collaboration_steer_unconfirmed` as soon as OpenCode acknowledges the steer if the delivery event is still behind the backlog. The provider keeps the inbox entry to match the delivery when reads resume. When that execution ends first, or the wait passes, the provider cancels the entry in the subagent's inbox and the control fails: `opencode_collaboration_steer_not_consumed` when OpenCode confirmed the cancel, `opencode_collaboration_steer_unconfirmed` otherwise. A subagent OpenCode already stopped is not steered (`opencode_collaboration_steer_inactive`), since OpenCode would run the steer in an execution of its own. A stop is reported `canceled` after OpenCode reports the target execution interrupted or acknowledges that it interrupted the execution and its active-session list confirms inactivity. A stop waits for evidence for up to 15 seconds while event reads continue, or returns `opencode_collaboration_stop_unconfirmed` promptly if a full ingress queue blocks confirmation. A different terminal outcome returns `opencode_collaboration_stop_settled_otherwise`; missing evidence returns `opencode_collaboration_stop_unconfirmed`. OpenCode lets an application neither start nor close a subagent of its own. |
| Usage | View `opencode-session-tree-bound`, a lower bound that includes child sessions. An interrupted turn still reports what OpenCode had counted. |
| Retries | OpenCode's own retry of a model call (`session.retry.scheduled`) is the turn's `runtime.retrying`, with OpenCode's attempt, the delay until its next try, and a category from the status it got (429 `rate_limited`, 503 or 529 `overloaded`, another error status `provider`). A prompt another client cancels before OpenCode delivers it ends the turn `canceled`. |
| Manual compaction | `compact-session` consumes OpenCode's own compaction events, deltas included. Subagent updates and requests stay in the same in-memory ingress queue, in their original order for the next turn. If retained events fill the queue before the outcome arrives, the provider closes any open compaction item as `failed` and returns `accepted`. Success requires OpenCode's compaction end followed by its execution success. A compaction aborted before its request was sent sends nothing and leaves the server, and any subagent still running, as they were. |
| Environment | Each session reads its OpenCode's skills, agents, commands and MCP servers; the instance reads them for a working directory before any session (`workspace_discovery`), from an OpenCode started for the read or the attached one. |
| Steering | OpenCode's own steer delivery into the turn's session, sent only while OpenCode has accepted the turn's prompt and has not ended the execution that delivered it. A steer takes what a prompt takes: text, images and content references. It is `delivered` only when OpenCode delivers it into that execution (see "What the host relies on"). |
| Images | Up to 6 local PNG, JPEG or WebP files per turn or steer: 3,932,160 bytes each, 23,592,960 in total, 2,000 pixels per side, 4 megapixels. A turn or steer with images fails with `opencode_image_input_unadvertised` when the session's current OpenCode model lists no image input. |
| Content references | A reference to a skill or agent the session's environment lists becomes the prompt's own `skills` (OpenCode loads the skill's instructions) or `agents` (OpenCode's mention of the agent, by its id). Up to 8 per prompt, without arguments. A reference to content OpenCode no longer lists fails the turn with `opencode_content_reference_unknown`, or rejects the steer, before anything is sent. |
| Branching | `branchSession` through a turn is OpenCode's own fork (`POST /api/session/{id}/fork`), which copies the history before the next turn's prompt; each completed turn publishes its prompt's message id as the history anchor. A branch through the last turn copies everything. The branch is refused, creating nothing, when this OpenCode does not publish the fork route or no longer lists the turn. |
| Revert | Three session operations use OpenCode's own revert: `revert-last-turn` stages the turn before any staged one (with its files, where OpenCode keeps snapshots), `undo-revert` cancels the staged revert and keeps every turn, and `keep-revert` commits it, deleting the reverted messages. The next prompt also commits a staged revert, as OpenCode 2.2.5 does, so only `undo-revert` before that prompt keeps the turns. `undo-revert` and `keep-revert` fail with `opencode_revert_nothing_staged`, sending nothing, when OpenCode holds no staged revert, and report what OpenCode's own message list then shows: `keep-revert` fails with `opencode_revert_cancelled_elsewhere` when the turns are still there, and `undo-revert` with `opencode_revert_kept_elsewhere` when they are gone, as when another client changed the stage first. A `keep-revert` or `undo-revert` OpenCode answered whose message list then cannot be read is `accepted`: OpenCode took it, and its list did not say which way the stage went. Each fails with `opencode_operation_unavailable` when this OpenCode does not publish the route. |
| Account quota | With `OPENCODE_API_KEY` in what a spawned OpenCode receives: OpenCode Go usage, read with that key. Otherwise: OpenCode's own usage limits for the OpenCode Console workspace it is signed in to (Go allowance as included windows, Console budgets as extra spending windows in USD), `inapplicable` when it is not signed in or does not publish the route. A budget covering `all` applies to the account; one covering `models` applies to the models OpenCode lists, each once (none, or more than 32, is `unknown`). |

## Configuration

Instance readiness, configuration, input capability, and authentication state reads check the caller's signal before
sending requests. An abort ends the caller's wait while the instance continues to own any probe shutdown.

`listConfiguration` returns three fields from OpenCode's own catalog: `agent`, `model` and `variant`. Each starts with
`opencode-default`, labeled `OpenCode default (<name>)`, which leaves the choice to OpenCode's own configuration; then
the session's current choice; then the options OpenCode lists, at most 100 per field. Choose a field when opening a
session: `configuration: { model: 'anthropic/claude-sonnet-4-5' }`.

Explicit model options carry their complete `variant` menus in `dependentOptions` when OpenCode supplies them and the
catalog can represent them. A menu containing only `opencode-default` means the model has no concrete variants.
OpenCode reports no default variant per model, so menus carry no `defaultOptionId`. Use the flat `variant` field of
the same catalog when a menu is unknown. The `opencode-default` model option also uses that fallback. The flat field
lists the variants of the explicitly selected model or, when the model selection is `opencode-default`, of the model
the session's own record holds, read as the catalog is listed (OpenCode's reported default model when it holds none),
plus a retained variant choice. That read uses the session's server only while it runs, never starting one; with no
server running, or a record it cannot read, the model is unknown and the field offers only `opencode-default` and the
retained choice. A concrete variant selection there is admitted against the same live read (`opencode-default` takes
none), and its write reads the record again: a variant the model the session holds does not offer, at either read,
fails the selection with `opencode_variant_not_offered` and nothing is written; an admission read that fails fails the
selection with OpenCode's reason, or with `opencode_provider_session_closed` when the session's close cut it short,
nothing written either.

Every write of the session's model (a turn's start, a selection, a plan turn's entry and end, close) checks the variant
it would carry against that model's menu in the catalogs its own job read from the session's server: the model's own
row (its provider and model ids both the pair's), or the read's default-model row when OpenCode answered the model list
with a list, when the row's list is complete and every id offerable. A variant the menu lacks is left
out: the model is written with OpenCode's literal `default`, so OpenCode applies its own variant, and the write says
so with `opencode_variant_not_sent` (in a selection's `outputs`, as a turn's `runtime.warning`, a plan turn's end
included, or as a close diagnostic). OpenCode default and an absent variant are never checked, and an unknown menu (no
row, an incomplete or unofferable list, or a model list that went unread or came back without a list) leaves the pair
as before. A warning counts as told only once the instance hands it to its caller: a turn output its reader's pull
resolves with, or the selection result it is part of (a pull or selection whose wait its caller cancels first tells
nothing, and the next operation that leaves the variant out warns); close reports through its diagnostic. Each
warning is in a fixed form where the display policy refuses its text. The check comes
before the comparison with what OpenCode holds, so a session holding a pair OpenCode cannot run (its turns fail with
`provider.no-route`) is written again at its next write, and a pair OpenCode already holds in that form is not.

Selections stay the application's intent: the catalog keeps showing the selected variant, and switching back to a
model that lists it writes it again. The application's own choice is warned about once per session, model and
variant; a put-back of what the session held by every operation that makes it (a plan turn's end, close, selecting
`opencode-default` for the last setting, or any write that puts it back); and a later write that finds it already held
once each time the model returns to OpenCode default, unless that return already warned. A concrete variant selection
whose target model's menu lacks it at the selection's own read (a listing that has gone stale, or one with no menu for
that model) fails before anything is written, with `opencode_variant_not_offered`; selecting the current variant again
completes and writes nothing. A warning names the model and variant only by option ids the catalog publishes, with a
generic phrase in place of any other. A put-back that left its variant out is partial: a plan turn's end keeps its
result, with no `opencode_plan_mode_not_restored`, and close settles it as a value it kept.

One owner per session (`sessionOwner.ts`) admits the session's work, acquires every server and session it needs, and
authorizes each request that may change OpenCode's state as it is handed to the transport, with nothing awaited in
between: a turn, an operation or a selection, one at a time, is reserved the moment it is asked, before the
application's callback, so a turn asked from a selection's callback is refused as busy (`opencode_session_busy`). One controller
(`sessionSettings.ts`) writes the session's agent and model, its variant included: a turn's start, a plan turn's end,
a selection and close each queue behind the one before, so OpenCode receives their writes in order, and close's last.
Close ends admission once (asked again, from a listener of the work it stops say, it joins the same attempt): work
asked after it is refused (`opencode_provider_session_closed`) and work not yet sent is revoked, so nothing is sent
after it but close's own put-back, withdrawals, interrupts and refusals. Whatever step the stop reaches work at, the
application is told that one stop: a call it refused or cut short fails with `OpenCodeProviderSessionError`
(`opencode_provider_session_closed`, what it cut short its cause), a turn it stopped before its prompt ends canceled
with that reason, and a selection that ends then, at any stage before its write, is a failed result with that code, the
session keeping its previous configuration; the session
environment acquires no server once close began. Work already sent is settled by OpenCode's answers, which close reads
before it lets the connection go: nothing aborts a request on the wire. Every public call that sends a write (a
session's creation, a selection, a compaction, a steer, a request's answer, a revert, a sign-in or sign-out; the
census by TypeScript's checker in `tests/writeCensus.test.ts` and `tests/cleanupCensus.test.ts`, with a run-time census
over the suite in `tests/support/sendCensus.mjs`) answers its caller at once at its abort, and the write is the instance's from
its dispatch until it settles by the one settlement model in the transport's primitive (`transport/client.ts`):
answered by OpenCode's answer (any status), by a read-back that shows its effect, or by OpenCode's own events showing
the work ran; unanswered only by the verified exit of the process that received it, once that process's output was
read to its end (a spawned OpenCode's exit, its event stream read to its end however long that takes; the provider's
own stop terminates OpenCode first and reads the stream to its end past the exit, delivering nothing). A transport error
settles nothing (a refused connection included: a rejected send is no proof OpenCode did not receive it), and a read-back
that does not show the write's effect decides nothing while that process lives. A stop or a disposal ends the wait for
a read, and any of them keeps a request from being sent. A spawned OpenCode is signalled to stop only once Node's HTTP
client has written, answered or failed every request it holds for that server (`transport/unwritten.ts`): Node 24 throws,
uncaught, writing a request to a connection its server already reset. A write has no timeout of its own. An attached server's exit is
never observed: the application runs it, its release is no exit, and another process answering at its URL (a proxy
switched) proves nothing of the first. So an attached server that never answers or exits leaves a write it took with no
answer owed for good. Close owes every write its session sent to its end, an opening's cleanup and its retry every write
the opening sent, and disposal every write its sessions, openings and attached servers sent; at its deadline, each
returns the deadline's failure naming the operations still owed (`owed`, operation names only), work owed rather than a
failure of OpenCode's, which a later close or disposal settles.

A prompt or steer carries a unique token in OpenCode's prompt metadata. The provider uses the inbox ID from the
enqueue or delivery event to read the queued user payload or delivered user message. A matching token identifies the
write and lets its turn publish even while the HTTP response is open. If OpenCode omits the token or the read fails,
the provider continues to owe the write until its own answer or the receiving process's verified exit. Another
client's turn can therefore finish on an attached session while the provider's prompt remains owed. A compaction uses
its native request ID. A user interruption of the exact running execution can settle a root interrupt on a spawned
server. On an attached server another client can cause the same interruption, so its event alone cannot settle the write.

Each session write registers with the operation and application callers it serves at dispatch. A prompt or compaction whose
HTTP connection resets can still complete for its waiting caller on OpenCode's own admission and execution events.
The turn reader returns on its own abort both during admission and after acknowledgement, through either driver.
On an attached server the inbox keeps collecting late evidence so cleanup can identify the entry. Permission and
form replies return `delivery_uncertain` when their caller aborts while OpenCode's receipt is pending. A concurrent
close or disposal can keep waiting for that receipt. Each steer owns its prompt and withdrawal.
Each public cleanup pass owns the DELETEs it sends. Close and disposal can join an interrupt teardown already
dispatched, including after an internal close deadline. A close caller's own signal bounds its wait separately
from the shared cleanup deadline. Binding and execution observers report throws or rejected promises through
`opencode_application_callback_failed`, and the native operation keeps its own result. If a write settles after its last application caller leaves, the provider
reports its native outcome once through `opencode_write_settled_unawaited`. One that settles while callers wait is carried
by the next result handed to any of them, or the next output a reader reads (an operation's outputs to its `onOutput`
are not its result). If they all leave first, during the provider's own work after OpenCode's answer (reading its body,
a status or account read, a server's stop), it passes to application callers who joined since, or is reported once as
the last of them leaves. The moment a caller leaves decides who it belongs to. A caller that leaves on its own (its
abort, `return()`, `throw()` or deadline) before any close or disposal joined its write keeps that one report whatever
follows: a close whose caller stays or leaves, the registry's own close after a turn reader's `return()`, or disposal.
Close and disposal only wait for a prompt, steer, compaction, selection, revert, request answer, opening or sign-out,
and never take it that way. Their teardown joins an application's interrupt as its own only when it reaches that
interrupt (the teardown's interrupt is shared): on an attached server after its active-session read, on a spawned one
only while close has settings to put back. Its caller leaving after that leaves it close's own; one leaving before keeps
its report. A caller close itself answers hands its write to close's callers: a turn reader or an operation caller the
registry releases with the session's own close reason because it is closing the session (they join a moment later),
or one whose running operation close stops and answers with that stop. Any other call aborted with a close reason,
another session's included, is its caller's own departure. So does a write whose callers all received their results before it
settled, settling while close observes the session. Close's callers decide such a write: it is reported once only if
they too leave before close returns. Close's own writes (its interrupt and any it joined, its restore, its withdrawals and refusals, and the
provider's cleanup a departure started, once close observes it) owe close's callers who leave one report of close's
outcome, carried by whichever of them settles first; a close caller who stays receives close's result instead. Every
close and disposal of a session owns these writes together, each attempt's withdrawals included: while any of their
callers waits, it receives a settlement, and only when all have left first (a deadline return counts as leaving) is it
reported, once: one report of close's outcome when a close caller is among them, in whichever order they left. Without a close, each cleanup write a departure started is reported once. A login's outcome follows its own rule
(Authentication). No settlement is reported twice. Background writes settle quietly.

Every close, disposal, stop and cleanup retry uses the same attempt controller (`cleanupOwner.ts`, `tests/cleanupCensus.test.ts`).
An unawaited-write diagnostic identifies the operation and records either the HTTP status, evidence of the write's
effect, or an unanswered write after the verified process exit. A session OpenCode created after its
opening gave up is the host's to bind or remove. An opening's caller is answered at its
abort, or at close's deadline if its cleanup is held, with the cleanup error whose retry joins that cleanup; the
cleanup stays the instance's disposal's until it ends. On a spawned server a read-back of the value written can settle a reset settings write
while it is still the latest write to that setting and no earlier unanswered write requested the same value.
On an attached server the same value can come from another
client. Close reports a restore with a lost response as `opencode_setting_unconfirmed` and continues to owe the
write. A subsequent dispatch reports the earlier unsettled write as superseded (`opencode_setting_write_superseded`) and leaves it in the ledger until settlement.
For a restore still in progress, its event stream lost, or a read past its timeout, settles nothing, the connection staying for what OpenCode has yet
to answer, neither its owner nor the instance's disposal stopping a server a put-back still waits on; a stop asked
while a prompt's answer is on its way reaches that prompt's entry once OpenCode holds it; a write OpenCode answers after close began holding as written, so close puts back what it applied, and one
OpenCode refused being none of the provider's, so a value another client set meanwhile stays; an application's answer
OpenCode took is delivered; a prompt OpenCode accepted, its answer overtaken, is
withdrawn from OpenCode's inbox. Each close or disposal attempt sends its own DELETE for every pending entry it
can identify within its deadline, including entries identified during that attempt. This works while an earlier DELETE
is still on the wire. An unidentified admission stays owed while cleanup withdraws the entries it can identify.
An interrupt asked before the turn's prompt was sent, from the turn's own pre-send
callback included, stops the turn there: the prompt is never sent, nothing is interrupted, and the turn ends canceled.
Close stops the operation in flight and waits for it to end through its own teardown (OpenCode may still run a
compaction, which reads the session's settings): from close's first call a compaction no longer waits on the
application's output callback, which still receives what it publishes, in order, and close no longer waits for the
compaction once OpenCode's part of it ended. A live operation caller waits for its start callback and every output
callback, including usage. An abort ends the raw driver's wait while native cleanup and any in-flight callback finish
independently, the caller's item closed for it. Output OpenCode delivers after that abort returned (the closing item,
its `usage.observed`) still reaches the operation's `onOutput`, in order, since nothing OpenCode delivers is dropped: on
the raw driver directly, and through the registry, which joins a callback already in progress before returning the
abort and then validates and delivers the later output to the same `onOutput`. Once the session's stop begins the
registry refuses OpenCode's output and itself completes, as `canceled`, each item the callback saw start and not end.
At the ingress bound,
a dispatched compaction can return `accepted` after native cleanup takes
ownership, leaving late evidence available to later turns. A failing application callback produces the `opencode_application_callback_failed`
diagnostic once per failure and still receives every later output; through the registry the runtime reports it through the
instance's `reportApplicationCallbackFailure`. The runtime's refusal of an output it never handed the application is not
reported as the application's. The caller still receives OpenCode's operation or selection outcome. A completed compaction's result carries OpenCode's own summary
(`outputText`, through the display like OpenCode's other text, at most 4,000 characters), the generic sentence only
when OpenCode sent none; the summary's stream has no protocol item, so only its final text is published. Close settles the turn OpenCode runs
(below), and only then puts values
back, OpenCode started again for it if it must be (a spawned OpenCode that exited, say): through the replacement a
start in flight brings up, or its own when that start ended with the work close stopped. It reads OpenCode's catalogs
again first, so a setting found absent goes back to OpenCode's default as it is now, and reads the session again just
before each later setting's write, so a value another client set meanwhile stays theirs, and one it cannot read again
is not written but reported not restored. A request of close's that finds its server gone, at any point, the read
that confirms ownership included, reaches it again (attached) or starts it again (spawned), pausing between tries, until
close's deadline; a start OpenCode refuses (a session it no longer holds) ends the trying. Every other step of close's,
the turn's interrupt and the teardown's withdrawals, reads, interrupts and release, is done again the same way whenever
it fails, until the deadline; only a refusal OpenCode gave (a 4xx answer) ends it sooner, and so does an OpenCode
the provider could not stop (`opencode_process_termination_failed`, its stop having escalated to `SIGKILL` and waited):
the stop stays owed, so the next close or disposal stops it again, and a session is never reported closed while the
OpenCode it could not stop runs; a stop that fails after close returned at its deadline stays owed the same way, so
closing again stops it again rather than answering from the earlier attempt. One deadline, from close's
first call, bounds close once at its public boundary, the last thing between the caller and its result:
`limits.closeTimeoutMs`, by default twice `limits.serverStartTimeoutMs` (60 seconds without either). A failure close returns waits for a credential refresh in flight
no later than that deadline, a refresh that starts while the failure is on its way out included; past it, it leaves
with its class and codes, its message and native details withheld.
Close returns at the earlier of its work's end and the deadline; past it the work goes on, always observed, and only
decides what it still starts by it (no write or reach starts once it passed). A restore still unanswered at the
deadline is reported unconfirmed (`opencode_setting_unconfirmed`), once however many close deadlines pass on it, never
lost: its receipt still settles from OpenCode's answer, reported once as what OpenCode then holds says, a refusal or a
report that does not show the values back as not restored (`opencode_settings_not_restored`), a value OpenCode still
holds that close could not put back (OpenCode's own default unread, `opencode_default_not_restored`) as that alone,
and only a report that shows them back, or a session that no longer holds anything of the provider's, as
`opencode_settings_restored_late`. That is the put-back's one late report: its writes' own
`opencode_write_settled_unawaited` is made in its place only when a write's server exited, when OpenCode's report
tells close nothing new (unconfirmed again), or when the put-back left a variant out, and neither is made for a
settlement a waiting disposal's or later close's caller received, or that close's outcome already carried for its
callers who left. A variant the put-back left out is reported apart, once, as `opencode_variant_not_sent`, whatever
the put-back's outcome and past the deadline too. Close
resolves only once its cleanup completed: one whose teardown or server stop
is still going at the deadline (an attached teardown not yet confirmed, a spawned server still in its grace) fails
with the retryable `OpenCodeTeardownError` (`opencode_close_deadline_exceeded`), the work owed and going on, so no
caller takes owed work for done; a retry joins the work still running with a budget of its own. OpenCode's own shutdown is never cut short to meet the deadline:
a spawned OpenCode gets its normal grace after `SIGTERM` (`limits.terminationGraceMs`, 5 seconds without it) to stop
the tools it started, its process group stopped only after it. Every server the instance spawns or attaches, a
replacement close starts included, is owned by one registry from its spawn or attachment until its exit (a
connection's release) is observed, held for whoever launched it (a session, a close, a probe, a login) from that
registration until its owner's own stop; disposing the instance waits for each of them, a server registered meanwhile
included, and does not end while a close, an opening, a probe, a login, a sign-out or a quota read that can still start one runs,
a sign-out's removal keeping its server until OpenCode answers it.
It wakes for every registration and every stop's end, so it stops each server on its own, trying a failed stop again
at once, up to three times, whatever another server waits for (each drain, and each server's stops, are attempts of
the one cleanup owner, which alone tries a stop again, each try waiting again for the server's hold and receipts), a stop that returned before the exit waited for until
the exit is observed, and stops one a put-back's receipt keeps (an answer OpenCode owes close) only once that receipt settled, past
disposal's deadline too, so an open receipt settles only by OpenCode's answer or its server's own exit. Admission to the
registry ends only at its seal: the step that finds nothing left to acquire, stop or wait for, every close, login,
quota read and probe ended without failing, ends it with nothing awaited in between; after it a server is refused
(`opencode_instance_disposed`) and stopped by whoever started it. A stop that failed every attempt, or a close still
owed, leaves admission open, so a retry of it may start the server it needs and a later disposal stops it. Disposal has its own deadline:
`limits.disposeTimeoutMs`, by default close's and, for an instance that spawns OpenCode, its grace and kill wait (2
seconds) for each of those stops. It is armed, and the disposal published, before any of its steps runs, so a disposal a
step's listener asks for joins it. It returns by then whatever a read
or callback waits on (`opencode_instance_dispose_deadline_exceeded`, content-free); past it the cleanup goes on,
observed, a server still stopping the registry's until its exit is observed, and one its kill did not stop reported
(`opencode_process_termination_failed`). Disposing again joins the cleanup still running, with a deadline of its own,
and runs it once more if that fails. Concurrent close callers share the cleanup and each waits with its own signal.
A close or disposal still joining a write counts as a waiter for its response, including session creation, fork metadata,
interrupts and sign-out. A sign-out caller who receives a definitive result has received its receipt even if the server's
output is still draining. Disposal starts every owed stop, join and receipt at once: the sessions' closes,
the logins, quota and probes ending, and the registry stopping every server no session holds; a server a session
holds is stopped once the session lets it go or every close ended, and a close owed past its own deadline is asked
again, joining its work, until disposal's. It resolves only once its cleanup completed. An attached connection is released only once the session's teardown it owes
settled: an interrupt OpenCode failed fails its stop, so the registry keeps it and each later disposal interrupts again
until OpenCode reports the execution ended. A restore OpenCode refuses
leaves the other setting's to go on; one OpenCode refused, ignored or did not confirm, a session record OpenCode
answers without the session, and a reopening that did not reach the session in time, are reported
(`opencode_settings_not_restored`, `opencode_setting_unconfirmed`). A plan turn's end puts back only what the
provider still holds: a value another client chose, and one OpenCode already held, stay; it never sends a configuration selection still pending, which the next
turn's own requests carry: plan mode's agent goes back to the member's accepted choice or the session's own value, so a
pending agent never makes a plan turn over an unreadable one restorable (`opencode_plan_agent_unrestorable`). A reader
that returns early from a turn OpenCode still runs has it interrupted and settled, its plan mode put back, before the
session takes other work. The controller holds what the member chose, as OpenCode accepted it: a selection becomes the
session's configuration only once OpenCode reports holding it, and one OpenCode refuses changes nothing. The provider
writes a setting to OpenCode's session only when a member chose a value, or plan mode needs OpenCode's
`plan` agent, and the session holds another value. `opencode-default` leaves whatever the session holds, whether
OpenCode's own value or one another client set. A value the provider wrote goes back, once nothing asks for it, to what
the session held before the provider's first change, or to OpenCode's own default when it held none: plan mode's
agent when the turn ends, and every value the provider still holds changed (a member's model included) when the
session closes, OpenCode started again for it if it must be. OpenCode loads a session's agent and model at each step,
so nothing goes back while a turn of the session may still run: close interrupts a turn OpenCode is running and waits
for OpenCode to end it before putting values back, a turn close stops after its prompt was sent has its connection torn
down first (its outcome is uncertain), and either is torn down when OpenCode does not confirm the interrupt; values go
back after that, on OpenCode started again or reconnected, and close resolves once OpenCode has answered. A teardown
that fails puts nothing back and is reported (`opencode_settings_not_restored`). A plan turn OpenCode is running that
is canceled is interrupted the same way before plan mode goes back; one OpenCode may still run keeps plan mode, with
the `opencode_plan_mode_not_restored` warning, for close to put back. A plan turn whose prompt was sent but never
answered (its receipt lost to a reset or a cancellation) may be running too: it is stopped with its connection, as
close stops one, and plan mode goes back at close or the next turn. OpenCode's agent, provider and model ids are
plain strings (2.2.5's own schema), read by that one rule wherever the provider reads them, catalogs and a session's
read-back alike, so an agent such as `révision` is offered, applied and put back; the catalog offers those the Agent
Protocol can carry as an option id. A setting OpenCode reports in another form is unreadable: never written back and
never replaced by OpenCode's default. A plan turn over one is refused (`opencode_plan_agent_unrestorable`), a variant
over an unreadable model is not applied, selecting `opencode-default` where it would put one back is not applied (a
failed result, `opencode_setting_unreadable`, the session keeping the member's choice), a turn that would put one back keeps the provider's value and says so
(`opencode_setting_unreadable`), and close leaves it as it is and reports it as a diagnostic, as it does a value it
keeps because OpenCode's default is unknown (`opencode_default_not_restored`). Each write is recorded before it is sent, since OpenCode
may apply one whose answer never arrives (a timeout, a reset): only a write that never reached the transport, or
OpenCode's refusal before applying it, undoes the record, and OpenCode's report settles the rest. A stop or close ends
only what is not yet sent: a write handed to the transport waits for its answer, and OpenCode's report after it settles
the job, a stopped turn's included. A matching read-back can establish ownership on a spawned server while the
write is current and its effect is attributable. A lost receipt on a shared attached server leaves ownership
unconfirmed, even if OpenCode reports the requested value. A write a stop or close kept from
being sent is unsent, neither refused nor lost: nothing goes back for it, a value another client later sets to it
stays theirs, and a configuration selection it would have carried stays pending for the next turn. It goes back only once OpenCode reported holding the provider's value, and
never once another client has replaced it. A selection whose write OpenCode answers with a refusal, which 2.2.5 sends
before applying anything (`400` payload validation, `401`, `404 SessionNotFoundError`; its switches validate no agent or
model), is a failed result with OpenCode's status and error tag (`OpenCode refused the selected setting (HTTP 404,
SessionNotFoundError)`), the session kept usable on its previous configuration. Only the write's own answer is a
refusal: a write OpenCode answered whose read-back then fails completes as possibly applied, held as the provider's
value until OpenCode reports otherwise (so close puts it back), and the next turn carries a
content-free `opencode_setting_unconfirmed` warning for that setting, once; OpenCode's next report settles the write,
and a later write of the same setting that OpenCode reports drops the warning. A value put back as
OpenCode's default is no choice:
the session still follows OpenCode's default, so before each later turn, plan mode's or another, the session takes
OpenCode's default as read after the turn before when it changed since, and a later plan turn puts that one back; a
switch OpenCode refuses leaves it following. A member's explicit selection of a concrete value is a choice even when it
equals OpenCode's current default, and ends that, as another client's value does: only no selection, or the
harness-default option where the catalog offers one, follows OpenCode's default.

## Display policy and diagnostics

OpenCode's text is published as written (with the instance's credentials replaced, as Authentication describes):
assistant text and reasoning, tool names, commands and queries, plan steps, question titles, labels and descriptions, a permission's action, resources and saved patterns,
subagent titles, configuration labels and environment names keep OpenCode's characters, interior newlines and
surrounding whitespace, bounded only by Agent Protocol limits. Streamed text is cut into protocol chunks. Fields the
protocol carries as canonical text (item details, configuration, environment and authentication labels, subagent
titles and objectives, approval prompts) lose only their surrounding whitespace, and authentication labels, which the
runtime takes as single-line text, also have control characters turned into spaces.

Pass `displayPolicy` (for example the kit's `createRedactingDisplayPolicy()`) to decide what the application sees. The
policy is called once per OpenCode value, with OpenCode's raw text before any bound or chunking, and what it returns is
published as it returns it. Its context's `field` names the value: `content.text`, `content.reasoning`, `tool.title`,
`tool.name`, `tool.command`, `tool.query`, `tool.action`, `tool.server`, `plan.step`, `question.title`,
`question.field.label`, `question.field.description`, `question.field.placeholder`, `question.field.url`, `question.field.hint`, `question.hint`, `question.message`, `question.option.label`, `question.option.description`,
`permission.action`, `permission.resource`, `permission.pattern`, `model.label`, `model.description`, `agent.label`,
`agent.description`, `variant.label`, `configuration.default`, `configuration.label`, `collaboration.title`,
`collaboration.objective`, `environment`, `authentication.account`, `authentication.integration` and
`authentication.method`. The publication pass uses the Agent Protocol schema to find provider-written display text
and calls the policy with the field `display`. Protocol classifications, correlation values, error codes and error
context keep their meaning. The pass preserves what the display already produced, including composed approval prompts,
their `always` explanations and the provider's request marks. A changed or fitted form publishes
`opencode_form_display_altered` before `request.opened`, with the same structured evidence as a permission mark. It names
the affected form prose, fields and options by native position and counts omitted mark entries. `question.field.hint` and `question.hint` describe what
the protocol has no place for (a number's range, a format, a condition, a count of fields or choices) and pass through
the policy once with OpenCode's values in them.

The policy is never called on identifiers, references, digests, protocol values or catalog option ids, so no policy
can alias, omit or refuse a reference, a request or a catalog option. A label the provider takes from an id or a key,
because OpenCode itself shows the id or key as the label, is display text and goes through the policy and the fitter
like any label: a bare catalog id such as `openai/gpt-6.2-sol` as `configuration.label`, a variant such as `low` as
`variant.label`, and an untitled form field's key (OpenCode's TUI labels a field by its title, else its key) as
`question.field.label`. The id or key itself still passes verbatim, as the option id, in the reply OpenCode receives,
and never reaches the policy. A label the policy refuses, or throws on, keeps its item or option with a fixed
content-free label, its id as OpenCode wrote it; refused warning prose keeps its provider references. A workspace path is published as
OpenCode wrote it, its credentials replaced, and never shown to the policy. A plan's Markdown is asked once and offered as an artifact, byte for byte, only when the policy shows it as written. A
native request always opens.

`onDiagnostic` receives exactly one diagnostic per OpenCode failure, wherever the provider runs or reaches OpenCode:
executable discovery, each `opencode --version` probe, and every server a session, catalog probe, login or sign-out
starts or attaches to (a failed or timed-out start, an exit, a broken or silent event stream, a failed stop). Each
carries a reason code, exit code or signal, stderr and stdout byte counts, and OpenCode's log directory
(`$XDG_DATA_HOME/opencode/log`, else `~/.local/share/opencode/log`), never OpenCode's output; a failure no OpenCode
process left facts for (discovery, an attached server, a refused spawn) has the reason code alone. Closing a session
or aborting a start is not a failure. Unknown event types and values are reported as "OpenCode versions" below
describes. `stderr` drains and counts OpenCode's stderr (default), writes it to the application's stderr with
`'inherit'`, or passes it to a callback; both get it as UTF-8 text with the instance's credentials replaced. The
provider keeps no stderr. Its text is forwarded as it settles, not by disposal: a final run held as a possible
credential's beginning is settled when the stderr pipe closes, which can come just after `dispose()` resolves, or later
while a process OpenCode started still holds the pipe.

## OpenCode versions

The provider reads only the fields it uses and tolerates what newer OpenCode releases add, in everything it reads: the
event stream (`/api/event`) and the HTTP answers to its own requests. OpenCode 2 sends no requests of its own (its
permissions and questions are events answered over HTTP), so an event type the provider does not know plays the part
of an unknown method. Unknown fields on any object are ignored. An event type the provider does not know is ignored
and reported once per type for the instance as `opencode_event_unrecognized`, naming the type (`eventType`) and never
the event's data. A new kind in a known family, such as a `session.compaction.*` other than `started`, `delta`,
`ended` and `failed`, is unknown too.

A value the provider does not know is read conservatively and never discards what OpenCode sent: it is never read as
success, it never drops a request or one of OpenCode's options, and everything the known value would have published
still reaches the application.

- A tool failure other than `aborted` is a failure. A tool OpenCode did not ship before is a dynamic tool: its action
  is the first of the inputs the other kinds read (a path, pattern, query, URL, command, description, agent, name or
  id), else the first file OpenCode's result or patch names. A todo list any tool reports (`metadata.todos`) is the
  plan of the session that reported it: the turn's for the bound session, the subagent's own `plan` item for a subagent. An Agent Protocol dynamic tool has no exit code, working directory or file list, so an unknown tool's exit code and working directory are not published, and of the files it changed only the first is, as its action; OpenCode's diffs of them still stream on its item. A dynamic tool reports `success` only when OpenCode reported the call's end, never for a call the turn closed. A tool OpenCode sent without a name has no tool name and the title `OpenCode tool`; any name OpenCode sends, one an ordinary object inherits (`constructor`) included, is that tool's own.
- A compaction reason other than `manual` or `auto` has the `unknown` trigger, at OpenCode's start and at an end whose
  start the turn did not see.
- A permission whose `source.type` is not `tool` keeps its prompt, the options OpenCode's own prompt offers, and the
  call its `id` names.
- A question field of a type the provider does not know is asked as OpenCode's text field is: free text, or one of
  its options, and OpenCode alone judges the answer; the provider checks answers only against the types OpenCode 2.2.5
  defines. Number, integer and external fields are asked and answered as the Questions row describes, never canceled.
- A todo status the provider does not know reads `pending` (the step stays, and every change OpenCode makes to its
  list is published), an unknown priority is omitted, and an unknown file status is the `unknown` change kind; a
  patch's move still reports its source `deleted`.
- An agent of a mode the provider does not know is offered to run a session, and OpenCode decides whether it can; only
  a `subagent` is not offered. The environment reports its mode as `unknown`. An unknown MCP status is `unavailable`.
  Only `image` among a model's inputs allows images.
- A login method of a type the provider does not know is offered as OpenCode's OAuth login, and OpenCode's answer
  decides; key, variable, external and command methods are not logins here. A connection of a type the provider does
  not know is reported in readiness as `unknown`, with its label, method and variable name, and is no evidence of an
  account; OpenCode's own provider activation still counts. A connection status the provider does not know is read as
  OpenCode's `needs_auth`: readiness reports the connection with `needsAuth`, and it is no evidence of a usable
  account. A connection of an unknown type that OpenCode adds during a login is no evidence of the new account: the
  login ends `opencode_login_unconfirmed`. Sign-out never removes a connection of an unknown type,
  and one left behind is no proof that no account is: the sign-out fails with `opencode_sign_out_connection_unrecognized`
  and names `opencode auth logout`. An OAuth attempt of an unknown mode is followed like `auto`. An unknown attempt
  status settles nothing by itself: the login completes only with one new usable OAuth account and otherwise stays open,
  as `pending` leaves it, until OpenCode reports a status the provider knows or forgets the attempt; a cancel meanwhile
  stays `accepted`, and OpenCode's attempt is never canceled for it.
- An unknown OpenCode Go window status keeps the window, makes the reading `partial` and leaves the allowance
  `unknown`. A Console budget coverage the provider does not know keeps the budget and applies it to the models
  OpenCode lists, as OpenCode's own TUI does; a budget's `scope` and `per` are not read.
- An HTTP status is read by its class: only a 2xx delivers an answer, another 4xx refuses it, and a 5xx or a missing
  answer leaves it `delivery_uncertain`. An error answer's body changes nothing: unknown fields, an unknown `_tag` and
  a body that is not JSON read as the declared body does.

A classification the provider does not know is reported as `opencode_value_unrecognized` once per position for the
instance. This includes HTTP statuses OpenCode's document does not list for the endpoint, classifications in declared
HTTP response schemas and OpenCode Go's quota window statuses. Unknown members of a recorded event shape or a declared
HTTP response object produce `opencode_field_unrecognized`. The diagnostic identifies the position in `valuePath`
(for example `permission.asked:source.type` or `permission.reply:httpStatus`). Open vocabularies such as tool names
can accept new values under the same reading.

Each reading is tested by replaying the recordings, and copies of them holding the values OpenCode's document lists
that no recording has, with one value changed at a time. The cases cover every enum OpenCode's OpenAPI document governs
in what the provider receives, and every tag-named field of the traffic. The HTTP answers include OpenCode Go's usage
and OpenCode's Console usage limits; OpenCode's own OpenAPI document, which the provider reads only for the routes it
lists, is not a source of cases. The changed replay must keep OpenCode's
process and event stream. Every request must reach the application with each native option. The parity reading checks that
approval subject updates, preview chunks and display marks precede their own request and that forms open with their fields.
Each item, request,
collaboration, login and turn must get the same public events in the same order, and every public string, number and
boolean must appear as often as before. The provider must write exactly the same requests to OpenCode. A protocol
classification may change only to its conservative value (`unknown`, `pending`, `failed`, `unavailable`, `partial`, a
dynamic tool call, or left out for a priority). The replay forwards every recorded event and answer whole, envelope
members included, as the exact bytes OpenCode sent, and a case counts only when the provider received other bytes
than OpenCode sent: a case whose change never reaches the wire fails. The HTTP matrix checks completed unknown-member,
classification and error-variant case counts per recording and scripted source.

### New harness releases

The provider finds the installed OpenCode and adapts at run time. When recording a new release in this README's
version section, follow this process.

1. Refresh the integration mirror with `pnpm docs:opencode-v2:sync`. Use `pnpm docs:opencode-v2:check` to compare it
   with upstream and `pnpm docs:opencode-v2:verify` for the offline integrity check.
2. Compare `packages/schema/src/config*`, `packages/core/src/credential*` and the credential store writers with
   `src/node/credentialSources.ts`.
3. Check `packages/core/src/mcp/oauth.ts` and the locked MCP client library's Basic and form encoders. Check Bun's
   HTTP proxy client and both WebSocket proxy transports for changes in URL selection or encoding.
4. Recheck configuration directory selection and the refresh gates for `hybridGatewayIdp.refreshToken` and
   `hybridGatewayAuth.idpRefreshToken` in the Claude executable OpenCode runs.
5. Add each new string credential field with a planting test and run `pnpm test:exhaustive`.
6. When the release becomes the recorded release, set `OPENCODE_RECORDED_EVENT_RELEASE` in `src/recordedRelease.ts`;
   the readiness advisory and `OPENCODE_PROVIDER_DESCRIPTION` both read it. Regenerate the capability matrix, whose
   "Recorded against" row comes from the description. The generator reads the built packages: in the monorepo,
   `pnpm agent-sdk:docs:capabilities` builds them first; in the public repository, run `pnpm build`, then
   `pnpm docs:capabilities`, then `pnpm check:capabilities`. Then update the copies written by hand: the
   `./testing` row of the entry table and the version paragraph under Installing OpenCode in this README, the
   OpenCode harness guide (`docs/harnesses/opencode.md`) and this package's entry in the public `CHANGELOG.md`.

### Native surface

Optional OpenCode features are found at run time, never from a version number: the provider reads the installed
OpenCode's own OpenAPI document (`GET /openapi.json`, once per server) and uses fork, revert and the Console usage
limits only where it lists them. An OpenCode that serves no document is asked directly, and its own answer decides.
Nothing else waits for that document. Which of OpenCode's members hold identifiers, digests or vocabulary is generated
at build time from the recorded 2.2.5 document (`src/node/nativeIdentifiers.generated.ts`, written by
`pnpm generate:identifiers`, with a test that it is current); the installed document only adds members once it is read,
and the live smoke fails when it declares one the generated set lacks. A member OpenCode types as an id in one place
and as text in another (`agent`, `key`, `start`, and `canonical`, a provider id or a project's absolute path) is
always guarded in JSON no schema describes.

`tests/support/surfaceInventory.json` classifies every route and stream event type OpenCode 2.2.5 documents (169
routes, 96 event types) as supported (naming its test), not applicable (with the reason), or an Agent Protocol gap.
A test compares it with the recorded document, the recorded traffic, and the requests and event types the provider
makes and receives when driven through every recording; the live smoke compares it with the installed OpenCode's
document, and so does `tests/surfaceInstalled.test.ts` wherever `AGEN_AI_OPENCODE_BINARY` names one (the opt-in lane
runs it against npm's latest), reading `GET /openapi.json` from the binary launched loopback-only. A later release's
additions are disposed of under its version (`later`; 2.4.2's 25 experimental automation, machine, push, job, video,
blob and skill-file routes and its 4 event types are recorded there). A route or event type without a disposition fails, a route the provider calls must be supported, and taking
away any single disposition makes the check fail and name it. So a route or event type a new release adds fails until
it has a decision. Outside this provider by design: run-time MCP
management (an additive integration the application binding owns), OpenCode's terminals and TUI, and session
deletion. Agent Protocol gaps include user shell commands, command invocation by id, OpenCode's hosted artifacts,
logins that need typed input, and managing remembered approvals.

## What the host relies on

The provider meets every provider obligation in `@agen-ai/agent-host`'s "What the host relies on":

- An opening that throws a plain error leaves nothing running: its spawned server has exited or its connection to an
  attached server is closed, and any OpenCode session it created was reported through `onBindingCreated` and is idle.
  It throws the runtime's opening-bound cleanup error when its server did not stop, and on an attached server when
  `session.create` got no definite answer (a dropped connection, a timeout or 408, a 5xx, or a reply without a session
  id): OpenCode may then hold an idle session the provider cannot name. That error's retry stops what still runs; it
  cannot remove such a session, which stays in OpenCode's session list.
- `authenticationState.read`, `listConfiguration` and `checkReadiness` read OpenCode directly and never wait on a login.
- A login iterator ends after its signal aborts, once OpenCode's cancel and its login server's shutdown finish; on an
  attached server whose cancel OpenCode did not confirm, it ends after one unconfirmed round and the attempt stays
  owned by the auth store.
- Results are definitive only when OpenCode has finished: a login cancel returns `canceled` or `completed` after
  OpenCode confirms the attempt is gone (or its spawned login server has stopped), whether or not a reader holds the
  login, and `accepted` otherwise, with the login still owned, or when its own caller left first; a cancel of an attempt
  that already ended returns that outcome; an attempt gone after the cancel is `completed` when OpenCode lists exactly one new usable OAuth account absent
  before the login (OpenCode forgets an attempt it completed as it forgets a cancelled one); a login iterator that throws `opencode_login_start_unconfirmed` leaves its attempt owned the same
  way. `signOut` returns `completed` only once the target account is absent and
  `failed`, with nothing removed, when that integration cannot be told or OpenCode cannot be read before anything is
  removed. The target execution's terminal event releases every waiting turn interrupt caller. A caller receives
  `completed` when OpenCode's acknowledgment and the execution's end confirm its interrupt, or when a spawned root's
  user-interruption event identifies that write. An event that could belong to a peer, a different attempt or the
  execution's own completion returns `accepted`. The provider reports the write's own outcome once when it settles.
  A later native no-op reply can make the terminal event attributable to an earlier attempt. A definitive refusal
  returns `failed` while the target is still running. Overlapping controls share the first attempt for the same target.
  Identical steers share a dispatch
  and delivery evidence; different steer input is submitted separately. A steer is `delivered` once OpenCode reports
`session.inbox.delivered` for its inbox entry within the execution that delivered the turn's prompt. An accepted entry
stays cancelable in OpenCode's inbox until delivery. The steer waits up to 30 seconds for that event. If the turn's
execution ends first (an interrupt, say) or the wait passes, the provider cancels the entry in its own session's inbox.
The steer is then `rejected` (`opencode_steer_not_consumed`; nothing was applied) when OpenCode reports
`session.inbox.cancelled` for it, and `delivery_uncertain` when OpenCode delivered it into a later execution of its own
(`opencode_steer_consumed_elsewhere`) or said nothing (`opencode_steer_unconfirmed`: the stream failed, the session
closed, the call was aborted, or the cancel went unanswered, which leaves the entry with teardown). A steer whose
confirmation is behind a full ingress queue returns `delivery_uncertain` promptly after acknowledgment. The provider
keeps the exact inbox entry and records its delivery when event reads resume. A steer is
`rejected` before dispatch when OpenCode already ended the turn's execution, or after dispatch when OpenCode
definitively refuses it.
- Every path that releases a connection uses one teardown. It tracks each accepted prompt, steer and manual compaction
  with its owning inbox and holds it until OpenCode delivers it or confirms its cancellation there. Teardown starts
  withdrawals for identified entries independently as their inbox IDs become known. An unidentified steer can
  return `delivery_uncertain` and remains owed on an attached server while other identified entries are withdrawn.
  A successful DELETE clears the inbox obligation. The provider reports any other pending DELETEs for the same
  entry through `opencode_inbox_cancel_superseded`. Each write stays in the transport ledger until its own
  settlement. Close and disposal report incomplete cleanup while any of their writes remain owed. Pending native requests
  for the bound session and its descendants are refused with OpenCode's own reply, and an attached close requires a
  readable list that confirms settlement.
- In attach mode, close owns the bound session and every running descendant, including subagents still running after the
  parent turn completed. It uses OpenCode's active-session list and native ancestry to find work even when event reading
  is paused. Close interrupts each active execution and waits up to 5 seconds per interruption for its own terminal event
  or for `GET /api/session/active` to omit the session. With SSE backpressure, close relies on the native state read
  and can be retried if the execution is still active. An interrupt requested on its own returns `accepted` promptly
  under backpressure if its terminal evidence has yet to arrive. A terminal
  event supplies the child's outcome. If the interrupt acknowledged stopping that child and the active list confirms
  inactivity, its collaboration settles as `canceled`. Inactivity alone confirms there is no execution to wait for and
  leaves any unobserved outcome unknown. Close rejects while settlement is unconfirmed and can be retried. OpenCode
  keeps serving other clients.
- In spawn mode, close waits for the owned process group to exit. A known native outcome is kept. A child still known to
  be running when the server stops settles as `canceled` with reason `shutdown`, because the executing process exited.
- Each connection keeps OpenCode's events in one queue across idle periods, turn startup, turns and operations. When the
  queue fills with frames, the provider pauses reading OpenCode's event stream until the reader makes room. Each complete
  frame occupies one slot. A frame above 256 MiB exceeds the safety ceiling and reports `opencode_transport_capacity`.
  Close can settle the session's native work while the reader is paused. On close or transport failure, the stream
  hands off every complete frame already read to the same queue in order. Transport failure follows those events
  through the queue and waits for ingress capacity while the reader is paused. The silence timer pauses during that
  wait. An incomplete trailing fragment produces one content-free `opencode_event_fragment_discarded` diagnostic.
  An attached server's `location.shutdown` warns with `opencode_location_shutdown` for the exact directory of this session.
- A turn's iterator ends after its terminal output or its session's close. On raw and registry turn and sign-in
  iterators, `return()` and `throw()` release pending reads, one waiting for a credential refresh included, while
  native cleanup continues; a released read settles as done and tells no warning. The `throw()` call
  rejects with the supplied error. Content is published as OpenCode sends it,
  in its order, holding back nothing but a possible credential's beginning. A turn's abort signal sends OpenCode's
  interrupt as it fires, even while the turn's output waits for a credential read. Every exit of a turn or a manual compaction
  (OpenCode ending the execution, OpenCode crashing or the event stream failing, a cancel, an interrupt, a close, a
  refused publication) goes through one teardown: the events OpenCode already sent are mapped first, in order; then each
  part's held text is resolved by the stream guard, except a background subagent's part or call that continues in the next turn
  (see Authentication), every item still open ends (completed, failed or canceled) carrying every detail
  OpenCode reported for it, a command's working directory and exit code from OpenCode's shell included, and the usage
  OpenCode reported is published, all before the turn's last output. A request the application was shown and never
  answered is withdrawn first; a turn whose outcome is uncertain then throws `ProviderTurnUncertaintyError`. Close ends
  a turn or a manual compaction in flight through the same teardown. After the application's own abort or close the
  runtime admits no further output (its contract), so those closing outputs reach only a consumer of the driver's own
  session.
- A tool call's outcome uses OpenCode's native result, failure, permission rejection, shell state and closure.
  A shell reported as running stays in progress after its tool result arrives: the result is the output so far, not
  closure. A result OpenCode sends again publishes only what it adds to the one before (a copy, nothing), an older or
  shorter result after it publishes no text and never moves the call's output back, while its native details (its
  exit, its status) still reach the item, a command's exit being its own result's before the shell's, and a call OpenCode settled
  takes no later event. An event of a session OpenCode sends again under its native ID, identical, is taken once; one
  reusing an ID with other content is new, one without an ID is never a replay, and a start that is no replay, for a
  part already started, opens a separate piece of its own text. Other output past a part's end (after a replayed start,
  or none) opens a separate piece continuing the part, so OpenCode's ended text, the part's whole, adds only what is
  past it: nothing reaches an ended piece, nothing is lost, and the same end again publishes nothing. A background
  subagent's call that continues in a later turn's item carries OpenCode's own call ID as its `providerRefs.itemId`,
  as its first item did, so the application correlates the call; each item's own `itemId` is its turn's. A known `shell.exited` event can
  settle it, with its native exit code and working directory. When OpenCode supplies shell start and exit timestamps,
  the command also carries their elapsed duration. A nonzero exit, signal, timeout or rejected permission is failure
  evidence. An unrecognized status leaves the item open for later evidence. At teardown, a call with no native result
  is canceled on interruption and failed otherwise, and a result that still leaves the call unsettled is failed.
- A request resolution is `delivered` when OpenCode's permission or question endpoint answered 2xx directly (never
  through a redirect) while OpenCode still held the request, and no other settlement of it was seen first; the receipt
  is never held until the turn ends. Whether OpenCode still holds a request is tracked as its events arrive, however
fast the application reads outputs, and every reply goes through that record, the provider's own refusals included.
A request is retired when OpenCode settles it, and also when OpenCode ends its session's execution (succeeded, failed,
interrupted, or the session deleted), since OpenCode then drops every pending request of that session without
settling each one.
  A reply to a request OpenCode already retired is not written and resolves `rejected` with
  `requestState: "unavailable"`. A refusal for a request whose answer is in flight waits for it and is written only if
  OpenCode still holds the request afterwards. A resolution is `delivery_uncertain` when the call got no definitive
  answer (a dropped connection, a timeout or 408, a redirect, a 5xx), or when OpenCode retired the request (another
  answer, a 404 or 409) or ended its session before answering; after a 404 the request also closes for the application
  as withdrawn, so a queued request opens. It is `rejected` when OpenCode refused it with another 4xx, with
  `requestState: "pending"` only while OpenCode still lists the request.
- Only turn teardown or close sends OpenCode's reject or cancel for a request the application has not answered.
  Requests wait in arrival order until the application can answer. While idle, they stay pending in OpenCode until a
  turn presents them or close cancels them. A request missing its native reply identity produces a content-free
  `opencode_request_unreadable` diagnostic.

## Limitations

- The stderr observer's throw or rejected promise is reported as `opencode_application_callback_failed`. A session
  marker check can throw or reject to refuse admission with `opencode_session_marker_refused`.
- An application callback's failure is the application's: a throw or rejection from `onProviderExecutionStarted`, or an
  operation's `onOutput`, is reported once as `opencode_application_callback_failed`, never as OpenCode's, and OpenCode's
  own work goes on: a compaction hands every later output and returns OpenCode's result, and a selection or turn whose
  start callback failed still runs. Through the registry the runtime reports these through the instance's
  `reportApplicationCallbackFailure` (`tests/applicationFailures.test.ts`, `tests/startCallbacks.test.ts`).
  A compaction callback can start session close and return normally. The operation receives the close `AbortError`.
  Callback-failure diagnostics cover application throws and rejected promises. A delivery the runtime refused
  (`isAgentRuntimeDeliveryRefusal`) is never reported as the application's. The runtime refuses an operation's output
  only once the session's stop began (it then completes each item the callback saw start, as `canceled`, itself) or
  when it fails validation; output after the operation settled or its caller left is delivered.
- An attached login start whose answer was lost is released once another process answers
  `/api/info` at the URL, including through a switched proxy. The census reads `typescript` from the repository root.
  The package manifest relies on the workspace's dependency. Files such as `credentialStream.ts` still exceed 300 lines.
  The public wait census traces typed methods and forwarding calls. Reflective facade dispatch and shared
  runtime wrappers also rely on the public behavior matrix. It traces where each wait's or join's signal and each
  write's owner (and each joined write's participant) come from (`tests/support/valueOrigins.ts`) through aliases,
  helper and callback parameters, ports, object members and branches. A value it cannot follow (a loop variable, the
  result of a standard-library call such as `Map#get`) is untraced, and every owner origin that is not an operation's
  own callers is listed by the function it arises in (`tests/writeCensus.test.ts`): the background owner, which only the
  runtime's own steps pass (settling released connections, a failed server's release, a stopped server's obligation)
  and which joins a close as a participant, never a write's owner; and one untraced owner, a cleanup pass's, which the
  runtime keeps in a set. A second such origin inside one of those listed functions is not told apart from the listed
  one; every public write is also proven to report a departed caller's answer once (`tests/publicWriteDepartures.test.mjs`).
  A settlement seen while callers wait is carried by the next result any of them is handed or output a reader reads,
  which is not proven to reflect that write: output OpenCode sent before its answer but read after it counts as the
  receipt. A settlement handed to close by the registry's stop waits for close's callers to join; were the provider's
  close never to follow that stop, it would be reported to no one. The provider cannot tell a signal the registry built
  from the application's: on the raw route, a turn reader or an operation caller aborted with a close reason a
  registry session's close issued is taken as handed to this session's close the same way, and is reported to no one
  unless this session closes too (`tests/closeReasonReuse.test.mjs` covers every other call). Close's outcome is reported as whichever of its own
  writes settles first (that write's operation and outcome), not as close itself. Every public write is proven to keep a
  departed caller's one report through a close or disposal that begins later (`tests/ownDepartures.test.mjs`), and close
  and disposal to share their writes (`tests/jointCleanupOwners.test.mjs`). The registry's disposal reaches the provider
  after an await: a caller that leaves in that window, though the application asked for disposal first, is treated as
  having left before disposal began.
  A stop waits only for requests Node's own HTTP client holds; an injected `fetch` that sends after the stop began sends
  on its own.
- The lifecycle mutation tests leave 37 cases unverified. One is a completed tool item that a later
  `session.tool.called` for its call reopens as in progress under a new event ID. No 2.2.5 recording sends that
  event. The provider drops a resend under the same ID as a replay. The other 36 are 20 equivalent changes,
  9 close-time races, 6 timing windows and 1 macOS-only (the
  `sandbox-exec` launch profile). Among the equivalent ones, disposal no longer counting its logins', quota's and
  probes' endings among its own results changes nothing. The drain still waits for each, and none can fail.
- The provider uses OpenCode's 2.x HTTP API.
- OpenCode stores any model and variant a switch names and resolves them only when a prompt runs. A turn that fails
  there (`opencode_execution_failed`, `provider.no-route` for a variant its model lacks) has already delivered its
  prompt, which stays in OpenCode's history. OpenCode's plugins can remap a model at resolution, so a variant the
  provider checked against one model's menu can run on another. A session resumed or forked with no selection while it
  already holds a pair OpenCode cannot run keeps it until a write carries a pair for it; OpenCode's own failure reports it.
- A spawned `opencode serve` runs in its own process group and survives an application that is killed without
  disposing the provider. Dispose the host on `SIGINT` and `SIGTERM`, and prefer attach mode for long-lived servers.
- At most 100 options per configuration field.
- Logins that need typing into OpenCode are not offered. Sign-out removes at most one saved account.
  To choose a different account, use `opencode auth logout`.
- A held sign-out whose integration OpenCode stops listing stays `accepted`, because its accounts cannot be listed
  without reading OpenCode's stored credentials; logins on that auth store stay refused until the application restarts.
  On a spawned server, an abort that arrives while OpenCode is saving an account reports `canceled`, though OpenCode
  may have saved it.
- An attached server restarted with the same `pid` and `hostname` (OpenCode as process 1 in a reused container), or one
  whose `/api/info` reports no `pid`, does not release a login start whose answer was lost until the application
  restarts.
- OpenCode's inbox is durable. In spawn mode the provider cancels undelivered entries before stopping the server but
  does not wait for confirmation, so an entry a crashed server could not cancel runs with the next prompt after a
  resume. With a lost receipt, the provider can withdraw only an entry whose native read-back identifies the prompt or steer.
- After an attached server's event stream fails, teardown learns that an interrupted execution ended only from
  OpenCode's `GET /api/session/active`; an OpenCode that does not serve it leaves such a close unconfirmed, and closing
  again retries.

## Documented limitations

### Outside vendor formats

Claude Code's own stores (`.credentials.json`, `.claude.json`, the `env` of its settings files) and the AWS SSO and
login caches it reads are covered as their writers produce them: Claude Code's login, the AWS tools, and settings
written as the documentation shows, with every value a string. A credential written by hand in another format (a
number, boolean, array or object, which Claude Code converts to text before sending) or a key written twice in one
file is outside the masking guarantee: some such values are masked and others are not. Write credentials in these
files as strings.

- Numeric AWS SSO or login cache credentials, integers past JavaScript's exact range and multiline SSO bearer headers
  assembled from arrays fall outside the guarantee.
- Use strings for npm auth tokens, one-time passwords and paired userinfo. Single-quoted numbers, arrays and other
  non-string values, including integers past JavaScript's exact range, are outside the guarantee.
- Use string Google subject values, URLs and headers. The guarantee excludes array URLs, header pairs, joined repeats,
  numeric file literals past JavaScript's exact range and the joined result of repeated headers in other stores.
  Write private keys as PEM strings. Object keys, including DER or JWK objects and their re-encodings, are outside
  the guarantee.
- Third-party plugin form answers under ordinary names require `extraSecretValues`. The machine identity seed is
  protected as base64url, base64 and hex. Raw bytes and nonstandard dump formats are outside the guarantee.
- On the first readiness check, an inline API key equal to the OpenCode version can appear in the version field when the inline configuration also contains an environment reference.
- An unset environment reference immediately before a key with a noncanonical JSON escape can leave its written spelling visible even when the decoded key is masked.
- An unset environment reference between the hex digits of an escaped dollar sign (`\u0024`) can cause a configured shell reference to be masked.
- The reader can mask shell-default text in a file path or a default from an attached configuration entry that becomes a comment after remote substitution.
- A literal API key in a background service file can remain visible in decoded and written form when the opening brace of an embedded `{env:…}` is written as `\u007b`.

### Accepted over-masking

The reader can learn a credential from a file its consumer rejects, a configured account it never selects, or a
stored entry it never uses. The learned value is replaced everywhere it appears.

Claude Code reads `CLAUDE_CODE_HOST_CREDS_FILE` only with `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` set, at an absolute
path, at most 64 KiB, unreadable by group and others and owned by its user, naming a live process whose `ps` start
time is within two seconds of `procStart`, and keeps only 16 of its `env` entries (its credential variables,
`ANTHROPIC_CUSTOM_HEADERS`, its endpoint overrides and `CLAUDE_CODE_SKIP_VERTEX_AUTH`). The guard checks only the
document's schema and expiry, so it can learn a document or an entry Claude Code never uses, a proxy URL's password
included, and it keeps the launch environment's `ANTHROPIC_CUSTOM_HEADERS` beside a valid document's, which replaces
it in Claude Code. Google's certificate supplier also rejects a `key_path` file that does not parse as a private key,
which the guard still learns once the certificate parses, and rejects an impersonation URL whose `length` exceeds
256 when it is not a string, which the guard accepts. The guard also accepts an ADC document whose JSON `transporter`
comes with `useAuthRequestParameters: false`, which the client keeps and then never sends, and a host document whose
`pid` is an integer past 2^53, which Zod 4's `.int()` rejects.

### Untraced sources

- The provider cannot trace helper output, the macOS keychain, credentials minted by AWS or Google at runtime,
  Azure CLI tokens, or Copilot's Auto routing token. The diagnostics report incomplete protection when the applicable
  source is in use. The provider reads local stores for a server it launched. An attached server's files, environment
  and Claude configuration directories remain untraced, even if the provider sees a directory name in a report.
  A local Claude directory whose path is unavailable or whose credential file cannot be read is also untraced.
  The provider reads the parent directory separately. It reports configured directories beyond the first 256 distinct
  resolved paths as untraced.
- The provider reports incomplete protection with `opencode_background_service_untraced`. The session can
  reach or start a background service and the provider cannot inspect its effective configuration. The saved
  record and identifiable files are read as candidates. Channel-specific names such as `service-local.json`,
  channel registration and handoff files, startup of a default service without a saved record, and service-only
  legacy Claude variants remain untraced. A running service can have a different environment and configuration
  from the saved candidates. Managed preferences the reader cannot parse and startup paths it cannot identify
  also remain untraced.
- The form-encoded `hybridGatewayIdp.refreshToken` and `hybridGatewayAuth.idpRefreshToken` are unverified in
  OpenCode's Claude sessions. Recheck the component and loader gates for both paths when recording a new harness
  release. [New harness releases](#new-harness-releases)
- Machine invite strings, PTY connect tickets and in-flight OAuth PKCE verifiers are held outside the stores the
  provider reads. Accounts visible only in the legacy `account` and `control_account` tables are untraced.
- A configuration document whose file the provider cannot read, or whose report has no usable path or inline
  source, leaves its unreported values untraced. Third-party provider packages can read settings outside the known
  credential fields. An attached server's own PowerShell environment is unknown unless the configuration supplies it.
  A custom `fetch` or `spawn` is transport and sees raw requests, responses and environment.
- Readiness judges undeclared literals in headers and the documented environment maps, including MCP
  `environment`, LSP `env` and formatter `environment`. Use `extraSecretValues` for other literal credentials, such
  as a command argument. A sign-in catalog read that fails before it can learn newly registered variables leaves
  protection incomplete until a later successful read.

## Development

```sh
pnpm --filter @agen-ai/provider-opencode build
pnpm --filter @agen-ai/provider-opencode typecheck
pnpm --filter @agen-ai/provider-opencode test
pnpm --filter @agen-ai/provider-opencode test:exhaustive
```

Run `pnpm test:exhaustive` from the package before merging a change to credential source code. The default suite
replays representative routes through the public driver and checks the complete classification grids without
launching a server for every cell. The exhaustive suite replays the full public credential matrices.

`tests/credentialConsumerDifferential.test.ts` and its Google companion are opt-in and require a local offline
consumer oracle. The public source matrix covers npm username and password pairing into Basic and the
`${NPM_TOKEN}` substitution through its `npmBasic` and `npmSubstitution` rows. The consumer rule test covers npm's
double-quoted string case, `awsCredentials.test.ts` covers the SSO and login cache fields and the CreateToken JSON,
and `ambientStores.test.ts` and `storeFieldLists.test.ts` cover Claude's settings and credential stores.

The tests never reach the real home. `pnpm test` loads `tests/support/isolatedHome.mjs` into every test process, first,
before tsx: it gives the process, and every subprocess it starts, a throwaway `HOME`, every `XDG_*` location in it (the
others cleared) and a `TMPDIR` outside the home, and fails the run, naming each path, if any test touches a path under
the real home, compared as the file system resolves both (a symlink into the home is caught, `realpathSync.native`
watched too), or starts a process whose environment, the one it is given or this process's as it stands at the spawn,
holds a value under the real home (an absolute path or a path list, whatever its name: `HOME`, `TMPDIR`, `FPATH`,
`ZDOTDIR`), or has no `HOME`, or that runs an executable under the real home: a command by path, and a command by name
(a shell's script by its first word) as its own `PATH` lookup resolves it, `PATH` itself checked only that way. The
variables the test process inherits that name the real home, but `PATH`, are cleared before any child sees them. A
path through a regular file or an unreadable directory gets Node's own answer (`existsSync` false, `access` rejecting).
Exempt are only the repository root,
the root of another checkout of the repository that an archive copy's `node_modules` links into (found by that
checkout's own `pnpm-workspace.yaml`, above a directory holding this package), above either only the `node_modules`
directory of each ancestor (module resolution's lookups), and the executable files the tests run (Node, the OpenCode
`AGEN_AI_OPENCODE_BINARY` names, the Linux OpenCode `AGEN_AI_OPENCODE_TRACE_BINARY` names for the trace, the
`opencode` candidate in each `PATH` directory the provider's lookup checks, and the Claude Code
`AGEN_AI_CLAUDE_CODE_BINARY` names, which only the credential store's drift check reads, as text, never running it);
with no root found, nothing is. A symlink whose target does not exist is followed to that target, where a write through
it would land. The live suite runs under the guard too, but for the owner's-account case. The tests that
run or read the installed OpenCode (the sign-in variable inventory, the configuration differential, which compares
OpenCode's own resolution of every reference with the provider's, and the expansion census's check that the binary
expands a variable nowhere it does not record) run only when `AGEN_AI_OPENCODE_BINARY` names it, as a copy outside the
real home. The drift check of Claude Code's credential store (`tests/claudeStoreDrift.test.ts`) runs only when
`AGEN_AI_CLAUDE_CODE_BINARY` names the installed Claude Code (`~/.local/share/claude/versions/<version>`, or the npm
package's `cli.js`); it fails on a section or field its writers give the store that `ambient/claudeStore.ts` does not
classify. Only the live owner's-account case below uses the real home.

The tests never reach beyond this machine either. The guard loads `tests/support/loopbackNetwork.mjs`, which refuses
every TCP, TLS, HTTP, fetch and UDP connection from a test process to anything but loopback, every Unix socket outside
the tests' temporary root, where each launch directory is (by path, an HTTP `socketPath` or an abstract `\0` name alike),
and every name lookup but `localhost`, before any name is resolved, and fails the run naming each; it wraps the resolvers' prototypes too, so
`dns.setServers` cannot rebind unguarded ones. The tests of the guard and of the launcher aim only at targets that stay
on this machine even with either off (`0.0.0.0` and closed local ports, names under `.invalid`, which a connecting
attempt resolves through its own loopback lookup, name servers at a closed loopback port, and UDP connects, which send
nothing) and read the refusal itself. The tests that run the installed OpenCode
start it through `tests/support/loopbackLaunch.ts`, with loopback as its only network: under `sandbox-exec` on macOS (no
outbound connection beyond this machine, and neither of `mDNSResponder`'s doors, so no name resolves), and on Linux in a
network namespace that holds only loopback (`bwrap --unshare-net`, the test reaching its server through a Unix socket,
and the launch's stop ending everything inside), refusing to start it elsewhere. Unix sockets are an allowlist on
both: each launch gets a directory made fresh for it alone (private, its `TMPDIR`, removed as it exits), on macOS the
only place its sandbox lets it connect to one. On Linux the child sees only what the launch binds under an empty root,
never the host's nor the checkout's, since a read-only bind still lets it connect to a socket inside: the system
directories read-only (`/usr`, `/etc` and `/sys`, and of `/bin`, `/sbin`, `/lib`, `/lib32`, `/lib64` and `/libx32` each
that exists, bound as a tree where it is a directory and made the same link where it is one, as on merged-`/usr`
systems), the runtime's and the binary's own installs
read-only (each its file, at its real path and the path it is run by, and its package's directory only where that
package's manifest names it as a `bin`, never an ancestor computed from its path, so a tool in `~/bin` binds no home),
the launch's own private workspace read-only (the bridge, and each checkout file an argument names copied
there and bound at its own path; the trace's child runs bundled from its own root), a private `/proc`, `/dev`, `/tmp` and
`/var/tmp`, and, writable, that directory and what the launch needs (its working directory, by default that directory,
home and XDG directories, the paths its arguments name but never a socket, and what the test says it reads, such as
the trace's root), each path judged, walked and bound as its links resolve (a link into the checkout is refused; one
elsewhere binds its real tree, at its real path and the path given), in a network namespace of its own, so no host socket that could relay traffic is there at all,
`DOCKER_HOST`'s, one elsewhere on the disk, one in the checkout and an abstract one included. Where bwrap cannot make
that sandbox, where any tree it would bind (every bound path, each install and copy included) holds a socket the launch did not create, or where it would bind anything of
the checkout but a copied file, the launch is refused; its directories are removed as its child exits or fails to
start, and at the latest as the test process exits. The child's `PATH` is each bound install's own directory, then
`/usr/local/sbin`, `/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin` and `/bin`, never the caller's. One residual
stays: the trees are checked for sockets as the launch starts, so a socket created later inside a bound install or
system tree would be within the child's reach; in the child's own network namespace only a path socket could be,
never an abstract one or the host's addresses. Its update check, which the provider keeps on, so fails offline. This is the tests'
hermeticity, not the provider's behaviour: the provider launches OpenCode as its vendor ships it, network and update
check included, and no provider source, build entry or published file names either module
(`tests/loopbackLaunch.test.ts` checks it, beside the refusals of each).

The guard also fixes every host input outside the throwaway home. A file system call naming a path under `/etc`,
`/Library`, `/var/run` or another user's `/home` is answered from a throwaway root, where the path is absent unless the
test's fixture writes it (`openCodeConfigurationScene`'s `host`). No replay depends on the machine it runs on, or
waits on macOS's automounter for `/home`. The provider reads four such paths in its credential replays and
differentials: Claude Code's managed settings, `/Library/Application Support/ClaudeCode/managed-settings.json` and
`/etc/claude-code/managed-settings.json`, and the Kubernetes token, `/var/run/secrets/kubernetes.io/serviceaccount/token`
(all three `OPENCODE_HOST_STORE_PATHS`), plus the file the 2.2.5 recording names in another user's home
(`GOOGLE_APPLICATION_CREDENTIALS` naming a `.config/gcloud/key.json` in another account's home under `/home`). Each is
absent in every fixture but the one that writes it. It reads nothing under Claude Code's cloud remote directory (the
`claude` account's `.claude/remote`), which OpenCode 2.2.5's binary does not name.
`tests/hostReads.test.ts` replays the recording, spawned and attached, in a process whose file system is watched
beneath the guard, and fails if any host path is reached. It also checks that each fixed path a fixture writes is
learned from the fixture.

Whatever hands test code an installed OpenCode checks for the guard first (`tests/support/openCodeGuard.ts`): the
binary the tests name, the trace's, the live tests' instance and own server, and every driver test code creates
(`tests/support/openCodeDriver.ts`) that spawns OpenCode with no `binaryPath` or a blank one, which would run the
provider's own lookup of the first `opencode` on `PATH`. The owner's-account test alone opts out, and only while it is
its process's only file. `tests/openCodeGuard.test.ts` checks that every test command each package script runs loads
the guard first; scans the test sources for the shapes it knows reach an installed OpenCode (the binary variables in any
form, the live settings, the provider's lookup, a bare `opencode`, the driver factories), finding them only where the
guard is checked; and runs each such way without the guard, and the owner's opt-out beside another file, against a fake
`opencode` that records the home it starts in.

The credential tests plant an obviously fake credential in every string OpenCode sends: each recorded event, every HTTP
answer (the Console usage limits included), and scripted steering, branching and revert. Three replays put each string's
copy at its start, its middle and its end in turn, and every streamed part carries it whole and split into three chunks
at its start, its middle and its end. Each case runs on every route a credential reaches OpenCode by, one route per
run: an API key, a variable OpenCode's catalog names, Bedrock's container token, a configuration `apiKey`, a declared
literal MCP environment value, a variable an integration registered after startup names, and an attached server's
password. Each is replayed three times: with the credential on that route, with an ordinary value of the same length,
and with no credential configured. The application must receive and OpenCode must be written the same in all three,
apart from the placeholder standing for the credential, and with no credential nothing is replaced. Scripted cases add
what holds a credential's beginning: a crash, a dropped event stream and a close while a part holds most of the
credential, an ended text that rewrites such a part, and a background subagent's part split across the parent-turn
boundary. Others split a credential across the native values of one public stream: a shell's and a read's result
parts, a background shell's running result and the call's end, a permission preview and the call's result, two
file diffs on one item, and a subagent call's agent name and description, whose summary mirrors the description. Each
splits a key-length credential inside its first characters, at its middle, near its end and where the first value ends
in the character the credential starts with, and a 2,516-character credential, as long as a declared value can be,
after 1,100 characters, at its middle and near its end. Each value follows the stream masking rules. Every
comparison reads every public text, evidence included, each list's parts joined in order and each stream's deltas
joined, and no stretch of half the credential, from any of its characters, may appear in any of them. A table in each test fixes, per recording, how many values are planted, how each drive ends and how
many cases it compares. A sweep drives every bounded field a turn publishes (plan steps, a permission's scope and
saved patterns, tool names and titles, command, query and action summaries, notices, a subagent's title and objective,
the turn's input summary) and the Console quota labels with OpenCode's text past the bound: runs of the key that
diverge, at three phases so that one of them puts the bound at least half the key into a run, with and without a
second protected value nested in the key; no field may end, before its marker, in half a protected value. The
cut-point replays allow a part carried into a next turn to retain the stream guard's held text (its
server passwords, which the test harness records, included), and compare everything else exactly. The sweep counts
exactly how many fields each site cuts, and repeats with credentials of 6, 9 and 12 characters that OpenCode names in the
middle of the turn, after some fields were published; a differential replays such short credentials named mid-turn,
after OpenCode delivered the prompt, on every field kind a turn publishes. The list of variables OpenCode signs in with outside its catalog is checked against the AWS
credential providers OpenCode's binary bundles and OpenCode's providers documentation.

The live smoke runs the installed OpenCode against real models and is off by default. It reads the kit's live-smoke
settings (`AGEN_AI_LIVE_SMOKE=1`, `AGEN_AI_LIVE_SMOKE_CREDENTIALS`, `AGEN_AI_OPENCODE_BINARY`). The free-model cases
need no key: they run OpenCode's free `opencode/big-pickle` (`AGEN_AI_LIVE_SMOKE_OPENCODE_FREE_MODEL` names another)
in a throwaway home, under the home guard like every other test:

```sh
AGEN_AI_LIVE_SMOKE=1 pnpm --filter @agen-ai/provider-opencode test:live
```

The one case that uses the owner's own OpenCode login, in the real home, is the guard's one exception and runs apart:
`pnpm --filter @agen-ai/provider-opencode test:live:owner`. It removes exactly the sessions it created, by the ids it
created them with, through OpenCode's own API (`DELETE /api/session/{id}` on the owner's own `opencode serve`), and
fails unless the owner's database (`opencode.db`, read only) holds the session and message counts it held before.

A scripted OpenCode server whose handler fails (a request body a closed socket cut off) answers that request 500 and
writes why to its stderr, as OpenCode stays up; an attached scripted server's stderr and exit status are printed in the
test's output when it exits before it is stopped or wrote any, so a failure beside it names its cause.
