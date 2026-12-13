// ------------------------------------------------------------------------------------------------
//                credentialSet.ts - One instance's protected values, each in every form it is printed in (item 6) - Dependencies: credentialForms, keyOpening
// ------------------------------------------------------------------------------------------------

import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { openCodeCredentialForms, openCodeEncryptedKeyBlocks, openCodeExportedKeyForms, openCodeSliceSpelling } from './credentialForms.js';
import { openCodeCommonCredentialClaims, openCodeCredentialClaims, openCodeCredentialNamed, openCodeHeaderEntry, openCodeNameClass, openCodePrivateCredential,
  openCodeReferenceDefaults, openCodeTrimCredential, type OpenCodeCredentialEntry, type OpenCodeCredentialSpelling,
  type OpenCodeTokenRange } from './credentialNames.js';
import { openCodeParsedUrl, openCodeProxyPassword, openCodeUrlQueryOuter, openCodeUrlQueryValues } from './credentialUrls.js';
import { OPENCODE_REFERENCE } from './configurationDocuments.js';
import { OPENCODE_CREDENTIAL_SOURCES, type OpenCodeLearnCredential } from './credentialSources.js';
import { openCodeConfiguredSyntax, openCodeNpmReferenceSyntax, openCodeProjectOrigin, type OpenCodeValueOrigin,
  type OpenCodeValueSpan } from './credentialValue.js';
import { OPENCODE_KEY_OPENING_MS, OPENCODE_KEY_RETRY_MAX_MS, OPENCODE_KEY_RETRY_MS, openCodeOpenKeys } from './keyOpening.js';
import type { OpenCodeOutputHolds } from './outputHolds.js';
import type { OpenCodeConfigurationSpellings } from './configurationSpellings.js';
import { createOpenCodeProtectedSpellings, type OpenCodeSpellingProtection as Protection } from './protectedSpellings.js';

type Admission = 'configured' | 'raw' | 'declared' | 'npm' | 'ambiguous';
type ConsumerReading = Readonly<{ literalScheme?: true; keepsLineEnding?: true; fileText?: string }>;
const FINAL_LINE_ENDING = /(?:\r\n|[\r\n])$/u;
const credentialReadings = (exact: string) => [...new Set([openCodeTrimCredential(exact), exact.replace(FINAL_LINE_ENDING, '')])]
  .filter((reading) => reading !== exact && openCodePrivateCredential(reading));

export interface OpenCodeCredentialSet {
  readonly values: ReadonlySet<string>;
  /** Advances when a spelling or a distinct protection claim is learned. */
  readonly revision: () => number;
  /** Learn a value through its declared source policy. */
  readonly observe: OpenCodeLearnCredential;
  readonly registerWritten: (spellings: readonly OpenCodeConfigurationSpellings[]) => void;
  readonly tokenRanges: (value: string) => readonly OpenCodeTokenRange[] | undefined;
  /** Whether an encrypted key still has candidate passphrases to try: a round runs, or one its bound cut short is due again. */
  readonly pending: () => boolean;
  /** `listener` is told as attempts begin, and as a bound cuts them short with candidates left: the turns running then warn. */
  readonly whenPending: (listener: () => void) => () => void;
  /** Stops the round in progress (its helper process with it) and every later one. */
  readonly dispose: () => void;
}

/** The longest passphrase OpenSSL reads for a PEM key, in bytes. */
const PASSPHRASE_BYTES = 1_023;

/**
 * `holds`: the guard's output waits. An encrypted key is opened off the event loop (`keyOpening.ts`), in rounds: each
 * begins once the reads in flight have learned their values and has its own bound (`openingMs`). A round new values
 * start holds output while it runs (a key printed decrypted waits for it); one that does not finish in time is
 * reported late, as a read is, and never ends another wait or delays OpenCode's work. A candidate its bound cut off is
 * never dropped: a later round tries it in the background, without holding output, while turns warn (`pending`); rounds
 * that try nothing new wait longer each time. One round runs at a time, and one ends only once its helper has.
 */
