import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {attachmentFromOutputs} from '../src/attachment.mjs';
const template=JSON.parse(readFileSync(new URL('../devops/cloudformation/apphub.yaml',import.meta.url),'utf8'));
function selected(overrides={},resolve=false) {
 const params=Object.fromEntries(Object.entries(template.Parameters).map(([k,v])=>[k,v.Default]));Object.assign(params,overrides);
 const condition=name=>evaluate(template.Conditions[name]);
 function evaluate(value) {
  if(Array.isArray(value))return value.map(evaluate);
  if(!value||typeof value!=='object')return value;
  if(value.Ref&&value.Ref in params)return params[value.Ref];
  if(value.Condition)return condition(value.Condition);
  if(value['Fn::Equals']){const [a,b]=evaluate(value['Fn::Equals']);return a===b;}
  if(value['Fn::Not'])return !evaluate(value['Fn::Not'][0]);
  if(value['Fn::And'])return value['Fn::And'].every(evaluate);
  if(value['Fn::Or'])return value['Fn::Or'].some(evaluate);
  if(value['Fn::If']){const [name,yes,no]=value['Fn::If'];return evaluate(condition(name)?yes:no);}
  return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,evaluate(v)]));
 }
 const resources=Object.fromEntries(Object.entries(template.Resources).filter(([,r])=>!r.Condition||condition(r.Condition)));
 for(const [name,r]of Object.entries(resources)) {
  function verify(v){if(!v||typeof v!=='object')return;
   if(v.Ref&&v.Ref in template.Resources)assert.ok(v.Ref in resources,`${name} references disabled ${v.Ref}`);
   if(v['Fn::GetAtt'])assert.ok(v['Fn::GetAtt'][0]in resources,`${name} references disabled ${v['Fn::GetAtt'][0]}`);
   for(const x of Object.values(v))if(typeof x==='object')verify(x);
  }verify(evaluate(r.Properties));
 }
 return resolve?Object.fromEntries(Object.entries(resources).map(([name,r])=>[name,{...r,Properties:evaluate(r.Properties)}])):resources;
}
test('compute-only AppHub provisions no optional data, HTTPS or backup services',()=>{
 const r=selected({LoadBalancerMode:'None',EnableBackups:'false',EnableApplicationBackups:'false'});
 assert.deepEqual(Object.keys(r).sort(),['Cluster','TaskEvents','TaskEventsPolicy','TaskEventsRule'].sort());
});
test('CMSCritic can use SQL, cache and both backup types without document or file services',()=>{
 const r=selected({DatabaseMode:'Create',RedisMode:'Create'});
 for(const name of ['Database','DatabaseWriter','Redis','TenantDatabaseProvider','TenantServicesProvider','BackupPlan','ApplicationBackupBucket'])assert.ok(r[name],name);
 assert.ok(!Object.values(r).some(x=>['AWS::DocDB::DBCluster','AWS::DocDB::DBInstance','AWS::EFS::FileSystem','AWS::DynamoDB::Table'].includes(x.Type)));
});
test('each optional service can be selected independently without disabled-resource references',()=>{
 for(const [key,value]of [['DatabaseMode','Create'],['DocumentDbMode','Create'],['RedisMode','Create'],['FileSystemMode','Create']])selected({[key]:value,EnableApplicationBackups:'false'});
});
test('application recovery remains enabled by default and disabling it removes the entire store',()=>{
 assert.equal(template.Parameters.EnableApplicationBackups.Default,'true');
 const r=selected({EnableApplicationBackups:'false'});
 assert.ok(!Object.keys(r).some(k=>k.startsWith('ApplicationBackup')));
 assert.equal(template.Outputs.ApplicationBackupBucketName.Condition,'EnableApplicationBackupStore');
});
test('launch groups expose every input once and attachments carry allocator and recovery capabilities',()=>{
 const groups=template.Metadata['AWS::CloudFormation::Interface'].ParameterGroups.flatMap(g=>g.Parameters);
 assert.deepEqual([...groups].sort(),Object.keys(template.Parameters).sort());
 assert.equal(groups.length,new Set(groups).size);
 const outputs={Cluster:'cluster',ClusterArn:'arn',VpcId:'vpc',TenantServicesProviderArn:'provider',TenantServicesCapabilities:'cache-only-v1',ApplicationBackupBucketName:'backup'};
 assert.deepEqual(attachmentFromOutputs(outputs).parameters,outputs);
});
test('private networking creates isolated routes and supports single or per-AZ NAT without touching existing routes',()=>{
 for(const mode of ['Single','PerAZ']){
  const r=selected({PrivateNetworkMode:'Create',NatGatewayMode:mode});
  assert.equal(Object.values(r).filter(x=>x.Type==='AWS::EC2::Subnet').length,2);
  assert.equal(Object.values(r).filter(x=>x.Type==='AWS::EC2::NatGateway').length,mode==='Single'?1:2);
  assert.equal(Object.values(r).filter(x=>x.Type==='AWS::EC2::RouteTable').length,2);
  for(const name of ['PrivateSubnet1','PrivateSubnet2'])assert.equal(r[name].Properties.MapPublicIpOnLaunch,false);
  for(const name of ['PrivateDefaultRoute1','PrivateDefaultRoute2'])assert.ok(r[name].Properties.RouteTableId.Ref.startsWith('PrivateRouteTable'));
 }
});

