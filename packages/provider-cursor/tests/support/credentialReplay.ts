// ------------------------------------------------------------------------------------------------
//                credentialReplay.ts - Differential replay across native credential routes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderDiagnostic, ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { parseCursorRunSelection } from '../../src/index.js';
import { createScriptedCursorSdk, type CursorFixture } from '../../src/testing/index.js';
import { collect, events, fakeKey, nativeOptions, sessionInput, turn } from '../support.js';
import { replace, visit } from './wire.js';
import { compatibility, recordings, shellShapes } from './recordings.js';
import { routes, withCredentialRoute, type Route } from './credentialRoutes.js';

export const ordinary = 'Q'.repeat(fakeKey.length);
export async function replay(rows: CursorFixture['rows'], displayPolicy?: ProviderDisplayPolicy, route: Route | 'none' = 'option',
  recording = compatibility, ordered = false) {
  const sdk = createScriptedCursorSdk({ ...recording, rows }, { ordered });
  const diagnostics: ProviderDiagnostic[] = [];
  return withCredentialRoute(route, sdk, async ({ instance }) => {
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = await collect(session.startTurn(turn).outputs);
    assert.deepEqual(sdk.calls.wire, rows, 'every fixture row passed unchanged to the scripted SDK');
    assert.deepEqual(sdk.calls.streamSupport, [ordered]);
    return { outputs, observed: events(outputs), diagnostics, ingress: sdk.calls.ingress,
      writes: { create: sdk.calls.create.map((value) => nativeOptions(value)!), resume: sdk.calls.resume.map(({ agentId, options }) => ({ agentId, options: nativeOptions(options) })), send: sdk.calls.send, effects: sdk.calls.effects } };
  }, { onDiagnostic: (entry) => diagnostics.push(entry), ...(displayPolicy ? { displayPolicy } : {}) });
}

export function semantic(result: Awaited<ReturnType<typeof replay>>, replacement = ordinary) {
  const ids = new Map<string, string>();
  function project(value: unknown, field?: string, mcpNames = false): unknown {
    if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8').replaceAll(replacement, '[REDACTED]');
    if (typeof value === 'string') {
      if (field === 'mcpServerId' || field === 'mcpToolId' || (mcpNames && (field === 'serverName' || field === 'toolName'))) {
        return value.replaceAll(fakeKey, replacement);
      }
      if (field && ['itemId', 'collaborationId', 'parentCollaborationId', 'rootCollaborationId', 'artifactId', 'artifactIds', 'conversationId'].includes(field)) {
        if (!ids.has(value)) ids.set(value, `id-${ids.size}`);
        return ids.get(value);
      }
      return value.replaceAll(replacement, '[REDACTED]');
    }
    if (Array.isArray(value)) {
      return field === 'artifactIds' ? value.map((entry) => project(entry, field)).sort() : value.map((entry) => project(entry));
    }
    if (value && typeof value === 'object') {
      const mcp = 'itemKind' in value && value.itemKind === 'mcp_tool_call';
      return Object.fromEntries(Object.entries(value)
        .filter(([key]) => !['occurredAt', 'createdAt', 'updatedAt', 'terminalAt', 'digest', 'byteSize'].includes(key))
        .map(([key, entry]) => [key, project(entry, key, mcpNames || (mcp && key === 'details'))]));
    }
    return value;
  }
  return project([result.outputs, result.diagnostics]);
}

