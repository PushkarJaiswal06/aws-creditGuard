import { GetExecutionHistoryCommand, ListExecutionsCommand, SFNClient } from '@aws-sdk/client-sfn';
import type { StepFunctionsTransitionCounter } from './guard-operating-cost.js';

export interface StackResource {
  readonly LogicalResourceId: string;
  readonly PhysicalResourceId: string;
  readonly ResourceType: string;
}

export function createSfnTransitionCounter(region: string): StepFunctionsTransitionCounter {
  const sfn = new SFNClient({ region, maxAttempts: 3 });
  return {
    async countStateTransitions({ stateMachineArn, startUtc, endUtc }) {
      const startMs = Date.parse(startUtc);
      const endMs = Date.parse(endUtc);
      let transitions = 0;
      let nextToken: string | undefined;
      do {
        const page = await sfn.send(
          new ListExecutionsCommand({ stateMachineArn, maxResults: 100, nextToken }),
        );
        for (const ex of page.executions ?? []) {
          const started = ex.startDate?.getTime() ?? 0;
          if (started < startMs || started > endMs || !ex.executionArn) continue;
          let historyToken: string | undefined;
          do {
            const hist = await sfn.send(
              new GetExecutionHistoryCommand({
                executionArn: ex.executionArn,
                maxResults: 1000,
                nextToken: historyToken,
              }),
            );
            // Step Functions bills each state entered (plus start/end) as a transition.
            transitions += (hist.events ?? []).filter((e) => e.type?.endsWith('StateEntered')).length;
            historyToken = hist.nextToken;
          } while (historyToken);
        }
        nextToken = page.nextToken;
      } while (nextToken);
      return transitions;
    },
  };
}

export function resourcesFromStack(resources: readonly StackResource[]) {
  const fns = resources.filter((r) => r.ResourceType === 'AWS::Lambda::Function');
  const one = (type: string) => resources.find((r) => r.ResourceType === type)?.PhysicalResourceId ?? null;
  const topicArn = one('AWS::SNS::Topic');
  return {
    workerFunctions: fns.map((f) => ({ functionName: f.PhysicalResourceId, memoryMb: 512 })),
    stateMachineArn: one('AWS::StepFunctions::StateMachine'),
    tableName: one('AWS::DynamoDB::Table'),
    topicName: topicArn ? (topicArn.split(':').pop() ?? null) : null,
    bedrockModelId: 'amazon.nova-micro-v1:0',
    httpApiId: one('AWS::ApiGatewayV2::Api'),
    investigatorFunctionName:
      fns.find((f) => f.LogicalResourceId.startsWith('ScheduledInvestigator'))?.PhysicalResourceId ?? null,
  };
}

