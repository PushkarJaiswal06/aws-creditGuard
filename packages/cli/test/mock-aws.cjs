// Test-only preload, deliberately outside the npm package. No external processes
// other than node, no sockets, and no real home or shared credential files.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const home = process.env.CG_TEST_HOME;
if (!home || !fs.existsSync(path.join(home, 'offline-test'))) throw Error('Missing isolated test workspace');
require('node:os').homedir = () => home;
require('node:net').Socket.prototype.connect = () => { throw Error('Network access forbidden during CLI tests'); };
const original = cp.execFileSync;
const account = '111122223333';
const arn = 'arn:aws:lambda:us-east-1:' + account + ':function:orders';
const output = {
  OperatorIssuer: 'https://example.org/us-east-1_pool', OperatorClientId: 'abc',
  OperatorLoginDomainUrl: 'https://example.org', OperatorUserPoolId: 'us-east-1_pool',
  ResponseTableName: 'cg-response', ApprovalApiUrl: 'https://example.org',
  OperatorNotificationTopicArn: 'test-topic', ConsoleUrl: 'https://mock.lambda-url.us-east-1.on.aws/',
};
function fail(stderr) { throw Object.assign(Error(stderr), { stderr }); }
function fixture(args) {
  const val = flag => args[args.indexOf(flag) + 1];
  const command = args.slice(0,2).join(' ');
  fs.appendFileSync(path.join(home, 'calls'), command + '\n');
  const name = val('--stack-name');
  const stack = path.join(home, path.basename(name));
  switch (command) {
    case 'sts get-caller-identity': return { Account: account, Arn: 'arn:aws:iam::' + account + (process.env.CG_ROOT ? ':root' : ':user/test') };
    case 'lambda list-functions': return { Functions: [{ FunctionName: 'orders', FunctionArn: arn }, {FunctionName:'arm',Architectures:['arm64'],FunctionArn:arn}] };
    case 'lambda list-tags': return { Tags: {} };
    case 'lambda get-function-configuration': {
      const fn = val('--function-name');
      return { FunctionName:fn, FunctionArn:arn.replace('orders',fn), MemorySize:128, RevisionId:'rev-1', State:'Active', LastUpdateStatus:'Successful' };
    }
    case 'lambda tag-resource':
      if (val('--resource') !== arn.replace('orders','credit-guard-s02-pilot-rehearsal')) throw Error('Unexpected workload tag');
      return {};
    case 'lambda get-function-concurrency':
    case 'lambda list-event-source-mappings':
    case 'cloudwatch get-metric-statistics':
    case 'ec2 describe-instances': return {};
    case 'freetier get-account-plan-state': return process.env.CG_PAID ? { accountPlanType:'PAID' } :
      {accountPlanType:'FREE', accountPlanRemainingCredits:{unit:'USD',amount:90}, accountPlanExpirationDate:new Date(Date.now()+864000000).toISOString()};
    case 'cloudformation describe-stacks':
      if (process.env.CG_PILOT && name.endsWith('-s02-pilot')) return {Stacks:[{StackId:'pilot'}]};
      if (!fs.existsSync(stack)) fail('ValidationError: stack does not exist');
      return {Stacks:[{ StackId:name, StackStatus:'CREATE_COMPLETE', Outputs:Object.entries(output).map(([OutputKey,OutputValue])=>({OutputKey,OutputValue})) }]};
    case 'cloudformation create-stack': fs.writeFileSync(stack,'test'); return {};
    case 'cloudformation delete-stack': fs.unlinkSync(stack); return {};
    case 'cloudformation update-stack':
    case 'cloudformation wait': return {};
    case 'cloudformation describe-stack-resources': return {StackResources:[{ResourceType:'AWS::ApiGatewayV2::Api',PhysicalResourceId:'api'}]};
    case 'cloudformation list-stack-resources': return {StackResourceSummaries:[{ResourceType:'AWS::Lambda::Function',PhysicalResourceId:'mock-investigator'}]};
    case 's3api head-bucket': if (!fs.existsSync(path.join(home,'bucket'))) fail('404'); return {};
    case 's3api create-bucket': fs.writeFileSync(path.join(home,'bucket'),'test'); return {};
    case 's3api put-object': if (!fs.existsSync(val('--body'))) fail('Missing artifact'); return {};
    case 's3api list-objects-v2': return process.env.CG_OTHER ? {Contents:[{Key:'unrelated.txt'}]} : {};
    case 's3api delete-bucket': fs.unlinkSync(path.join(home,'bucket')); return {};
    case 's3api put-public-access-block':
    case 's3api put-bucket-tagging':
    case 'apigatewayv2 get-stages':
    case 'apigatewayv2 create-stage':
    case 'cognito-idp admin-add-user-to-group': return {};
    case 'sns list-subscriptions-by-topic': return {Subscriptions:[{Protocol:'email',Endpoint:'test@example.org'}]};
    case 'cognito-idp admin-get-user': return { UserAttributes:[{Name:'sub',Value:'test-user'}] };
    case 'events describe-rule': return {State:fs.existsSync(path.join(home,'schedule'))?'ENABLED':'DISABLED'};
    case 'events enable-rule': fs.writeFileSync(path.join(home,'schedule'),'test'); return {};
    case 'events disable-rule': if (fs.existsSync(path.join(home,'schedule'))) fs.unlinkSync(path.join(home,'schedule')); return {};
    case 'pricing get-products': {
      const usage = args.find(a=>a.includes('Field=usagetype')).split('=').pop();
      return {PriceList:[JSON.stringify({product:{sku:usage,attributes:{regionCode:'us-east-1',usagetype:usage}},
        terms:{OnDemand:{term:{priceDimensions:{rate:{beginRange:'0',pricePerUnit:{USD:'0.0000002'}}}}}}})]};
    }
    default: fail('Unexpected mock command ' + command);
  }
}
cp.execFileSync = (file, args, options) => {
  if (file === 'aws') return JSON.stringify(fixture(args));
  if (file !== process.execPath) throw Error('Unexpected executable ' + file);
  if (args[0].endsWith('bootstrap-cli.js') && !args.includes('--dry-run')) return '';
  return original(file, args, options);
};
syncBuiltinESMExports();
