# AppHub tenant routing

This opt-in mode removes the per-application ALB rule and target group. One
replicated router service, one rule and one target group serve a bounded cell.
Each application retains its own ECS service, task role, security group, data,
credentials and CloudFormation lifecycle. Container consolidation is independent.

`EnableTenantRouting=false` is the default. Existing host rules, application
stacks and ALB certificates are not rewritten by enabling the routing tier.
No running application is migrated by these source changes.

## Platform configuration

Publish the versioned platform artifacts using the existing release workflow.
It packages the registration provider and both routing templates. The release
uses the existing Kubernetes seller-publication pattern inside the original
publish step: `solodev/fargate-apphub-router` in the authenticated seller account,
or an explicit `FARGATE_ROUTER_REPOSITORY` override in that same account. The
workflow builds and publishes `router-VERSION`, resolves its immutable digest,
and embeds it as the platform template's `TenantRouterImage` default. The existing
`cloud.yaml` buildspec binds the same `${Git.Version}` to the nested artifacts.
Direct ALB and shared routing remain options on the same catalog item. The
publisher creates a missing publication repository only on an actual
`RepositoryNotFoundException`, using immutable tags and scan-on-push. A configured
`DIRECT_PULL_ACCOUNT_ID` receives only image-pull access; unrelated policy
statements are preserved. The publisher uses its existing ECR permissions and
does not request CloudFormation privileges. Customer clusters and applications
still use reviewed CloudFormation lifecycle actions through Cloud. There is no
separate publisher bootstrap workflow. Release artifacts remain independent of
customer clusters and disposable tests.

For a manual reviewed release, run `bin/publish-router.sh VERSION`, export
`FARGATE_ROUTER_IMAGE` from `artifacts/router-image.txt`, then run
`bin/publish-release.sh VERSION`. An isolated test may provision its own private
registry and artifact bucket through `routing-test-assets.yaml`. That stack owns
test artifacts only, never customer data; empty its artifact bucket before an
approved CloudFormation teardown. The sample image in `runtime/routing-test`
is a staging probe and is never a catalog application or production workload.

Prepare a new AppHub stack, or an opt-in update, through the normal reviewed
change-set workflow. Set `APPHUB_TEMPLATE_URL` to the versioned HTTPS S3 installer
URL before using `open-fargate.sh plan` or `validate`; the platform exceeds the
inline template size limit. Plans include nested change sets for review. Supply:

- `EnableTenantRouting=true`;
- a unique `TenantRoutingCellName` within the selected VPC;
- `TenantRouterImage` ending in `@sha256:...`;
- the published `TenantRoutingArtifactVersion` (the release publisher fills its default);
- valid private service subnets and outbound access to ECR, Logs and DynamoDB;
- an unused `TenantRoutingListenerPriority` after existing specific rules;
- reviewed service-count and router task limits.

The catch-all rule defaults to priority 49999. Inspect existing priorities
before execution; existing application routes must precede it. Unknown hosts
return 404. Do not change a populated cell's DNS name or move its applications
by editing parameters. Create the destination cell and review each migration.

The routing service starts with at least two tasks and uses CPU and memory
target tracking. Its directory reads are cached for ten seconds, with short
negative caching and bounded memory, lookup concurrency and connection pools.
Request bodies stream with a 32 MiB ceiling. Concurrency limits are per router
process, not an account-wide WAF replacement. WebSocket upgrades are currently
rejected; ordinary HTTP, streaming responses and SSE are forwarded.

## Application attachment

`devops/cloudformation/routed-application.yaml` is a valid minimal attachment
example, not a replacement template for a stateful installed application.
Integrate its discovery and registration resources into each application's
existing template while preserving secrets, storage and task-role policies.

1. Require `TenantRoutingCapabilities=private-discovery-v1` and consume the
   namespace ID, registration provider ARN and router security group outputs.
2. Create one private Cloud Map service, tagged with the application and
   platform StackIds. Its name is `r-` followed by the application stack UUID
   with hyphens removed.
3. Attach that registry to the ECS service with `ServiceRegistries`. Keep tasks
   private and allow the application HTTP port only from the router group.
4. Add `Custom::AppHubTenantRoute` after the service, supplying the service ARN,
   discovery ARN, container name/port and verified hostnames. The provider checks
   the actual owning CloudFormation resource, ECS task definition and namespace.
5. Route DNS/CDN traffic to the cell's ALB. Do not add an application target
   group, listener rule or public task address in this mode.

The registration owns at most 20 hostnames. Host claims, updates, removals and
capacity reservations use one DynamoDB transaction. A hostname already owned
by another application cannot be taken over. Retried creates do not consume
capacity twice. Deletion removes only the application's route records; it does
not delete application services, databases or files. Applications must be
removed or migrated before the populated cell can be deleted or disabled.

Cloud must choose a cell and allocate verified domains before launch. A full
cell rejects new registrations atomically; the provider never silently creates
another cluster or places a customer elsewhere. `TenantRoutingMaxServices`
defaults to 250 and is a placement ceiling, not a load-tested capacity claim.
Budget Fargate vCPU, subnet IPs, task replicas, Cloud Map namespace instances and
database capacity independently before increasing it. AppHub still supports
applications using the original ALB attachment contract.

## TLS, custom domains and CDN routing

Direct requests use their registered Host header. Their hostnames must be
covered by a certificate already on the ALB; routing does not remove TLS
certificate limits. Shared administrative subdomains can use the cell's
existing wildcard certificate.

For customer vanity domains at scale, terminate customer TLS at the CDN and
use one certificate-covered origin hostname per cell. Keep
`EnableCdnHostnameRouting=false` until the CDN configuration contains both:

- the exported `TenantViewerHostnameFunctionArn` as a **viewer-request**
  function, overwriting all caller-provided `x-apphub-*` routing headers;
- an origin custom header `X-AppHub-Origin-Secret`, resolved privately from
  `TenantRouterOriginSecretArn`, with the function's `X-AppHub-Hostname`
  forwarded to the origin.

The origin secret must never be returned by a browser-facing API. The gateway
rejects hostname overrides without explicit mode enablement and the matching
secret, strips all incoming routing/forwarding identity, then sets the upstream
Host from the registered hostname. Registration never accepts an upstream URL
or arbitrary destination IP. Custom-domain ownership verification remains in
Cloud's existing domain flow. The CDN domain/certificate rollout is a separate
reviewed configuration; this feature does not provision thousands of domains
or automatically switch existing CDN origins.

## Review and rollout

AWS requires `ecs:DescribeTaskDefinition` to use `Resource: "*"`; it does not
support task-definition ARN scoping for that read-only action. The provider limits
it to the deployment region, then validates the owning stack and ECS service
before requesting its definition. Other inspection and registry permissions remain
resource scoped. See the [ECS service authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ecs.html).

For the first deployment, use a separate staging cell. Review the image digest,
listener priority, nested stack resources, task counts, roles and private network
paths. Keep the existing platform serving production until validation completes.
For each existing app, preserve storage and credentials and stage private
discovery before changing traffic. Test login, cross-tenant access, uploads,
streaming, backups, health failure, task replacement, autoscaling and rollback.
Remove old application routing resources only in a subsequent reviewed change
set after cutover. Keep rollback artifacts and a recoverable route configuration.

Local tests cover proxy isolation, header forgery, registration ownership,
hostname conflicts, capacity transaction shape, retries and lifecycle guards.
The router image builds locally and templates are checked with cfn-lint. A real
AWS staging install/update/delete and sustained-load test are still required
before claiming production scale or migrating customers.
