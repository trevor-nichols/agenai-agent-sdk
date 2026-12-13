// ------------------------------------------------------------------------------------------------
//                toolArtifacts.ts - Attribution for Cursor tool artifact outputs
// ------------------------------------------------------------------------------------------------

import { parseAgentArtifactId } from '@agen-ai/agent-protocol';
import { createAgentArtifactOutput, type CreateAgentArtifactCandidateInput } from '@agen-ai/agent-runtime';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { CursorDisplay } from './display.js';
import { string } from './native.js';
import type { CursorPublication, CursorReferences } from './publication.js';

export function publishCursorArtifact(pub: CursorPublication, candidate: CreateAgentArtifactCandidateInput, refs?: CursorReferences) {
  const visible = pub.references(refs).providerRefs;
  const output = createAgentArtifactOutput(candidate, visible ? { providerRefs: visible } : undefined);
  pub.push(output);
  if (refs) pub.event('artifact.referenced', { artifact: output.candidate.descriptor }, refs);
  return output.candidate.descriptor.artifactId;
}

export function cursorMediaArtifact(pub: CursorPublication, display: CursorDisplay, cwd: string,
  nativeKind: string, result: Readonly<Record<string, unknown>>, refs?: CursorReferences) {
  const path = nativeKind === 'generateImage' ? string(result.filePath)
    : nativeKind === 'recordScreen' ? string(result.path) : undefined;
  if (!path) return undefined;
  const filePath = resolve(cwd, path);
  // A file source is an actual address. Replacing part of it would redirect
  // the application to another file. The projected observation still shows it.
  const visible = display.unchangedNativeValue(filePath);
  if (!display.unchangedNativeValue(path) || !visible) {
    pub.event('runtime.warning', { code: 'cursor_artifact_source_private',
      message: 'Cursor supplied a private file address for this artifact.' }, refs);
    return undefined;
  }
  if (filePath.length > 4_096 || /[\u0000-\u001F\u007F-\u009F]/u.test(path) || path.trim() !== path) return undefined;
  const image = nativeKind === 'generateImage';
  return publishCursorArtifact(pub, {
    descriptor: { artifactId: parseAgentArtifactId(randomUUID()), kind: image ? 'image' : 'file',
      displayName: image ? 'Cursor image' : 'Cursor screen recording' },
    source: { kind: 'file', filePath: visible.text },
    delivery: 'required_before_reference',
  }, refs);
}
