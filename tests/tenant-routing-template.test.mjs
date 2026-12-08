import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {attachmentFromOutputs} from '../src/attachment.mjs';
const read = name => JSON.parse(readFileSync(new URL(`../devops/cloudformation/${name}.yaml`, import.meta.url), 'utf8'));
const root = read('apphub'), cell = read('tenant-routing');

test('routing is an optional nested feature and keeps existing listeners unchanged', () => {
  assert.equal(root.Parameters.EnableTenantRouting.Default, 'false');
  assert.equal(root.Resources.TenantRouting.Condition, 'TenantRoutingEnabled');
  assert.deepEqual(root.Resources.HttpsListener.Properties.DefaultActions[0].Type, 'fixed-response');
  assert.equal(root.Resources.TenantRouting.Properties.Parameters.PlatformStackId.Ref, 'AWS::StackId');
  assert.ok(root.Rules.TenantRoutingInputsRequired);
});
test('one routing rule and target group serve the entire cell', () => {
  const types = Object.values(cell.Resources).map(x => x.Type);
  assert.equal(types.filter(x => x === 'AWS::ElasticLoadBalancingV2::ListenerRule').length, 1);
  assert.equal(types.filter(x => x === 'AWS::ElasticLoadBalancingV2::TargetGroup').length, 1);
  assert.ok(cell.Parameters.RouterMinTasks.MinValue >= 2);
  assert.ok(cell.Resources.CpuScaling && cell.Resources.MemoryScaling);
  assert.equal(cell.Resources.Service.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp, 'DISABLED');
});
test('router can only read host registrations, never write routing or read application data', () => {
  const statements = cell.Resources.RouterRole.Properties.Policies.flatMap(x => x.PolicyDocument.Statement);
  assert.deepEqual(statements.flatMap(x => x.Action), ['dynamodb:GetItem']);
  assert.equal(statements[0].Resource['Fn::GetAtt'][0], 'Routes');
  assert.deepEqual(statements[0].Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys'], ['HOST#*']);
  assert.equal(cell.Resources.TaskDefinition.Properties.ContainerDefinitions[0].ReadonlyRootFilesystem, true);
});
test('registration provider has resource inspection and directory permissions, no infrastructure mutation rights', () => {
  const actions = cell.Resources.RegistrationRole.Properties.Policies.flatMap(x => x.PolicyDocument.Statement).flatMap(x => x.Action);
  assert.ok(actions.includes('ecs:DescribeTaskDefinition'));
  assert.ok(actions.includes('cloudformation:DescribeStackResource'));
  assert.ok(!actions.some(x => /^(ecs:(Create|Update|Delete)|servicediscovery:(Create|Update|Delete)|elasticloadbalancing:|cloudformation:(Create|Update|Delete))/.test(x)));
  assert.ok(actions.includes('dynamodb:ConditionCheckItem'));
  // AWS does not support task-definition ARNs for this read-only action.
  const describe = cell.Resources.RegistrationRole.Properties.Policies[0].PolicyDocument.Statement.find(x => x.Action.includes('ecs:DescribeTaskDefinition'));
  assert.equal(describe.Resource, '*');
  assert.equal(describe.Condition.StringEquals['aws:RequestedRegion'].Ref, 'AWS::Region');
});
test('deletion guard is created last and blocks removal of a populated cell first', () => {
  const guard = cell.Resources.CellLifecycleGuard;
  assert.equal(guard.Type, 'Custom::AppHubRoutingCell');
  for (const name of Object.keys(cell.Resources)) {
    if (['CellLifecycleGuard', 'RegistrationProvider'].includes(name)) continue;
    assert.ok(guard.DependsOn.includes(name), name);
  }
  assert.equal(guard.Properties.ServiceToken['Fn::GetAtt'][0], 'RegistrationProvider');
});
test('CDN routing requires explicit opt-in and its edge function overwrites forged viewer headers', () => {
  assert.equal(cell.Parameters.EnableCdnHostnameRouting.Default, 'false');
  const context = vm.createContext({});
  vm.runInContext(cell.Resources.ViewerHostnameFunction.Properties.FunctionCode, context);
  const output = context.handler({request: {headers: {host: {value: 'CMS.Example.com'}, 'x-apphub-hostname': {value: 'victim.example.com'}, 'x-apphub-origin-secret': {value: 'forged'}}}});
  assert.equal(output.headers['x-apphub-hostname'].value, 'cms.example.com');
  assert.equal(output.headers['x-apphub-origin-secret'], undefined);
});
test('platform attachments carry the optional routing capabilities only when present', () => {
  const base = {Cluster: 'cell', ClusterArn: 'arn', VpcId: 'vpc'};
  assert.deepEqual(attachmentFromOutputs(base).parameters, base);
  const outputs = {...base, TenantRoutingCapabilities: 'private-discovery-v1', TenantRoutingProviderArn: 'provider', TenantRouterSecurityGroup: 'sg-router'};
  assert.deepEqual(attachmentFromOutputs(outputs).parameters, outputs);
});
