import '../credentialRuleConsumers.test.js';
import '../credentialRuleReadings.test.js';
import '../credentialRuleUrls.test.js';
import { lengths, registerAuthorizationVocabulary, registerPublicVocabulary, spaces } from '../support/credentialRuleVocabulary.js';

registerPublicVocabulary(spaces.map((code) => [code, lengths]));
registerAuthorizationVocabulary();
