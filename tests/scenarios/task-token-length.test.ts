import { describe, expect, it } from 'vitest';
import { StepFunctionsTaskTokenSchema } from '@credit-guard/contracts';

// Regression: the live S02 workflow failed at WaitForApprovalCallback because a
// real Step Functions task token exceeded the 256-character identifier limit.
describe('Step Functions task token contract', () => {
  it('accepts real-length opaque task tokens', () => {
    expect(StepFunctionsTaskTokenSchema.parse('A'.repeat(1200))).toHaveLength(1200);
    expect(StepFunctionsTaskTokenSchema.parse('A'.repeat(2048))).toHaveLength(2048);
  });

  it('rejects empty and over-limit tokens', () => {
    expect(() => StepFunctionsTaskTokenSchema.parse('')).toThrow();
    expect(() => StepFunctionsTaskTokenSchema.parse('A'.repeat(2049))).toThrow();
  });
});
