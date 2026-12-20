import {
  ContractValidationError,
  LambdaConcurrencySnapshotSchema,
  type LambdaConcurrencySnapshot,
} from '@credit-guard/contracts';
import type { LambdaConcurrencyControlClient } from './lambda-concurrency-client.js';

export type FakeLambdaWriteFault =
  | 'timeout-applied'
  | 'timeout-not-applied'
  | 'timeout-drifted-value'
  | 'readback-failure';

export interface FakeLambdaCallRecord {
  readonly method: 'getConcurrencyState' | 'putFunctionConcurrency' | 'deleteFunctionConcurrency';
  readonly functionName: string;
  readonly value?: number | null;
  readonly timestampUtc: string;
}

/**
 * Isolated offline test simulation of an AWS Lambda target.
 * Kept strictly separate from production AWS SDK runtime adapters;
 * throws ordinary `TimeoutError` / read-back `Error` objects identical to AWS SDK failures.
 */
export class SimulatedAwsLambdaTarget implements LambdaConcurrencyControlClient {
  private readonly functionName: string;
  private reservedConcurrentExecutions: number | null;
  private versionCounter: number;
  private configVersion: string;
  private nextWriteFault: FakeLambdaWriteFault | null = null;
  private failNextReadBack = false;
  // Actionable targets are opted in at setup (setup-guard tags them), so the simulated function
  // carries credit-guard:opt-in=true unless a test changes its live tags.
  private liveTags: Record<string, string> = { 'credit-guard:opt-in': 'true' };
  private failTagRead = false;
  public readonly callHistory: FakeLambdaCallRecord[] = [];

  public constructor(params: {
    readonly functionName: string;
    readonly initialReservedConcurrentExecutions: number | null;
    readonly initialConfigVersion?: string;
    readonly initialVersionCounter?: number;
  }) {
    this.functionName = params.functionName;
    this.reservedConcurrentExecutions = params.initialReservedConcurrentExecutions;
    this.versionCounter = params.initialVersionCounter ?? 12;
    this.configVersion = params.initialConfigVersion ?? `cfg-rev-${this.versionCounter}`;
  }

  public injectNextWriteFault(fault: FakeLambdaWriteFault | null): void {
    this.nextWriteFault = fault;
  }

  public injectFailNextReadBack(fail: boolean): void {
    this.failNextReadBack = fail;
  }

  /** Simulates an owner retagging the function after setup (e.g. credit-guard:protected=true). */
  public setLiveTags(tags: Readonly<Record<string, string>>): void {
    this.liveTags = { ...tags };
  }

  public injectTagReadFailure(fail: boolean): void {
    this.failTagRead = fail;
  }

  public async getProtectionTags(input: { readonly functionName: string }): Promise<Readonly<Record<string, string>>> {
    this.assertFunctionName(input.functionName);
    if (this.failTagRead) {
      const err = new Error('Simulated ListTags AccessDenied');
      err.name = 'AccessDeniedException';
      throw err;
    }
    return { ...this.liveTags };
  }

  public simulateOperatorConcurrencyChange(
    reservedConcurrentExecutions: number | null,
    explicitConfigVersion?: string,
  ): void {
    this.reservedConcurrentExecutions = reservedConcurrentExecutions;
    this.versionCounter += 1;
    this.configVersion = explicitConfigVersion ?? `cfg-rev-owner-${this.versionCounter}`;
  }

  public currentStateSnapshot(observedAtUtc: string): LambdaConcurrencySnapshot {
    return LambdaConcurrencySnapshotSchema.parse({
      reservedConcurrentExecutions: this.reservedConcurrentExecutions,
      configVersion: this.configVersion,
      observedAtUtc,
    });
  }

  public writeCount(): number {
    return this.callHistory.filter(
      (c) => c.method === 'putFunctionConcurrency' || c.method === 'deleteFunctionConcurrency',
    ).length;
  }

