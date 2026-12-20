// Offline generator. No credentials, AWS SDK or policy attachment.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function scope(account, alias) {
  if (!/^\d{12}$/.test(account) || !/^[a-z][a-z0-9-]{2,11}$/.test(alias) || alias === 's02-pilot')
    throw Error('Supply --account with 12 digits and a 3-12 character non-pilot alias (default guard).');
  const name = 'CreditGuard-' + alias;
  return { name, path: '/credit-guard/' + alias + '/',
    boundary: 'arn:aws:iam::' + account + ':policy/' + name + '-Boundary',
    worker: 'CreditGuardS02-' + alias + '_' };
}

export function restrictTemplate(t, account, alias) {
  const { path, boundary, worker } = scope(account,alias);
  let roles = 0;
  for (const r of Object.values(t.Resources)) {
    const p = r.Properties;
    if (r.Type === 'AWS::IAM::Role') {
      if (p.PermissionsBoundary || p.Path || p.RoleName) throw Error('Unexpected existing role scope');
      p.Path = path;
      p.PermissionsBoundary = boundary;
      roles++;
    }
    if (r.Type === 'AWS::Cognito::UserPool') p.UserPoolTags = { ...p.UserPoolTags, CreditGuardInstall: alias };
    if (r.Type === 'AWS::Lambda::Function' && !p.FunctionName) {
      const id = /^index\.([a-zA-Z]+)Handler$/.exec(p.Handler)?.[1];
      if (!id || (worker + id).length > 64) throw Error('Unexpected worker or alias too long');
      p.FunctionName = worker + id;
    }
  }
  if (!roles) throw Error('Expected bounded installation roles');
  return t;
}

