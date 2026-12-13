import { codexJoinPublishedText, codexLiteralText, type CodexPublishedText } from '../src/node/displayText.js';
// @ts-expect-error Arbitrary replacement wording cannot inherit an unrelated projection.
import { codexWholePublishedText } from '../src/node/displayText.js';
// @ts-expect-error Callers cannot wrap an unguarded projection.
import { codexProjectedText } from '../src/node/displayText.js';

export function checkProviderWording(path: { path: string }, source: CodexPublishedText, kind: 'command' | 'tool'): void {
  codexLiteralText('Approve');
  codexJoinPublishedText(`Approve ${kind} in `, source);

  // @ts-expect-error A normalized native path still needs its raw projection.
  codexLiteralText(path.path);
  // @ts-expect-error Composition cannot launder a native value into literal text.
  codexJoinPublishedText('Approve in ', path.path);
  // @ts-expect-error Interpolating an open string does not make it a provider phrase.
  codexLiteralText(`Approve in ${path.path}` as const);
  // @ts-expect-error Composition still requires a projection for an interpolated native path.
  codexJoinPublishedText(`Approve in ${path.path}`);
  // @ts-expect-error A spread drops the private source and cannot reattach it to changed text.
  codexJoinPublishedText({ ...source, text: path.path });
}

void [codexWholePublishedText, codexProjectedText];
