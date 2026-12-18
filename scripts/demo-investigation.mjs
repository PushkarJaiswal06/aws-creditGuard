import { runLocalReplay } from '@credit-guard/estimator';
import { investigateIncident } from '../services/investigator/dist/index.js';

const scenario = runLocalReplay().run2PostRehearsal;
const result = await investigateIncident({
  incident: scenario.incident, evidence: scenario.evidence,
  proposal: scenario.proposal, referenceUtc: '2026-12-18T22:16:00Z',
});
console.log(JSON.stringify({ synthetic: true, ...result }, null, 2));