export function policies(account,alias,demo) {
  const { name, path, boundary, worker } = scope(account,alias);
  const region = 'us-east-1';
  const arn = (s,r) => 'arn:aws:' + s + ':' + region + ':' + account + ':' + r;
  const role = 'arn:aws:iam::' + account + ':role' + path + '*';
  const bucket = 'arn:aws:s3:::credit-guard-' + alias + '-' + account;
  const rehearsal = 'credit-guard-s02-pilot-rehearsal';
  const fn = n => arn('lambda','function:' + n);
  const consoleFn = 'credit-guard-console-' + alias;
  const functions = [fn(worker+'*'),fn(consoleFn),...(demo?[fn(rehearsal)]:[])];
  const table = arn('dynamodb','table/credit-guard-response-'+alias);
  const pool = arn('cognito-idp','userpool/*');
  const topic = arn('sns','credit-guard-alerts-'+alias);
  const queue = arn('sqs',rehearsal);
  const machine = 'credit-guard-s02-response-'+alias;
  const logs = ['/aws/lambda/CreditGuardS02-'+alias+'-*','/aws/lambda/'+worker+'*','/aws/lambda/'+consoleFn+'*','/aws/vendedlogs/states/credit-guard-s02-'+alias+'*',...(demo?['/aws/lambda/'+rehearsal+'*']:[])].map(x=>arn('logs','log-group:'+x));
  const stack = n=>arn('cloudformation','stack/'+n+'/*');
  const via = {'aws:CalledViaLast':'cloudformation.amazonaws.com'};
  const regional = {'aws:RequestedRegion':region};
  const tagged = {'aws:ResourceTag/CreditGuardInstall':alias};
  const allow = (service, actions, Resource, eq, extra={}) => ({
    Effect:'Allow',Action:actions.split(' ').map(s=>service+':'+s),Resource,
    ...(eq||Object.keys(extra).length?{Condition:{...(eq?{StringEquals:eq}:{}),...extra}}:{})
  });
  const read = [
    allow('lambda','ListFunctions ListEventSourceMappings','*',regional),
    allow('lambda','GetFunctionConfiguration GetFunctionConcurrency ListTags',fn('*')),
    allow('ec2','DescribeInstances','*',regional),
    allow('cloudwatch','GetMetricStatistics','*',regional),
    allow('sqs','GetQueueUrl GetQueueAttributes',arn('sqs','*')),
    allow('pricing','GetProducts','*',regional),
    allow('freetier','GetAccountPlanState','*')
  ];
  // Maximum for stack roles. Their own narrower identity policies and denies still apply.
  const runtime = [
    allow('logs','CreateLogGroup CreateLogStream PutLogEvents',logs),
    allow('logs','CreateLogDelivery GetLogDelivery UpdateLogDelivery DeleteLogDelivery ListLogDeliveries PutResourcePolicy DescribeResourcePolicies DescribeLogGroups','*',regional),
    allow('dynamodb','GetItem PutItem DeleteItem ConditionCheckItem Query',[table,table+'/index/*']),
    allow('lambda','GetFunctionConfiguration GetFunctionConcurrency ListTags',fn('*')),
    allow('lambda','InvokeFunction',fn(worker+'*')),
    allow('ec2','DescribeInstances DescribeVolumes DescribeInstanceAttribute','*',regional),
    allow('cloudwatch','GetMetricData GetMetricStatistics ListMetrics','*',regional),
    allow('pricing','GetProducts','*',regional),
    allow('freetier','GetAccountPlanState','*'),
    allow('cognito-idp','AdminGetUser',pool,tagged),
    allow('sns','Publish',topic),
    allow('sqs','GetQueueAttributes',arn('sqs','*')),
    ...(demo?[allow('sqs','ReceiveMessage DeleteMessage',queue)]:[]),
    allow('states','StartExecution ListExecutions',arn('states','stateMachine:'+machine)),
    allow('states','GetExecutionHistory DescribeExecution',arn('states','execution:'+machine+':*')),
    allow('states','SendTaskSuccess SendTaskFailure','*',regional),
    allow('bedrock','InvokeModel InvokeModelWithResponseStream','arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-micro-v1:0'),
    // Remediation ceiling: only resources the owner opted in by tag. The stack's executor
    // policy, Cedar, dry-run, time-boxed arming and per-proposal MFA still apply on top.
    allow('lambda','PutFunctionConcurrency DeleteFunctionConcurrency',fn('*'),{'aws:ResourceTag/credit-guard:opt-in':'true'}),
    allow('ec2','StopInstances StartInstances',arn('ec2','instance/*'),{'aws:ResourceTag/credit-guard:opt-in':'true'}),
    {Effect:'Deny',Action:['ec2:StopInstances','ec2:StartInstances','lambda:PutFunctionConcurrency','lambda:DeleteFunctionConcurrency'],Resource:'*',Condition:{StringEquals:{'aws:ResourceTag/credit-guard:protected':'true'}}},
    {Effect:'Deny',Action:['lambda:PutFunctionConcurrency','lambda:DeleteFunctionConcurrency'],Resource:[fn(worker+'*'),fn(consoleFn)]}
  ];
  const deploy = [
    ...read,
    allow('dynamodb','CreateTable DeleteTable DescribeTable UpdateTable UpdateContinuousBackups DescribeContinuousBackups UpdateTimeToLive DescribeTimeToLive TagResource UntagResource ListTagsOfResource',table,via),
    allow('cloudformation','DescribeStacks',stack('CreditGuardS02ResponseStack-s02-pilot')),
    allow('cloudformation','CreateStack UpdateStack DeleteStack DescribeStacks DescribeStackResources ListStackResources',
      [stack('CreditGuardS02ResponseStack-'+alias),stack('CreditGuardConsole-'+alias),...(demo?[stack('CreditGuardS02PilotWorkload')]:[])]),
    allow('iam','CreateRole PutRolePolicy',role,{...via,'iam:PermissionsBoundary':boundary}),
    allow('iam','GetRole DeleteRole GetRolePolicy DeleteRolePolicy ListRolePolicies ListAttachedRolePolicies TagRole UntagRole',role,via),
    allow('iam','AttachRolePolicy DetachRolePolicy',role,{...via,'iam:PermissionsBoundary':boundary,'iam:PolicyARN':'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'}),
    allow('iam','PassRole',role,{'iam:PassedToService':['lambda.amazonaws.com','states.amazonaws.com','states.us-east-1.amazonaws.com']}),
    allow('s3','ListBucket CreateBucket DeleteBucket PutBucketPublicAccessBlock PutBucketTagging GetBucketLocation',bucket),
    allow('s3','GetObject PutObject DeleteObject',['workers-*.zip','console-*.zip','templates/CreditGuardS02ResponseStack-'+alias+'-*.json'].map(k=>bucket+'/'+k)),
    allow('dynamodb','GetItem PutItem',table,undefined,{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['CONTROL#*','INTENT#*','FLEET#*','PRICE#*','FUNDING#*','ACTOR#*','POLICY#*','SETTINGS#*']},Null:{'dynamodb:LeadingKeys':'false'}}),
    allow('events','EnableRule DisableRule DescribeRule',arn('events','rule/credit-guard-scheduled-investigator-'+alias)),
    allow('sns','Subscribe ListSubscriptionsByTopic',topic),
    allow('cognito-idp','AdminGetUser AdminCreateUser AdminAddUserToGroup',pool,tagged),
    // demo live|safe: arm or disarm only the two writing workers (direct, not via CloudFormation).
    allow('lambda','UpdateFunctionConfiguration',[fn(worker+'executeCap'),fn(worker+'executeUndo')]),
    ...(demo?[allow('sqs','SendMessage SendMessageBatch',queue)]:[]),
    ...(demo?[allow('lambda','TagResource',fn(rehearsal),{'aws:RequestTag/credit-guard:opt-in':'true'},{'ForAllValues:StringEquals':{'aws:TagKeys':['credit-guard:opt-in']}})]:[])
  ];
  const services = [
    allow('lambda','CreateFunction GetFunction DeleteFunction UpdateFunctionConfiguration UpdateFunctionCode AddPermission RemovePermission GetPolicy TagResource UntagResource',functions,via),
    allow('lambda','CreateFunctionUrlConfig GetFunctionUrlConfig UpdateFunctionUrlConfig DeleteFunctionUrlConfig',fn(consoleFn),via),
    ...(demo?[
      allow('lambda','CreateEventSourceMapping','*',{...via,...regional,'lambda:FunctionArn':fn(rehearsal)}),
      allow('lambda','GetEventSourceMapping DeleteEventSourceMapping UpdateEventSourceMapping',arn('lambda','event-source-mapping:*'),{...via,'lambda:FunctionArn':fn(rehearsal)}),
      allow('lambda','ListTags TagResource UntagResource',arn('lambda','event-source-mapping:*'),via),
      allow('sqs','CreateQueue DeleteQueue SetQueueAttributes TagQueue UntagQueue ListQueueTags',queue,via)
    ]:[]),
    allow('events','PutRule DeleteRule PutTargets RemoveTargets DescribeRule ListTargetsByRule TagResource UntagResource ListTagsForResource',
      ['scheduled-investigator','outbox-retry','ec2-state'].map(k=>arn('events','rule/credit-guard-'+k+'-'+alias)),via),
    allow('states','CreateStateMachine DeleteStateMachine UpdateStateMachine DescribeStateMachine TagResource UntagResource ListTagsForResource',arn('states','stateMachine:'+machine),via),
    allow('logs','CreateLogGroup DeleteLogGroup PutRetentionPolicy DeleteRetentionPolicy TagResource UntagResource ListTagsForResource',logs,via),
    allow('logs','DescribeLogGroups','*',{...regional,...via}),
    allow('sns','CreateTopic DeleteTopic GetTopicAttributes SetTopicAttributes TagResource UntagResource ListTagsForResource',topic,via),
    allow('cognito-idp','CreateUserPool DescribeUserPoolDomain','*',{...regional,...via}),
    allow('cognito-idp','DescribeUserPool UpdateUserPool DeleteUserPool GetUserPoolMfaConfig SetUserPoolMfaConfig TagResource UntagResource ListTagsForResource CreateUserPoolClient DescribeUserPoolClient UpdateUserPoolClient DeleteUserPoolClient CreateUserPoolDomain DeleteUserPoolDomain CreateGroup GetGroup DeleteGroup',pool,via),
    allow('apigateway','GET POST PUT PATCH DELETE',['/apis','/apis/*','/tags/*'].map(r=>'arn:aws:apigateway:us-east-1::'+r),via),
  ];
  return Object.fromEntries(Object.entries({Boundary:runtime,Deploy:deploy,Services:services}).map(([k,Statement])=>{
    const doc={Version:'2012-10-17',Statement};
    if(JSON.stringify(doc).length>6144)throw Error(k+' exceeds the IAM managed policy quota');
    return [name+'-'+k,doc];
  }));
}
export function generate(account,alias,demo,dir){
  const docs=policies(account,alias,demo);
  mkdirSync(dir,{recursive:true,mode:0o700});
  for(const [name,doc] of Object.entries(docs)){
    writeFileSync(join(dir,name+'.json'),JSON.stringify(doc,null,2)+'\n',{flag:'wx',mode:0o600});
    console.log(name);
  }
  console.log('Saved in '+dir+'. Create all three as IAM customer managed policies with the exact filenames minus .json.');
  console.log('Attach only Deploy, Services and AWS SignInLocalDevelopmentAccess to a dedicated deployment user. Never attach Boundary to the user.');
  console.log('Use setup --scoped-iam'+(demo?' --with-demo-workload':'')+' --alias '+alias+'. Writes stay disarmed; once armed, only credit-guard:opt-in=true resources can be paused or stopped, never protected ones. Remove deployment grants after verification.');
}

