// ------------------------------------------------------------------------------------------------
//                publication.ts - Opt-in publication policy for normalized Grok output
// ------------------------------------------------------------------------------------------------

import { createProviderPublicationBoundary } from '@agen-ai/provider-kit/node';
import { containsGrokBuildSensitiveText, hasGrokBuildDisplayPolicy } from './displayText.js';
import { verifyGrokBuildCredentialPublication } from './credentials.js';

const boundary = createProviderPublicationBoundary({
  contains: containsGrokBuildSensitiveText,
  displayText: (value) => value,
  displayTextAlreadyMapped: true,
  refuse: (field) => new Error(`Grok output field ${field} was refused by the display policy.`),
});

export const publishGrokBuildOutput: typeof boundary.publishOutput = (output) =>
  verifyGrokBuildCredentialPublication(hasGrokBuildDisplayPolicy() ? boundary.publishOutput(output) : output);
export const publishGrokBuildConfigurationCatalog: typeof boundary.publishConfigurationCatalog = (catalog) =>
  verifyGrokBuildCredentialPublication(hasGrokBuildDisplayPolicy() ? boundary.publishConfigurationCatalog(catalog) : catalog);
export const publishGrokBuildCollaborationNode: typeof boundary.publishCollaborationNode = (node) =>
  verifyGrokBuildCredentialPublication(hasGrokBuildDisplayPolicy() ? boundary.publishCollaborationNode(node) : node);
