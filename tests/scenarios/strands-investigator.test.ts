import { Model, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from '@strands-agents/sdk';
import { describe, expect, it } from 'vitest';
import { runLocalReplay, PRICE_CATALOG_V1, buildRehearsalWorkloadIntent, buildSpikeObservations, evaluateLambdaSpikeScenario, LIVESTREAM_LAMBDA_ID } from '@credit-guard/estimator';
import { createInvestigationSession, investigateIncident } from '../../services/investigator/src/index.js';

class ScriptedInvestigationModel extends Model<BaseModelConfig> {
  private config: BaseModelConfig = { maxTokens: 500 };
  private turn = 0;
  constructor(private readonly evidenceIds: readonly string[], private readonly unavailable = false) { super(); }
  updateConfig(config: BaseModelConfig): void { this.config = { ...this.config, ...config }; }
  getConfig(): BaseModelConfig { return this.config; }
  async *stream(_messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    if (this.unavailable) throw new Error('Fixture model unavailable');
    const turn = this.turn++;
    const selected = [
      { name: 'get_allowed_response', input: {} },
      { name: 'read_incident_evidence', input: { evidenceIds: this.evidenceIds } },
      { name: 'strands_structured_output', input: { decision: 'review-existing-proposal', evidenceIds: this.evidenceIds } },
    ][turn];
    if (!selected) throw new Error('Unexpected model turn');
    if (!options?.toolSpecs?.some(spec => spec.name === selected.name)) throw new Error('Missing tool');
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: selected.name, toolUseId: `tool-${turn}` } };
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(selected.input) } };
    yield { type: 'modelContentBlockStopEvent' };
    yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
    yield { type: 'modelMetadataEvent' };
  }
}

describe('FR-11 Strands read-only investigation', () => {
  const fixture = runLocalReplay().run2PostRehearsal;
  const referenceUtc = '2026-12-18T22:16:00Z';
  const input = { incident: fixture.incident, evidence: fixture.evidence, proposal: fixture.proposal, referenceUtc };

  it('uses the deterministic fallback when no model has been authorized', async () => {
    const result = await investigateIncident(input);
    expect(result.source).toBe('deterministic');
    expect(result.decision).toBe('review-existing-proposal');
    expect(result.proposalId).toBe(fixture.proposal.proposalId);
    expect(result.explanation).toBe(fixture.incident.explanation);
  });

  it('runs the real Strands loop with a scripted model and falls back on provider failure', async () => {
    type InvestigatorModel = NonNullable<Parameters<typeof investigateIncident>[1]>['model'];
    const model = new ScriptedInvestigationModel(fixture.proposal.citedEvidenceIds);
    const result = await investigateIncident(input, { model: model as unknown as InvestigatorModel });
    expect(result.fallbackReason).toBeNull();
    expect(result).toMatchObject({
      source: 'strands', decision: 'review-existing-proposal', proposalId: fixture.proposal.proposalId,
    });
    const unavailable = new ScriptedInvestigationModel(fixture.proposal.citedEvidenceIds, true);
    expect(await investigateIncident(input, { model: unavailable as unknown as InvestigatorModel })).toMatchObject({
      source: 'deterministic', fallbackReason: 'model-unavailable',
    });
  });

  it('only accepts a recommendation for the trusted candidate after reading its evidence', async () => {
    const session = createInvestigationSession(input);
    const ids = fixture.proposal.citedEvidenceIds;
    const selection = { decision: 'review-existing-proposal', evidenceIds: ids };
    expect(session.accept(selection).source).toBe('deterministic');
    await session.tools[0]!.invoke({ evidenceIds: ids });
    const allowed = await session.tools[1]!.invoke({});
    expect(allowed).toMatchObject({ proposal: { proposalId: fixture.proposal.proposalId, dryRun: true } });
    expect(session.accept(selection)).toMatchObject({ source: 'strands', proposalId: fixture.proposal.proposalId });
    expect(session.accept({ ...selection, evidenceIds: ['invented-evidence'] }).fallbackReason).toBe('unverified-evidence-selection');
    expect(session.accept({ ...selection, rawCommand: 'DeleteFunction' }).fallbackReason).toBe('invalid-model-output');
    await expect(session.tools[0]!.invoke({ evidenceIds: ['foreign-id'] })).rejects.toThrow(/not present/);
  });

  it('refuses foreign evidence and a stale executable recommendation', async () => {
    expect(() => createInvestigationSession({ ...input, evidence: [
      ...input.evidence, { ...input.evidence[0]!, accountAlias: 'foreign-account' },
    ] })).toThrow(/scope mismatch/);
    const expired = createInvestigationSession({ ...input, referenceUtc: fixture.proposal.expiresAtUtc });
    await expired.tools[0]!.invoke({ evidenceIds: fixture.proposal.citedEvidenceIds });
    expect(expired.accept({ decision: 'review-existing-proposal', evidenceIds: fixture.proposal.citedEvidenceIds }))
      .toMatchObject({ source: 'deterministic', proposalId: null, fallbackReason: 'unauthorized-model-recommendation' });
  });

  it('preserves the protected live workload even when the model asks to cap it', async () => {
    const protectedTime = '2026-12-18T18:46:00Z';
    const result = evaluateLambdaSpikeScenario({
      observations: buildSpikeObservations({ prefix: 'investigator-protected', resourceId: LIVESTREAM_LAMBDA_ID,
        baseHourUtc: '2026-12-18T18:30:00Z' }),
      catalog: PRICE_CATALOG_V1, intent: buildRehearsalWorkloadIntent({ referenceUtc: protectedTime, protectionStatus: 'protected', resourceId: LIVESTREAM_LAMBDA_ID }),
      referenceUtc: protectedTime, horizonHours: 12,
    });
    const session = createInvestigationSession({ incident: result.incident, proposal: result.proposal, evidence: result.evidence, referenceUtc: protectedTime });
    await session.tools[0]!.invoke({ evidenceIds: result.incident.evidenceIds });
    expect(session.accept({ decision: 'review-existing-proposal', evidenceIds: result.incident.evidenceIds }))
      .toMatchObject({ source: 'deterministic', proposalId: null, fallbackReason: 'unauthorized-model-recommendation' });
  });
});

