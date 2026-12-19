import { describe, expect, it } from 'vitest';
import { createAwsSdkSnsPublishClient } from '../../services/response/src/sns-client.js';
type SdkClient = NonNullable<Parameters<typeof createAwsSdkSnsPublishClient>[0]['sdkClient']>;

const account = '111122223333';
const topicArn = `arn:aws:sns:us-east-1:${account}:credit-guard-test`;

describe('Scoped standard SNS runtime publisher', () => {
  it('publishes once to the configured topic and omits FIFO-only fields', async () => {
    const sent: unknown[] = [];
    const client = {
      config: {
        region: async () => 'us-east-1',
        credentials: async () => ({ accessKeyId: 'fake-sns-key', secretAccessKey: 'fixture-secret' }),
      },
      async send(command: { input: unknown }) {
        sent.push(command.input);
        return { MessageId: 'fixture-id' };
      },
    } as unknown as SdkClient;
    const adapter = createAwsSdkSnsPublishClient({
      region: 'us-east-1',
      expectedAwsAccountId: account,
      topicArn,
      sdkClient: client,
      stsClientFactory: () => ({ getCallerIdentity: async () => ({ Account: account }) }),
    });
    const input = { topicArn, subject: 'Fixture', message: 'Evidence', messageDeduplicationId: 'fixture' };
    await expect(adapter.publish(input)).resolves.toEqual({ messageId: 'fixture-id' });
    expect(sent).toEqual([{ TopicArn: topicArn, Subject: 'Credit Guard incident', Message: 'Evidence' }]);
    await expect(adapter.publish({ ...input, topicArn: topicArn + '-other' })).rejects.toThrow('scope mismatch');
    expect(sent).toHaveLength(1);
  });

  it('rejects a cross-account or FIFO topic before any request', () => {
    for (const invalid of [topicArn.replace(account, '444455556666'), topicArn + '.fifo']) {
      expect(() => createAwsSdkSnsPublishClient({
        region: 'us-east-1', expectedAwsAccountId: account, topicArn: invalid,
      })).toThrow('scoped standard topic');
    }
  });
});