  private assertFunctionName(functionName: string): void {
    if (functionName !== this.functionName) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Unexpected target function '${functionName}'; expected '${this.functionName}'`,
        [{ path: 'functionName', message: 'Target mismatch' }],
      );
    }
  }

  public async getConcurrencyState(input: {
    readonly functionName: string;
    readonly observedAtUtc: string;
  }): Promise<LambdaConcurrencySnapshot> {
    this.assertFunctionName(input.functionName);
    this.callHistory.push({
      method: 'getConcurrencyState',
      functionName: input.functionName,
      timestampUtc: input.observedAtUtc,
    });
    if (this.failNextReadBack) {
      this.failNextReadBack = false;
      const err = new Error('Simulated AWS Lambda read-back TimeoutError');
      err.name = 'TimeoutError';
      throw err;
    }
    return this.currentStateSnapshot(input.observedAtUtc);
  }

  public async putFunctionConcurrency(input: {
    readonly functionName: string;
    readonly reservedConcurrentExecutions: number;
    readonly updatedAtUtc: string;
  }): Promise<LambdaConcurrencySnapshot> {
    this.assertFunctionName(input.functionName);
    this.callHistory.push({
      method: 'putFunctionConcurrency',
      functionName: input.functionName,
      value: input.reservedConcurrentExecutions,
      timestampUtc: input.updatedAtUtc,
    });
    const fault = this.nextWriteFault;
    this.nextWriteFault = null;
    if (fault === 'timeout-not-applied') {
      const err = new Error('PutFunctionConcurrency timed out before reaching AWS control plane');
      err.name = 'TimeoutError';
      throw err;
    }
    if (fault === 'timeout-drifted-value') {
      this.reservedConcurrentExecutions = input.reservedConcurrentExecutions + 5;
      this.versionCounter += 1;
      this.configVersion = `cfg-rev-drift-${this.versionCounter}`;
      const err = new Error('PutFunctionConcurrency timed out with concurrent drift');
      err.name = 'TimeoutError';
      throw err;
    }
    this.reservedConcurrentExecutions = input.reservedConcurrentExecutions;
    this.versionCounter += 1;
    this.configVersion = `cfg-rev-${this.versionCounter}`;
    if (fault === 'timeout-applied') {
      const err = new Error('PutFunctionConcurrency timed out after AWS applied setting');
      err.name = 'TimeoutError';
      throw err;
    }
    if (fault === 'readback-failure') {
      const err = new Error('Post-write GetFunctionConcurrency read-back TimeoutError');
      err.name = 'TimeoutError';
      throw err;
    }
    return this.currentStateSnapshot(input.updatedAtUtc);
  }

  public async deleteFunctionConcurrency(input: {
    readonly functionName: string;
    readonly updatedAtUtc: string;
  }): Promise<LambdaConcurrencySnapshot> {
    this.assertFunctionName(input.functionName);
    this.callHistory.push({
      method: 'deleteFunctionConcurrency',
      functionName: input.functionName,
      value: null,
      timestampUtc: input.updatedAtUtc,
    });
    const fault = this.nextWriteFault;
    this.nextWriteFault = null;
    if (fault === 'timeout-not-applied') {
      const err = new Error('DeleteFunctionConcurrency timed out before AWS state changed');
      err.name = 'TimeoutError';
      throw err;
    }
    if (fault === 'timeout-drifted-value') {
      this.reservedConcurrentExecutions = 7;
      this.versionCounter += 1;
      this.configVersion = `cfg-rev-drift-${this.versionCounter}`;
      const err = new Error('DeleteFunctionConcurrency timed out with drifted concurrent state');
      err.name = 'TimeoutError';
      throw err;
    }
    this.reservedConcurrentExecutions = null;
    this.versionCounter += 1;
    this.configVersion = `cfg-rev-${this.versionCounter}`;
    if (fault === 'timeout-applied') {
      const err = new Error('DeleteFunctionConcurrency timed out after AWS removed override');
      err.name = 'TimeoutError';
      throw err;
    }
    if (fault === 'readback-failure') {
      const err = new Error('Post-undo read-back TimeoutError');
      err.name = 'TimeoutError';
      throw err;
    }
    return this.currentStateSnapshot(input.updatedAtUtc);
  }
}

export { SimulatedAwsLambdaTarget as FakeAwsLambdaTargetClient };
