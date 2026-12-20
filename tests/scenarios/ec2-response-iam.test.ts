import { describe, expect, it } from 'vitest';
import { synthCreditGuardS02ResponseTemplate } from '../../infra/src/index.js';

type Statement = {
  Sid?: string;
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

function statements(template: Record<string, unknown>): Statement[] {
  const resources = (template['Resources'] ?? {}) as Record<string, { Type?: string; Properties?: Record<string, unknown> }>;
  return Object.values(resources)
    .filter((r) => r.Type === 'AWS::IAM::Policy')
    .flatMap((r) => ((r.Properties?.['PolicyDocument'] as { Statement?: Statement[] } | undefined)?.Statement ?? []));
}
const actions = (s: Statement | undefined) => (Array.isArray(s?.Action) ? s!.Action : s?.Action ? [s.Action] : []);

describe('EC2 response IAM (owner decision Dec 20: opted-in Stop/Start only)', () => {
  const scope = { accountAlias: 'ec2-pilot', expectedAwsAccountId: '111122223333', region: 'us-east-1' };

  it('keeps the blanket ec2:* deny on the executor when EC2 response is off', () => {
    const all = statements(synthCreditGuardS02ResponseTemplate(scope));
    const deny = all.find((s) => s.Sid === 'DenyDestructiveOrIamEscalation');
    expect(actions(deny)).toContain('ec2:*');
    expect(all.some((s) => actions(s).includes('ec2:StopInstances') && s.Effect !== 'Deny')).toBe(false);
  });

  it('allows Stop/Start only on opt-in tagged instances, denies protected ones, and still denies destructive EC2', () => {
    const template = synthCreditGuardS02ResponseTemplate({ ...scope, enableEc2Response: true });
    const all = statements(template);
    const allow = all.find((s) => s.Sid === 'StopStartOnlyOptedInInstances');
    expect(allow?.Effect ?? 'Allow').toBe('Allow');
    expect(actions(allow).sort()).toEqual(['ec2:StartInstances', 'ec2:StopInstances']);
    expect(JSON.stringify(allow?.Resource)).toContain(':instance/*');
    expect(allow?.Condition?.['StringEquals']?.['aws:ResourceTag/credit-guard:opt-in']).toBe('true');

    const protectedDeny = all.find((s) => s.Sid === 'DenyStopStartOnProtectedInstances');
    expect(protectedDeny?.Effect).toBe('Deny');
    expect(protectedDeny?.Condition?.['StringEqualsIgnoreCase']?.['aws:ResourceTag/credit-guard:protected']).toBe('true');

    const deny = all.find((s) => s.Sid === 'DenyDestructiveOrIamEscalation');
    for (const a of ['ec2:TerminateInstances', 'ec2:RunInstances', 'ec2:Modify*', 'ec2:Delete*', 'iam:*']) {
      expect(actions(deny)).toContain(a);
    }
    expect(actions(deny)).not.toContain('ec2:*');

    // Investigator stays read-only for EC2 and can never stop or start.
    const investigatorDeny = all.find((s) => s.Sid === 'DenyAllMutatingActionsOnInvestigator');
    expect(actions(investigatorDeny)).toEqual(expect.arrayContaining(['ec2:StopInstances', 'ec2:StartInstances']));
    const discovery = all.find((s) => s.Sid === 'InvestigatorEc2ReadOnlyDiscovery');
    expect(actions(discovery).every((a) => a.startsWith('ec2:Describe'))).toBe(true);

    // The approval endpoint can only dispatch the two writing workers, never call EC2 itself.
    const dispatch = all.find((s) => s.Sid === 'ApprovalDispatchEc2ExecutorOnly');
    expect(actions(dispatch)).toEqual(['lambda:InvokeFunction']);
    expect(Array.isArray(dispatch?.Resource) && (dispatch!.Resource as unknown[]).length).toBe(2);

    const serialized = JSON.stringify(template);
    expect(serialized).toContain('credit-guard-ec2-state-ec2-pilot');
    expect(serialized).toContain('"CREDIT_GUARD_EC2_ARMED":"false"');
  });
  it('pins the EC2 state rule invoke permission to a literal rule ARN (no GetAtt; live rollback Dec 20)', () => {
    const template = synthCreditGuardS02ResponseTemplate({ ...scope, enableEc2Response: true });
    const resources = (template['Resources'] ?? {}) as Record<string, { Type?: string; Properties?: Record<string, unknown> }>;
    const perms = Object.values(resources).filter(
      (r) => r.Type === 'AWS::Lambda::Permission' && r.Properties?.['Principal'] === 'events.amazonaws.com',
    );
    const ec2Perm = perms.find((r) => JSON.stringify(r.Properties?.['SourceArn']).includes('credit-guard-ec2-state-ec2-pilot'));
    expect(ec2Perm?.Properties?.['SourceArn']).toBe('arn:aws:events:us-east-1:111122223333:rule/credit-guard-ec2-state-ec2-pilot');
  });
});