test('website TLS reuses one issued certificate on the AppHub-owned listener and leaves defaults unchanged',()=>{
 assert.equal('WebsiteCertificate' in selected(),false);
 const resources=selected({LoadBalancerMode:'Create',CertificateArn:'primary',WebsiteCertificateArn:'website'});
 assert.equal(resources.WebsiteCertificate.Type,'AWS::ElasticLoadBalancingV2::ListenerCertificate');
 assert.deepEqual(resources.WebsiteCertificate.Properties.ListenerArn,{Ref:'HttpsListener'});
 assert.deepEqual(resources.WebsiteCertificate.Properties.Certificates,[{CertificateArn:{Ref:'WebsiteCertificateArn'}}]);
 assert.equal(Object.values(resources).some(r=>r.Type==='AWS::CertificateManager::Certificate'),false);
 assert.equal('WebsiteCertificate' in selected({LoadBalancerMode:'Existing',WebsiteCertificateArn:'website'}),false);
});

test('shared MySQL creates one small RDS instance and no Aurora writer',()=>{
 const r=selected({DatabaseMode:'Create',DatabaseEngine:'MySQL'});
 assert.equal(r.MySQLDatabase.Type,'AWS::RDS::DBInstance');
 assert.equal(r.MySQLDatabase.Properties.PubliclyAccessible,false);
 assert.equal(r.MySQLDatabase.Properties.DeletionProtection,true);
 assert.equal(r.MySQLDatabase.DeletionPolicy,'Snapshot');
 assert.ok(r.TenantDatabaseProvider&&r.TenantDatabaseNetwork&&r.TenantDatabaseIngress);
 assert.ok(!r.Database&&!r.DatabaseWriter);
});
test('existing MySQL uses only the tenant allocator and never creates a server',()=>{
 const r=selected({DatabaseMode:'Existing',DatabaseEngine:'MySQL',ExistingMySQLInstanceArn:'instance',ExistingDatabaseSecretArn:'secret',ExistingDatabaseEndpoint:'private',ExistingDatabaseSecurityGroup:'sg-existing'});
 assert.ok(!r.MySQLDatabase&&!r.Database&&!r.DatabaseWriter);
 assert.ok(r.TenantDatabaseIngress&&r.TenantDatabaseProvider);
});

test('private SQL allocator includes the complete VPC interface permission set',()=>{
 const policy=template.Resources.TenantDatabaseRole.Properties.Policies[0].PolicyDocument.Statement.at(-1)['Fn::If'][1];
 for(const action of ['ec2:CreateNetworkInterface','ec2:DescribeNetworkInterfaces','ec2:DescribeSubnets','ec2:DeleteNetworkInterface','ec2:AssignPrivateIpAddresses','ec2:UnassignPrivateIpAddresses'])assert.ok(policy.Action.includes(action));
});

// A migration must keep the source until an explicit, verified cutover completes.
test('Aurora-to-MySQL migration keeps both databases through either active engine',()=>{
 for(const DatabaseEngine of ['Aurora','MySQL']){
  const r=selected({DatabaseMode:'Create',DatabaseEngine,DatabaseMigrationMode:'AuroraToMySQL'});
  assert.ok(r.Database&&r.DatabaseWriter&&r.MySQLDatabase);
 }
 const finished=selected({DatabaseMode:'Create',DatabaseEngine:'MySQL',DatabaseMigrationMode:'None'});
 assert.ok(finished.MySQLDatabase&&!finished.Database&&!finished.DatabaseWriter);
});

test('staged databases keep allocator credentials and endpoint pinned to the selected engine',()=>{
 for(const DatabaseEngine of ['Aurora','MySQL']){
  const r=selected({DatabaseMode:'Create',DatabaseEngine,DatabaseMigrationMode:'AuroraToMySQL'},true);
  const active=DatabaseEngine==='MySQL'?'MySQLDatabase':'Database';
  const env=r.TenantDatabaseProvider.Properties.Environment.Variables;
  assert.equal(env.DATABASE_ENGINE,DatabaseEngine);
  assert.deepEqual(env.DATABASE_HOST,{'Fn::GetAtt':[active,'Endpoint.Address']});
  assert.deepEqual(env.ADMIN_SECRET_ARN,{'Fn::GetAtt':[active,'MasterUserSecret.SecretArn']});
 }
});
