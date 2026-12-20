import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// Live regression (Dec 20): on AWS the Step Functions workers never advance the
// execution snapshot past WaitForApprovalCallback, so a verified pause showed
// "Request Undo" disabled. The durable dashboard provider must derive the
// lifecycle from the consumed approval and its read-back verified operation.
describe('Live dashboard derives Undo readiness from durable operation records', () => {
  const src = readFileSync('services/dashboard/src/durable-state-provider.ts', 'utf8');
  it('reads the consumed approval and its operation when the snapshot is stale', () => {
    expect(src).toMatch(/getApproval\(proposalId\)/);
    expect(src).toMatch(/approval\.consumedOperationKey/);
    expect(src).toMatch(/execOp\.status === 'VERIFIED_APPLIED'\) proposalStatus = 'verified-applied'/);
    expect(src).toMatch(/getUndoApproval\(`undo-\$\{proposalId\}`\)/);
  });
  it('binds the derived status to the same execution', () => {
    expect(src).toMatch(/execOp\.executionId === resolvedExecutionArn/);
    expect(src).toMatch(/undoApproval\.executionId === resolvedExecutionArn/);
  });
});
