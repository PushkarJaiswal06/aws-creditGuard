import { describe, expect, it } from 'vitest';
import { parseClaimList } from '@credit-guard/response';

// Live finding (Dec 20): API Gateway HTTP API JWT authorizer passed cognito:groups as
// "[a b]", so a valid approver was refused with "Session lacks any role".
describe('JWT array claims from API Gateway HTTP API', () => {
  it('parses the bracketed space-separated form', () => {
    expect(parseClaimList('[credit-guard:approver credit-guard:undo-operator]')).toEqual([
      'credit-guard:approver',
      'credit-guard:undo-operator',
    ]);
  });
  it('keeps arrays, comma lists and single values working', () => {
    expect(parseClaimList(['a', 'b'])).toEqual(['a', 'b']);
    expect(parseClaimList('a,b')).toEqual(['a', 'b']);
    expect(parseClaimList('credit-guard:approver')).toEqual(['credit-guard:approver']);
    expect(parseClaimList(undefined)).toEqual([]);
    expect(parseClaimList('[]')).toEqual([]);
  });
});

import { ContractValidationError } from '@credit-guard/contracts';
import { toApprovalRefusalResponse } from '@credit-guard/response';

describe('Approval endpoint refusals', () => {
  it('answers a contract refusal with 403 and a safe reason, not a 500', () => {
    const res = toApprovalRefusalResponse(
      new ContractValidationError('INVALID_CONTRACT', 'UnauthorizedRoles', 'Session lacks any role permitted in trusted actor registry', []),
    );
    expect(res?.statusCode).toBe(403);
    expect(JSON.parse(res!.body)).toMatchObject({ accepted: false, outcome: 'denied-UnauthorizedRoles' });
    expect(toApprovalRefusalResponse(new Error('boom'))).toBeNull();
  });
});
