// ------------------------------------------------------------------------------------------------
//                discovery.ts - One verified Codex control menu and its private comparison facts
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { ControlError, containsHostSensitiveMaterial } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import type { CodexControlAccess, CodexControlMenu, CodexControlModel } from '../../controlTypes.js';
import type { CodexAppServerClient } from '../client.js';
import type { CodexJsonObject } from '../protocol.js';
import {
  observeVerifiedCodex, type CodexVerificationSource, type CodexVerificationPrivacy, type CodexVerifiedObservation,
} from '../verification/comparison.js';
import { fingerprint, identifier, incomplete, object, readControlFacts, sourceFacts, type CodexControlFacts } from './discoveryReads.js';
import { readCodexModelCatalog } from './modelCatalog.js';
import { eligibleControls, serviceTierFilter } from './eligibility.js';

export interface CodexControlSnapshot extends CodexVerifiedObservation {
  readonly menu: CodexControlMenu;
  readonly version: string;
  readonly inheritedAccess?: CodexControlAccess;
  readonly inheritedApprovalPolicy?: 'on-request' | 'never';
  readonly inheritedApprovalsReviewer?: 'user' | 'auto_review';
}

// The verified reader already checked dispatch aliases, visibility, effort membership and defaults.
// Inspect the extra fields before it collapses identical model rows from overlapping pages.
function modelFacts(row: CodexJsonObject) {
  const { serviceTiers, defaultServiceTier, multiAgentVersion, inputModalities, supportedReasoningEfforts } = row;
  // The verified identity compares effort sets, but catalog eligibility also depends on picker order.
  if (!Array.isArray(supportedReasoningEfforts)) incomplete();
  const effortOrder = supportedReasoningEfforts.map(entry => identifier(object(entry).reasoningEffort));
  let modalities: string[] | undefined;
  if (inputModalities != null) {
    if (!Array.isArray(inputModalities) || inputModalities.length > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) incomplete();
    modalities = inputModalities.map(identifier);
    if (new Set(modalities).size !== modalities.length) incomplete();
  }
  const tiers = new Set<string>();
  if (serviceTiers !== undefined) {
    if (!Array.isArray(serviceTiers) || serviceTiers.length > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) incomplete();
    for (const entry of serviceTiers) {
      const id = identifier(object(entry).id);
      if (tiers.has(id)) incomplete();
      tiers.add(id);
    }
    // "default" is Codex's explicit reset, independent of the model's named service tiers.
    tiers.add('default');
  }
  if (defaultServiceTier != null && !tiers.has(identifier(defaultServiceTier))) incomplete();
  return {
    effortOrder, ...(modalities && { modalities }),
    id: identifier(row.id), model: identifier(row.model), serviceTiers: [...tiers],
    ...(defaultServiceTier != null && { defaultServiceTier: identifier(defaultServiceTier) }),
    ...(multiAgentVersion != null && { multiAgentVersion: identifier(multiAgentVersion) }),
  };
}

export async function readControlSnapshot(
  source: CodexVerificationSource, client: CodexAppServerClient, cwd: string, signal: AbortSignal,
  check: () => void, privacy?: CodexVerificationPrivacy,
): Promise<CodexControlSnapshot> {
  const rows = new Map<string, ReturnType<typeof modelFacts>>();
  let before: ReturnType<typeof sourceFacts> | undefined;
  let reads: CodexControlFacts | undefined;
  let catalog: ReturnType<typeof readCodexModelCatalog> | undefined;
  let catalogDigest: string | undefined;
  let imageAccount = false;
  const version = identifier(client.observedVersion ?? 'unknown');
  const verified = await observeVerifiedCodex(source, client, cwd, signal, check, privacy, {
    model(row) {
      const item = modelFacts(row);
      if (rows.has(item.model) && !isDeepStrictEqual(rows.get(item.model), item)) incomplete();
      rows.set(item.model, item);
    },
    async read(config, supportedAccount) {
      before = sourceFacts(config, cwd);
      imageAccount = supportedAccount;
      const reader = source.readModelCatalog;
      if (reader) {
        const raw = reader({ workingDirectory: cwd, route: source.route, version });
        if (!raw) incomplete();
        catalog = readCodexModelCatalog(raw);
        catalogDigest = createHash('sha256').update(raw).digest('hex');
        check();
        signal.throwIfAborted();
      }
      reads = await readControlFacts(client, signal, () => {
        check();
        signal.throwIfAborted();
        client.assertControlCatalogCurrent();
        client.assertVerifiedAuthentication(source.route);
      });
    },
    confirm(config) {
      if (before?.digest !== sourceFacts(config, cwd).digest) throw new ControlError('stale', 'discover');
    },
  });
  if (!before || !reads) incomplete();
  const facts = reads;
  const selectableTier = serviceTierFilter(facts);
  const models: CodexControlModel[] = verified.effective.models.map((model) => {
    const row = rows.get(model.model);
    if (!row) incomplete();
    const { id, defaultServiceTier, multiAgentVersion } = row;
    const serviceTiers = row.serviceTiers.filter(selectableTier);
    const label = /[\\/@\p{C}]/u.test(model.label) || containsHostSensitiveMaterial(model.label) ? row.model : model.label;
    return {
      id, model: row.model, label, isDefault: model.isDefault,
      ...(multiAgentVersion && { multiAgentVersion }),
      defaultReasoningEffort: identifier(model.defaultReasoningEffort?.effort),
      supportedReasoningEfforts: model.reasoningEfforts.map(({ effort }) => identifier(effort)),
      serviceTiers, ...(defaultServiceTier && serviceTiers.includes(defaultServiceTier) && { defaultServiceTier }),
    };
  });
  const eligibility = eligibleControls(source.route, before.workspace, before.config, facts, verified.effective, models,
    { catalog, modalities: model => rows.get(model)?.modalities, imageAccount });
  const menu = snapshotControlData(eligibility.menu, 1024 * 1024);
  if (verified.privacy.protects({ version, menu })) incomplete();
  const signature = fingerprint({
    catalog: verified.signature, ...(catalogDigest && { catalogDigest }), menu, version, layers: before.digest, facts: facts.digest, rows: [...rows.values()],
  });
  verified.assertCurrent();
  return { ...verified, ...eligibility, version, menu, signature };
}
