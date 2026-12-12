// ------------------------------------------------------------------------------------------------
//                fittedText.ts - Text the credential guard settled, as a type of its own, and the only way raw text is published (D56, item 6)
// ------------------------------------------------------------------------------------------------

import { joinOpenCodeSettled, OPENCODE_CREDENTIAL_PLACEHOLDER, openCodeSettleValue, openCodeUnsettled,
  type OpenCodeSchemeOf, type OpenCodeSettledText } from './credentialStream.js';

const FITTED: unique symbol = Symbol('OpenCodeFittedText');

/**
 * Text the guard published, with its spans (each placeholder the settlement rule put there, and each structural name kept verbatim
 * within it) and whether a display showed it (the policy already saw what it shows). Only the guard makes one. Strings
 * have no identity, so a later guard rechecks only a value handed to it as this type, between its spans; any other text
 * is raw native text, settled whole as the settlement rule settles a native value.
 */
export interface OpenCodeFittedText extends OpenCodeSettledText {
  readonly shown: boolean;
  readonly [FITTED]: true;
}

export const isOpenCodeFittedText = (value: unknown): value is OpenCodeFittedText =>
  typeof value === 'object' && value !== null && (value as { [FITTED]?: unknown })[FITTED] === true;

/** A draft's string as it reads, fitted or not. */
export const openCodeTextOf = (value: string | OpenCodeFittedText): string => (typeof value === 'string' ? value : value.text);

export interface OpenCodeFittedTexts {
  /** `settled` as the guard publishes it; `shown` when a display published it as the policy showed it. */
  readonly published: (settled: OpenCodeSettledText, shown?: boolean) => OpenCodeFittedText;
  /** One whole native value as the settlement rule publishes it: its whole credentials, and the runs at its ends from half of one on. */
  readonly native: (text: string) => OpenCodeFittedText;
  /** Published text checked again for whole credentials learned since, between its spans only. */
  readonly recheck: (published: OpenCodeFittedText) => OpenCodeFittedText;
  /** The one entry for every later guard: fitted text rechecked between its spans; any string, raw, settled as a native value. */
  readonly guard: (value: OpenCodeFittedText | string) => OpenCodeFittedText;
  /**
   * What a display policy returned for published text: its spans cannot be known, so each placeholder spelling in it is
   * a unit no credential is matched into, and the rest is checked for whole credentials.
   */
  readonly derived: (text: string) => OpenCodeFittedText;
  /** Pieces as one text, the fitted ones' spans kept; a string piece is raw and settled as native first. */
  readonly join: (pieces: readonly (OpenCodeFittedText | string)[]) => OpenCodeFittedText;
  /** A structural name within text (a form's key or choice value), one span no guard matches into, published as written. */
  readonly verbatim: (name: string) => OpenCodeFittedText;
}

export function createOpenCodeFittedTexts(input: Readonly<{
  values: () => readonly string[];
  expression: () => RegExp | null;
  /** Each value's scheme prefix, by the branch that learned it (`credentialStream.ts`). */
  scheme?: OpenCodeSchemeOf;
}>): OpenCodeFittedTexts {
  const published = (settled: OpenCodeSettledText, shown = false): OpenCodeFittedText =>
    Object.freeze({ text: settled.text, spans: settled.spans, shown, [FITTED]: true as const });
  /** Whole credentials in text that holds no span: what the guard published between its spans. */
  const between = (text: string): OpenCodeSettledText => {
    const expression = input.expression();
    return expression && text ? openCodeSettleValue(input.values(), text, false, text.search(expression) >= 0, false, input.scheme) : openCodeUnsettled(text);
  };
  const native = (text: string) => {
    const expression = input.expression();
    return published(expression && text ? openCodeSettleValue(input.values(), text, true, text.search(expression) >= 0, true, input.scheme)
      : openCodeUnsettled(text));
  };
  const recheck = (fitted: OpenCodeFittedText) => {
    const parts: OpenCodeSettledText[] = [];
    let at = 0;
    for (const [start, end] of fitted.spans) {
      parts.push(between(fitted.text.slice(at, start)), { text: fitted.text.slice(start, end), spans: [[0, end - start]] });
      at = end;
    }
    return published(joinOpenCodeSettled([...parts, between(fitted.text.slice(at))]), fitted.shown);
  };
  const unit = { text: OPENCODE_CREDENTIAL_PLACEHOLDER, spans: [[0, OPENCODE_CREDENTIAL_PLACEHOLDER.length]] } as const;
  const guard = (value: OpenCodeFittedText | string) => (typeof value === 'string' ? native(value) : recheck(value));
  return Object.freeze({
    published,
    native,
    recheck,
    guard,
    derived: (text: string) => published(joinOpenCodeSettled(text.split(OPENCODE_CREDENTIAL_PLACEHOLDER)
      .flatMap((part, index) => [...(index ? [unit] : []), between(part)]))),
    join: (pieces: readonly (OpenCodeFittedText | string)[]) => published(joinOpenCodeSettled(pieces.map(guard))),
    verbatim: (name: string) => published({ text: name, spans: name ? [[0, name.length]] : [] }),
  });
}
