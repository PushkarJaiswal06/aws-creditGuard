import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { createSdkScopeExecutor, type StsCallerIdentityClientFactory } from '@credit-guard/collectors';
import type { SnsPublishClient } from './policy-and-notifications.js';

/** Bind publishing to the configured, same-account regional standard topic. */
export function createAwsSdkSnsPublishClient(params: {
  readonly region: string;
  readonly expectedAwsAccountId: string;
  readonly topicArn: string;
  readonly sdkClient?: SNSClient;
  readonly stsClientFactory?: StsCallerIdentityClientFactory;
}): SnsPublishClient {
  const prefix = `arn:aws:sns:${params.region}:${params.expectedAwsAccountId}:`;
  if (!params.topicArn.startsWith(prefix) ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(params.topicArn.slice(prefix.length))) {
    throw new Error('SNS topic must be a scoped standard topic');
  }
  const client = params.sdkClient ?? new SNSClient({ region: params.region, maxAttempts: 1 });
  const scoped = createSdkScopeExecutor({
    sdkClient: client as unknown as { readonly config: Record<string, unknown> },
    clientName: 'SnsPublishClient',
    expectedRegion: params.region,
    expectedAwsAccountId: params.expectedAwsAccountId,
    maxAttempts: 1,
    stsClientFactory: params.stsClientFactory,
  });
  return {
    async publish(input) {
      if (input.topicArn !== params.topicArn) throw new Error('SNS topic scope mismatch');
      return scoped(async () => {
        const result = await client.send(new PublishCommand({
          TopicArn: params.topicArn,
          // Standard SNS topics do not accept FIFO deduplication identifiers.
          Subject: 'Credit Guard incident',
          Message: input.message,
        }));
        if (!result.MessageId) throw new Error('SNS did not return a message identifier');
        return { messageId: result.MessageId };
      });
    },
  };
}