// iam --apply / --remove. Runs with a root or admin profile, once, on the owner's machine.
// The access key goes only into the local AWS profile; it is never printed or saved elsewhere.
export async function provision({ aws, configure, account, alias, demo, remove, log = console.log }) {
  const { name } = scope(account, alias);
  const user = 'credit-guard-deployer-' + alias;
  const profile = 'credit-guard-' + alias;
  const arnOf = n => 'arn:aws:iam::' + account + ':policy/' + n;
  const docs = policies(account, alias, demo);
  const attached = [name + '-Deploy', name + '-Services'];
  if (remove) {
    if (aws(['iam','get-user','--user-name',user], /NoSuchEntity/)) {
      for (const k of aws(['iam','list-access-keys','--user-name',user]).AccessKeyMetadata ?? [])
        aws(['iam','delete-access-key','--user-name',user,'--access-key-id',k.AccessKeyId]);
      for (const n of attached) aws(['iam','detach-user-policy','--user-name',user,'--policy-arn',arnOf(n)], /NoSuchEntity/);
      aws(['iam','delete-user','--user-name',user]);
      log('Deleted user ' + user + ' and its access keys.');
    }
    for (const n of Object.keys(docs)) {
      const versions = aws(['iam','list-policy-versions','--policy-arn',arnOf(n)], /NoSuchEntity/);
      if (!versions) continue;
      for (const v of (versions.Versions ?? []).filter(v => !v.IsDefaultVersion))
        aws(['iam','delete-policy-version','--policy-arn',arnOf(n),'--version-id',v.VersionId]);
      aws(['iam','delete-policy','--policy-arn',arnOf(n)]);
      log('Deleted policy ' + n + '.');
    }
    log('Local AWS profile ' + profile + ' now holds a deleted key; remove it from ~/.aws/credentials when convenient.');
    return { user, profile };
  }
  if (aws(['iam','get-user','--user-name',user], /NoSuchEntity/)) throw Error('User ' + user + ' already exists. Run iam --remove first, or use a different --alias.');
  for (const n of Object.keys(docs))
    if (aws(['iam','get-policy','--policy-arn',arnOf(n)], /NoSuchEntity/)) throw Error('Policy ' + n + ' already exists. Run iam --remove first, or use a different --alias.');
  const tags = ['Key=CreditGuardInstall,Value=' + alias];
  for (const [n, doc] of Object.entries(docs)) {
    aws(['iam','create-policy','--policy-name',n,'--policy-document',JSON.stringify(doc),'--description','Credit Guard ' + alias + ' (generated)','--tags',...tags]);
    log('Created policy ' + n + '.');
  }
  aws(['iam','create-user','--user-name',user,'--tags',...tags]);
  for (const n of attached) aws(['iam','attach-user-policy','--user-name',user,'--policy-arn',arnOf(n)]);
  log('Created user ' + user + ' with ' + attached.join(' and ') + ' (the Boundary is never attached to the user).');
  const key = aws(['iam','create-access-key','--user-name',user]).AccessKey;
  if (!key?.AccessKeyId || !key?.SecretAccessKey) throw Error('Access key creation returned no key.');
  await configure(profile, key);
  log('Saved the access key only to local AWS profile ' + profile + '.');
  return { user, profile };
}