export function createOpenCodeCredentialSet(options: Readonly<{ holds?: Pick<OpenCodeOutputHolds, 'holding' | 'inFlight'>; openingMs?: number;
  retryMs?: number }> = {}): OpenCodeCredentialSet {
  const { values, protect, revision, tokenRanges, register } = createOpenCodeProtectedSpellings();
  const protectExact = (value: string) => {
    let grew = protect(value);
    for (const reading of credentialReadings(value)) grew = protect(reading, null) || grew;
    return grew;
  };
  /**
   * Encrypted key blocks not yet opened, with the values the helper reported failing to open each: every protected value
   * of one line within OpenSSL's 1,023 bytes is tried once, and only an attempt made counts. In the order rounds try them.
   */
  const locked = new Map<string, Set<string>>();
  let round: Promise<void> | undefined;
  let again = false;
  let retry: NodeJS.Timeout | undefined;
  const disposal = new AbortController();
  const listeners = new Set<() => void>();
  const tell = () => { for (const listener of listeners) listener(); };
  /** The next background round's delay, doubled after each round that tried nothing. */
  let delay = options.retryMs ?? OPENCODE_KEY_RETRY_MS;
  let progressed = false;
  const candidates = (tried: ReadonlySet<string>) => [...values].filter((value) => !tried.has(value) && !value.includes('\n')
    && Buffer.byteLength(value) <= PASSPHRASE_BYTES);
  const untried = () => [...locked.values()].some((tried) => candidates(tried).length > 0);
  async function attempt(hold: ReturnType<NonNullable<typeof options.holds>['holding']> | undefined, learning: Promise<void> | undefined) {
    await learning?.catch(() => undefined);
    again = false;
    const jobs = [...locked].map(([block, tried]) => ({ block, passphrases: candidates(tried) })).filter((job) => job.passphrases.length > 0);
    if (jobs.length === 0) return hold?.done(true);
    const openingMs = options.openingMs ?? OPENCODE_KEY_OPENING_MS;
    hold?.sending(openingMs);
    const finished = await openCodeOpenKeys(jobs, AbortSignal.any([AbortSignal.timeout(openingMs), disposal.signal]), (block, passphrase, key) => {
      progressed = true;
      // A key is protected as the attempt that opened it reports it, so a round its bound then cuts short keeps it, and a
      // candidate counts as tried for a key once it failed to open it.
      if (key === undefined) locked.get(block)?.add(passphrase);
      else if (locked.delete(block)) for (const form of openCodeExportedKeyForms(key)) protectExact(form);
    }).then(() => true, () => false);
    // The key whose derivation the bound overtook goes to the back: the next round tries the others first.
    const stalled = finished ? undefined : jobs.map(({ block }) => [block, locked.get(block)] as const)
      .find(([, tried]) => tried !== undefined && candidates(tried).length > 0);
    if (stalled && locked.size > 1) {
      locked.delete(stalled[0]);
      locked.set(stalled[0], stalled[1]!);
    }
    hold?.done(finished);
  }
  /** A round: holding output when new values start it; in the background when it takes up what a bound cut off. */
  const begin = (holding: boolean) => {
    if (disposal.signal.aborted) return;
    // The wait is taken now, so output holds from this moment; the attempts follow the reads already in flight.
    const learning = options.holds?.inFlight();
    const hold = holding ? options.holds?.holding() : undefined;
    progressed = false;
    tell();
    round = attempt(hold, learning).finally(() => {
      round = undefined;
      if (disposal.signal.aborted) return;
      if (again) unlock();
      else if (untried() && !retry) {
        delay = progressed ? options.retryMs ?? OPENCODE_KEY_RETRY_MS : Math.min(delay * 2, OPENCODE_KEY_RETRY_MAX_MS);
        tell();
        retry = setTimeout(() => {
          retry = undefined;
          if (!round && untried()) begin(false);
        }, delay);
        retry.unref();
      }
    });
  };
  const unlock = () => {
    if (locked.size === 0) return;
    if (round) {
      again = true;
      return;
    }
    begin(true);
  };
  // Its disposal, on the one cleanup owner: no key opening goes on after it.
  const disposer = createOpenCodeCleanupOwner({ join: 'attempt', start: () => ({ done: Promise.resolve() }),
    announce: () => {
      if (!disposal.signal.aborted) disposal.abort();
      clearTimeout(retry);
      retry = undefined;
      listeners.clear();
    } });
  const learn = (value: unknown, minimum: number, source: Admission,
    spellings: readonly OpenCodeCredentialSpelling[] = [], entry?: OpenCodeCredentialEntry, origin?: OpenCodeValueOrigin,
    npmSyntax?: string, { literalScheme, keepsLineEnding, fileText }: ConsumerReading = {}) => {
    if (typeof value !== 'string' || !value) return;
    const declaredValue = source === 'declared';
    const protectValue = (text: string, alternatives: readonly OpenCodeCredentialSpelling[],
      token: Protection, originalFile?: string) => {
      const forms = openCodeCredentialForms(text);
      const trimmed = openCodeTrimCredential(text);
      const withoutEnding = text.replace(FINAL_LINE_ENDING, '');
      // A standalone private key is a credential even with padding. A mixed PEM file only teaches its private blocks.
      const exact = declaredValue || forms.includes(trimmed) || forms.includes(text);
      let grew = false;
      const protectRange = (start: number, end: number, range: Protection) => {
        grew = protect(text.slice(start, end), range) || grew;
        for (const spelling of alternatives) {
          if (range === null && spelling.exactOnly) continue;
          const written = openCodeSliceSpelling(spelling, start, end);
          const writtenRange: Protection = range && [written.offsets[range[0]]!, written.offsets[range[1]]!];
          grew = protect(written.text, writtenRange) || grew;
        }
      };
      if (exact) {
        protectRange(0, text.length, token);
        for (const reading of credentialReadings(text)) {
          const start = text.indexOf(reading);
          protectRange(start, start + reading.length, null);
        }
        // Consumers that trim a file may still echo its original text.
        if (originalFile?.trim() === text && FINAL_LINE_ENDING.test(originalFile)) {
          grew = protect(originalFile, null) || grew;
          grew = protect(originalFile.replace(FINAL_LINE_ENDING, ''), null) || grew;
        }
      }
      for (const form of forms) {
        if (exact && (form === text || form === trimmed || form === withoutEnding)) continue;
        grew = protectExact(form) || grew;
      }
      return grew;
    };
    const syntaxOf = (text: string, spans?: OpenCodeValueOrigin) =>
      source === 'configured' || origin !== undefined ? openCodeConfiguredSyntax(text, spans) : undefined;
    const protectClassified = (text: string, written: readonly OpenCodeCredentialSpelling[], spans: OpenCodeValueOrigin | undefined,
      field?: OpenCodeCredentialEntry, syntax = syntaxOf(text, spans), literal = false, originalFile?: string) => {
      let grew = false;
      let whole = false;
      const claims = source === 'ambiguous' ? openCodeCommonCredentialClaims(text, minimum, field, literal)
        : openCodeCredentialClaims(text, minimum, declaredValue, field, syntax, literal);
      for (const part of claims) {
        const end = part.start + part.value.length;
        const forms = written.map((spelling) => openCodeSliceSpelling(spelling, part.start, end));
        const complete = part.start === 0 && end === text.length;
        whole ||= complete;
        grew = protectValue(part.value, forms, part.tokenRange, complete ? originalFile : undefined) || grew;
      }
      return { grew, whole };
    };
    const literal = literalScheme || (keepsLineEnding === true && FINAL_LINE_ENDING.test(value));
    const initial = protectClassified(value, spellings, origin, entry, npmSyntax, literal, fileText);
    let { grew } = initial;
    // A credential-bearing URL can be echoed as its password or query components.
    const parsed = initial.whole && openCodeParsedUrl(value);
    if (parsed) {
      const protectComponent = (text: string, span: OpenCodeValueSpan, forms: readonly OpenCodeCredentialSpelling[],
        written?: OpenCodeCredentialSpelling) => {
        const alternatives = written ? spellings.map((spelling) => openCodeUrlQueryOuter(written, span[0], spelling)) : [];
        const spans = origin === undefined ? undefined : openCodeProjectOrigin(origin, ...span, written) ?? [];
        const syntax = npmSyntax === undefined ? undefined : openCodeNpmReferenceSyntax(text, npmSyntax.slice(...span), written?.offsets);
        grew = protectClassified(text, [...forms, ...alternatives], spans, undefined, syntax).grew || grew;
      };
      const password = openCodeProxyPassword(value, parsed);
      if (password) protectComponent(password.value, password.span, password.spellings, password.written);
      for (const part of openCodeUrlQueryValues(value, parsed)) {
        protectComponent(part.value, [part.from, part.to], part.spellings, part.written);
      }
    }
    const syntax = syntaxOf(value, origin);
    for (const part of syntax === undefined ? [] : openCodeReferenceDefaults(syntax)) {
      const end = part.start + part.value.length;
      const text = value.slice(part.start, end);
      if (entry?.mode === 'template' && text.match(OPENCODE_REFERENCE)) continue;
      const written = spellings.map((spelling) => openCodeSliceSpelling(spelling, part.start, end));
      const spans = openCodeProjectOrigin(origin, part.start, end);
      const named = openCodeNameClass(part.name) === 'credential';
      const field = entry && { ...entry, mode: 'entry' as const,
        whole: entry.whole || named, headerRules: !named && entry.headerRules };
      grew = protectClassified(text, written, spans, field, undefined, literal).grew || grew;
    }
    for (const block of initial.whole ? openCodeEncryptedKeyBlocks(value) : []) {
      if (locked.has(block)) continue;
      locked.set(block, new Set());
      grew = true;
    }
    if (grew) unlock();
  };

  return Object.freeze<OpenCodeCredentialSet>({
    values,
    revision, tokenRanges,
    registerWritten(spellings) { if (register(spellings)) unlock(); },
    pending: () => !disposal.signal.aborted && untried(),
    whenPending(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      void disposer.attempt();
    },
    observe({ source, value, spellings, entry, referenceText, origin: spans, ...scalar }) {
      const policy = OPENCODE_CREDENTIAL_SOURCES[source];
      const npmText = referenceText ?? entry?.npmReferenceText;
      const reading = { literalScheme: 'literalScheme' in policy ? policy.literalScheme : undefined,
        keepsLineEnding: 'keepsLineEnding' in policy ? policy.keepsLineEnding : undefined,
        fileText: 'fileText' in scalar ? scalar.fileText : undefined };
      const references = 'references' in policy ? policy.references : npmText === undefined ? undefined : 'npm';
      const origin = spans === 'ambiguous' ? spans : 'declared' in policy ? 'declared' : references ?? policy.origin;
      const traced = spans === 'ambiguous' ? undefined : spans;
      if (!entry || typeof value !== 'string') {
        if ((source === 'credentialFileExpression' || source === 'inferredFileExpression') && typeof value === 'string') {
          // OpenCode's second pass expands file references only. Shell syntax inside the path has no separate meaning.
          const literal = value.replace(OPENCODE_REFERENCE, (reference, kind: string) => kind === 'file' ? '' : reference);
          if ([...literal].length >= policy.minimum) learn(value, policy.minimum, 'raw', spellings);
          return;
        }
        const authorization = 'authorization' in scalar && scalar.authorization;
        const header = typeof value === 'string' && authorization ? openCodeHeaderEntry(authorization) : undefined;
        learn(value, policy.minimum, origin, spellings, header, traced, npmText, reading);
        return;
      }
      const { name, mode, nameKind } = entry;
      const named = nameKind === 'query' || (nameKind ? openCodeNameClass(name, nameKind) === 'credential' : openCodeCredentialNamed(name));
      const header = openCodeHeaderEntry(name);
      const classified = { ...header, mode, authorization: policy.grammar === 'header', headerRules: nameKind === undefined,
        whole: policy.grammar === 'header' ? header.whole : named,
        credentialNamed: named };
      learn(value, policy.minimum, origin, spellings, classified, traced, npmText, reading);
    },
  });
}
