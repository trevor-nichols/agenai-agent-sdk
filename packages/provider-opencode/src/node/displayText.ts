// ------------------------------------------------------------------------------------------------
//                displayText.ts - OpenCode text as the application asked to show it (D33) - provider kit
// ------------------------------------------------------------------------------------------------

import type { AgentCollaborationNode, AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { chunkAgentCanonicalText, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { OPENCODE_PROVIDER_KEY } from '../capabilities.js';
import { openCodeApplicationValue } from './applicationCallbacks.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { joinOpenCodeSettled, openCodeUnsettled, type OpenCodeSettledText } from './credentialStream.js';
import { fitOpenCodeSettledText, type OpenCodeTextForm } from './fit.js';
import type { OpenCodeFittedText } from './fittedText.js';
import { createOpenCodePublication, type OpenCodeCollaborationIdentity, type OpenCodePublishedNodeField } from './publication.js';
import { recentStrings } from './recentStrings.js';
import type { OpenCodeNative, OpenCodeRawText } from './raw.js';

/**
 * Every published OpenCode text passes through this once. The instance's credentials are replaced first, before the
 * policy or anything else sees the text. Without a policy OpenCode's text is then published as written, bounded only by
 * protocol limits. With one, the policy sees each OpenCode value once, before any bound; what it returns is published
 * as is, and the final publication pass applies the policy only to text the provider wrote.
 */
export interface OpenCodeDisplay {
  /** The instance's credentials, for what the provider returns outside the display. */
  readonly credentials: OpenCodeCredentialGuard;
  /**
   * OpenCode's text for one field, with optional observation before and after the protocol bound. `settle` gives the
   * whole value as the settlement rule publishes it (by default as a value of its own); the bound cuts only what that publishes.
   */
  readonly text: (value: OpenCodeNative | undefined, maximum: number, field: string, observe?: DisplayTextObserver,
    settle?: (raw: string) => OpenCodeSettledText) => OpenCodeFittedText | undefined;
  /**
   * A field derived from text a stream already published (a snapshot mirroring it): checked again for whole credentials
   * only, never judged again for a run that diverges or is still pending at its end, and cut between its units, its placeholders kept whole.
   */
  readonly derived: (value: OpenCodeSettledText, maximum: number, field: string) => OpenCodeFittedText | undefined;
  /** Text the provider settled just now (OpenCode's strings each settled whole, joined with its words), for one field. */
  readonly bounded: (value: OpenCodeSettledText, maximum: number, field: string, observe?: DisplayTextObserver) => OpenCodeFittedText | undefined;
  /** OpenCode's streamed text for one delta (a piece its stream published), cut into protocol chunks only after the policy saw it whole. */
  readonly chunks: (value: OpenCodeFittedText, field: string) => readonly OpenCodeFittedText[];
  /** Provider text around parts `text` produced; every part must be one, so the policy never sees a part twice. */
  readonly compose: (literals: TemplateStringsArray, ...parts: readonly OpenCodeFittedText[]) => OpenCodeFittedText;
  /**
   * The application's own text (a turn's input summary), settled and fitted like OpenCode's and published as it is: no
   * policy sees it, and no later check judges it again.
   */
  readonly applicationText: (text: OpenCodeRawText, maximum: number) => OpenCodeFittedText | undefined;
  /**
   * OpenCode's text that locates something (a workspace-relative path), settled whole, its credentials replaced, and
   * published as written: a path the application must be able to open is never shown to the policy.
   */
  readonly locator: (text: OpenCodeRawText, maximum: number) => OpenCodeFittedText | undefined;
  /**
   * Text this display already published, cut to `maximum` by the one fitter between its units in `form`, each
   * placeholder one, and to the longest cut that `fits` (a bound such as bytes, which a longer cut never meets when a
   * shorter one does not): checked again for whole credentials only, and shown to no policy again.
   */
  readonly excerpt: (text: OpenCodeFittedText, maximum: number, form?: OpenCodeTextForm, fits?: (cut: string) => boolean) => OpenCodeFittedText | undefined;
  /**
   * Whether the policy shows a text published byte for byte (a plan's Markdown) exactly as written, its credentials
   * replaced: asked once, and a refusal, a throw or any change keeps the text from being offered.
   */
  readonly showsAsWritten: (value: OpenCodeFittedText, field: string) => boolean;
  /**
   * `build` with a policy's throw passed on rather than taken as a refusal, for text that has a fixed form of its own to
   * fall back on (a notice); everywhere else a throw refuses the value.
   */
  readonly strictly: <T>(build: () => T) => T;
  readonly publishOutput: (output: AgentProviderOutput) => AgentProviderOutput;
  readonly republishOutput: (output: AgentProviderOutput) => AgentProviderOutput;
  readonly publishConfigurationCatalog: (catalog: AgentConfigurationCatalog) => AgentConfigurationCatalog;
  readonly publishCollaborationNode: (node: AgentCollaborationNode) => AgentCollaborationNode;
  readonly nameCollaboration: (collaborationId: string, identity: () => OpenCodeCollaborationIdentity) => void;
  readonly latePublishedFields: () => readonly Readonly<{ collaborationId: string; field: OpenCodePublishedNodeField }>[];
}

type DisplayTextObserver = (policed: string | undefined, bounded: string | undefined) => void;

/**
 * The protocol carries request text (questions, and a permission's action, resources and patterns), item titles and plan
 * steps as written; the runtime takes authentication labels only as single-line canonical text; every other field is
 * canonical text (no surrounding whitespace).
 */
function textForm(field: string): OpenCodeTextForm {
  if (/^(?:question\.|permission\.|tool\.title$|plan\.step$)/u.test(field)) return 'verbatim';
  return field.startsWith('authentication.') ? 'single_line' : 'canonical';
}

/** Characters of memoized policy answers kept per display before the oldest is dropped. */
const RECENT_CHARACTERS = 4 * 1_024 * 1_024;

export function createOpenCodeDisplay(credentials: OpenCodeCredentialGuard, policy?: ProviderDisplayPolicy): OpenCodeDisplay {
  let strict = 0;
  /** The application's policy on one display value; one that throws refuses it, so a label falls back and no turn ends. */
  const ask = (value: string, field: string): string | undefined => {
    if (!policy) return value;
    return openCodeApplicationValue(() => policy(value, { field, kind: 'display', providerKey: OPENCODE_PROVIDER_KEY }),
      strict > 0 ? (error) => { throw error; } : undefined);
  };
  /**
   * What the policy shows of settled text: the text with its spans when it returns it unchanged; else what it returned,
   * whose spans cannot be known, checked again (`derived`).
   */
  const police = (settled: OpenCodeFittedText, field: string) => {
    const policed = ask(settled.text, field);
    return policed === undefined ? undefined : policed === settled.text ? settled : credentials.derived(policed);
  };
  const memo = recentStrings(RECENT_CHARACTERS);
  /** Text this display published, fitted with its spans as shown (the final pass shows it to no policy again). */
  const publish = (settled: OpenCodeSettledText) => credentials.published(settled, true);
  /**
   * A field's text through the one fitter (`fit.ts`): settled whole first (OpenCode's value as a value of its own, or as
   * `settle` gives it; text already published checked again for whole credentials), shown to the policy once, then cut
   * between units of what is published, a placeholder being one. What a policy returns is checked again for whole
   * credentials with the set known now.
   */
  const render = (settled: OpenCodeSettledText | undefined, maximum: number, field: string, observe?: DisplayTextObserver) => {
    if (!settled?.text) return undefined;
    const safe = settled.text;
    const key = `${field}\u0000${safe}`;
    const memoized = memo.has(key);
    const projected = memoized ? memo.get(key) : ask(safe, field);
    if (policy && !memoized) memo.set(key, projected);
    const shown = projected === undefined ? undefined : projected === safe ? settled : credentials.derived(projected);
    const bounded = shown === undefined ? undefined : fitOpenCodeSettledText(shown, maximum, textForm(field));
    observe?.(shown?.text, bounded?.text);
    return bounded === undefined ? undefined : publish(bounded);
  };
  return Object.freeze({
    credentials,
    text: (value: OpenCodeNative | undefined, maximum: number, field: string, observe?: DisplayTextObserver,
      settle: (raw: string) => OpenCodeSettledText = credentials.settleValue) =>
      render(typeof value === 'string' && value ? settle(value) : undefined, maximum, field, observe),
    derived: (value: OpenCodeSettledText, maximum: number, field: string) => render(credentials.recheck(credentials.published(value)), maximum, field),
    bounded: (value: OpenCodeSettledText, maximum: number, field: string, observe?: DisplayTextObserver) => render(value, maximum, field, observe),
    chunks(value: OpenCodeFittedText, field: string) {
      const policed = value.text ? police(credentials.recheck(value), field) : undefined;
      if (!policed?.text) return [];
      let at = 0;
      return chunkAgentCanonicalText(policed.text).map((chunk) => {
        const spans = policed.spans.flatMap(([start, end]): (readonly [number, number])[] => (end <= at || start >= at + chunk.length ? []
          : [[Math.max(start, at) - at, Math.min(end, at + chunk.length) - at]]));
        at += chunk.length;
        return publish({ text: chunk, spans });
      });
    },
    compose(literals: TemplateStringsArray, ...parts: readonly OpenCodeFittedText[]) {
      if (policy && parts.some((part) => !part.shown)) throw new TypeError('opencode_display_part_unpublished');
      return publish(joinOpenCodeSettled(literals.flatMap((literal, index) => [openCodeUnsettled(literal),
        ...(index < parts.length ? [credentials.recheck(parts[index]!)] : [])])));
    },
    excerpt(text: OpenCodeFittedText, maximum: number, form: OpenCodeTextForm = 'canonical', fits: (cut: string) => boolean = () => true) {
      const settled = credentials.recheck(text);
      const cut = (units: number) => fitOpenCodeSettledText(settled, units, form);
      let [low, high] = [0, Math.min(maximum, settled.text.length)];
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const candidate = cut(middle);
        if (candidate === undefined || fits(candidate.text)) low = middle;
        else high = middle - 1;
      }
      const bounded = cut(low);
      return bounded === undefined || !fits(bounded.text) ? undefined : publish(bounded);
    },
    locator(text: OpenCodeRawText, maximum: number) {
      const bounded = fitOpenCodeSettledText(credentials.settleValue(text), maximum, 'canonical');
      return bounded === undefined ? undefined : publish(bounded);
    },
    applicationText(text: OpenCodeRawText, maximum: number) {
      const bounded = fitOpenCodeSettledText(credentials.settleValue(text), maximum, 'verbatim');
      return bounded === undefined ? undefined : publish(bounded);
    },
    showsAsWritten(value: OpenCodeFittedText, field: string) {
      const safe = credentials.recheck(value).text;
      return ask(safe, field) === safe;
    },
    strictly<T>(build: () => T): T {
      strict += 1;
      try {
        return build();
      } finally {
        strict -= 1;
      }
    },
    ...createOpenCodePublication(credentials, policy),
  });
}