function withoutMachineReferences(outputs: Awaited<ReturnType<typeof replay>>['outputs']) {
  return outputs.map((output) => {
    if (output.kind === 'event') {
      const { event, evidence } = output;
      const payload = (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed')
        && event.payload.itemKind === 'mcp_tool_call' && event.payload.details
        ? { ...event.payload, details: { ...event.payload.details, serverName: undefined, toolName: undefined } }
        : event.payload;
      return { ...output, event: { ...event, providerRefs: undefined, payload },
        evidence: evidence?.source === 'cursor.native_identifiers' ? undefined : evidence };
    }
    if (output.kind === 'artifact') return { ...output, providerRefs: undefined };
    return output;
  });
}

// These historical handles lack identity. A planted credential in the result's
// native selection takes precedence over that gap. Validate the entire attachment
// in both runs before comparing everything else, including the terminal event.
function checkUnavailable(result: Awaited<ReturnType<typeof replay>>, reason: 'protected' | 'missing_identity', location: string) {
  let terminals = 0;
  const outputs = result.outputs.map(output => {
    if (output.kind !== 'event' || output.event.type !== 'turn.completed') return output;
    terminals++;
    const { evidence, ...terminal } = output;
    assert.deepEqual(parseCursorRunSelection(evidence), { kind: 'unavailable', reason }, location);
    return terminal;
  });
  assert.equal(terminals, 1, location);
  return semantic({ ...result, outputs });
}

// The paid recordings and the synthetic shapes they lack, each replayed at every string position.
const replayed = [...recordings, shellShapes];

export function registerCredentialMatrix(ordered: boolean, indices: readonly number[]) {
  test(`every recording string position guards start, middle and end in ${ordered ? 'ordered' : 'direct'} transcript mode (recordings ${indices.join(', ')})`, async (t) => {
    for (const index of indices) {
      const recording = replayed[index]!;
      const envelope = { rows: recording.rows, result: recording.result };
      const paths = visit(envelope, (value, path) => typeof value === 'string' && (path[0] === 'result' || path[2] === 'payload'));
      assert.equal(paths.length, [332, 71, 81, 77, 26, 248, 21, 48, 21, 4, 57][index], recording.origin);
      const withoutKey = await replay(recording.rows, undefined, 'none', recording, ordered);
      assert(!Object.hasOwn(withoutKey.writes.create[0]!, 'apiKey'));
      for (const route of routes) {
        const withKey = await replay(recording.rows, undefined, route, recording, ordered);
        assert.deepEqual(semantic(withKey), semantic(withoutKey), `${recording.origin} ${route} credential-free baseline`);
        let projected = 0;
        let checked = 0;
        for (const path of paths) {
          for (const fraction of [0, 0.5, 1]) {
            const seen: string[] = [];
            const withValue = (value: string) => replace(envelope, path, (raw) => {
              const before = String(raw);
              const split = Math.floor(before.length * fraction);
              return before.slice(0, split) + value + before.slice(split);
            });
            const credential = withValue(fakeKey);
            const twin = withValue(ordinary);
            assert.notEqual(JSON.stringify(credential), JSON.stringify(twin));
            const privateReplay = await replay(credential.rows, (value) => { seen.push(value); return value; }, route, { ...recording, result: credential.result }, ordered);
            const ordinaryReplay = await replay(twin.rows, undefined, route, { ...recording, result: twin.result }, ordered);
            const location = JSON.stringify([route, path, fraction]);
            assert.notDeepEqual(privateReplay.ingress, ordinaryReplay.ingress, location);
            assert(!JSON.stringify([withoutMachineReferences(privateReplay.outputs), privateReplay.diagnostics, seen]).includes(fakeKey), location);
            if (path[0] === 'result' && (path[1] === 'id' || path[1] === 'requestId' || (path[1] === 'model' && path[2] === 'id'))) {
              assert.deepEqual(checkUnavailable(privateReplay, 'protected', location),
                checkUnavailable(ordinaryReplay, 'missing_identity', location), location);
            } else assert.deepEqual(semantic(privateReplay), semantic(ordinaryReplay), location);
            assert.deepEqual(privateReplay.writes, ordinaryReplay.writes, location);
            if (seen.some((value) => value.includes('[REDACTED]'))) projected++;
            checked++;
          }
        }
        t.diagnostic(`${recording.origin}, ${route}: ${paths.length} string positions, ${checked} paired placements, ${projected} display projections`);
        assert.equal(checked, paths.length * 3, `recording ${index}`);
      }
    }
  });
}
