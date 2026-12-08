import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import Mock, patch

sys.modules.setdefault("boto3", types.SimpleNamespace())
spec = importlib.util.spec_from_file_location("tenant_routing", Path(__file__).resolve().parents[1] / "functions/tenant-routing/index.py")
provider = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provider)


class TenantRoutingTest(unittest.TestCase):
    def setUp(self):
        self.stack = "arn:aws:cloudformation:us-east-1:123456789012:stack/cms-test/11111111-1111-4111-8111-111111111111"
        self.platform = "arn:aws:cloudformation:us-east-1:123456789012:stack/cell/22222222-2222-4222-8222-222222222222"
        self.tenant, self.name, _ = provider.identity(self.stack)
        self.service = "arn:aws:ecs:us-east-1:123456789012:service/cell/cms"
        self.discovery_arn = "arn:aws:servicediscovery:us-east-1:123456789012:service/srv-test"
        self.env = {"PLATFORM_STACK_ID": self.platform, "CLUSTER_ARN": "cluster", "NAMESPACE_ID": "ns-cell", "ROUTE_TABLE": "routes", "MAX_TENANTS": "100"}
        self.event = {"StackId": self.stack, "RequestId": "request", "LogicalResourceId": "RoutingRegistration", "RequestType": "Create", "ResourceProperties": {"RoutingCapability": "private-discovery-v1", "Hostnames": ["CMS.Example.com"], "ServiceArn": self.service, "DiscoveryServiceArn": self.discovery_arn, "ContainerName": "web", "ContainerPort": "8080"}}
        self.db, self.ecs, self.discovery, self.formation = [Mock() for _ in range(4)]
        self.db.get_item.return_value = {}
        self.ecs.describe_services.return_value = {"services": [{"clusterArn": "cluster", "taskDefinition": "definition", "serviceRegistries": [{"registryArn": self.discovery_arn}]}]}
        self.ecs.describe_task_definition.return_value = {"taskDefinition": {"containerDefinitions": [{"name": "web", "portMappings": [{"containerPort": 8080}]}]}}
        self.formation.describe_stack_resource.return_value = {"StackResourceDetail": {"ResourceType": "AWS::ECS::Service", "PhysicalResourceId": self.service}}
        self.discovery.get_service.return_value = {"Service": {"Arn": self.discovery_arn, "Name": self.name, "NamespaceId": "ns-cell"}}
        self.discovery.list_tags_for_resource.return_value = {"Tags": [{"Key": "ApplicationStackId", "Value": self.stack}, {"Key": "PlatformStackId", "Value": self.platform}]}

    def run_provider(self):
        return provider.provision(self.event, self.db, self.ecs, self.discovery, self.formation, self.env)

    def existing(self, request="old-request"):
        self.db.get_item.return_value = {"Item": {k: provider.item(v) for k, v in {"pk": "TENANT#" + self.tenant, "owner": self.stack, "resource": "RoutingRegistration", "hosts": ["old.example.com"], "request": request}.items()}}

    def test_create_claims_host_and_capacity_in_one_atomic_transaction(self):
        physical, result = self.run_provider()
        self.assertTrue(physical.startswith(self.platform))
        self.assertEqual(result["ServiceName"], self.name)
        writes = self.db.transact_write_items.call_args.kwargs["TransactItems"]
        self.assertEqual(len(writes), 3)
        host = writes[0]["Put"]
        self.assertEqual(host["Item"]["pk"]["S"], "HOST#cms.example.com")
        self.assertEqual(host["Item"]["service"]["S"], self.name)
        self.assertIn("#owner = :owner", host["ConditionExpression"])
        self.assertEqual(writes[-1]["Update"]["ExpressionAttributeValues"][":maximum"], {"N": "100"})

    def test_foreign_stack_service_never_writes_a_route(self):
        self.formation.describe_stack_resource.return_value["StackResourceDetail"]["PhysicalResourceId"] = "foreign-service"
        with self.assertRaises(ValueError): self.run_provider()
        self.db.transact_write_items.assert_not_called()

    def test_only_a_declared_application_container_port_can_be_routed(self):
        self.event["ResourceProperties"]["ContainerPort"] = "3306"
        with self.assertRaises(ValueError): self.run_provider()
        self.db.transact_write_items.assert_not_called()

    def test_cross_cell_namespace_and_missing_ownership_tags_are_rejected(self):
        self.discovery.get_service.return_value["Service"]["NamespaceId"] = "another-cell"
        with self.assertRaises(ValueError): self.run_provider()
        self.discovery.get_service.return_value["Service"]["NamespaceId"] = "ns-cell"
        self.discovery.list_tags_for_resource.return_value = {"Tags": []}
        with self.assertRaises(ValueError): self.run_provider()
        self.db.transact_write_items.assert_not_called()

    def test_hostname_update_is_atomic_and_does_not_consume_another_capacity_slot(self):
        self.existing(); self.event["RequestType"] = "Update"; self.run_provider()
        writes = self.db.transact_write_items.call_args.kwargs["TransactItems"]
        self.assertEqual(len(writes), 3)
        self.assertEqual(writes[1]["Delete"]["Key"]["pk"]["S"], "HOST#old.example.com")
        self.assertFalse(any("Update" in x for x in writes))
        self.assertEqual(writes[-1]["Put"]["ExpressionAttributeValues"][":previous"], {"S": "old-request"})

    def test_conflicting_host_leaves_the_previous_registration_for_retry(self):
        self.existing(); self.event["RequestType"] = "Update"
        self.db.transact_write_items.side_effect = RuntimeError("TransactionCanceledException")
        with self.assertRaises(RuntimeError): self.run_provider()
        self.db.delete_item.assert_not_called()
        self.db.put_item.assert_not_called()

    def test_delete_releases_only_owned_hosts_and_decrements_cell_once(self):
        self.existing(); self.event["RequestType"] = "Delete"; self.run_provider()
        self.ecs.describe_services.assert_not_called()
        writes = self.db.transact_write_items.call_args.kwargs["TransactItems"]
        self.assertEqual(writes[0]["Delete"]["ConditionExpression"], "#owner = :owner")
        self.assertEqual(writes[-1]["Update"]["ExpressionAttributeValues"][":delta"], {"N": "-1"})
        self.db.reset_mock(); self.db.get_item.return_value = {}; self.run_provider()
        self.db.transact_write_items.assert_not_called()

    def test_duplicate_delivery_does_not_charge_capacity_twice(self):
        self.existing("request"); self.run_provider(); self.db.transact_write_items.assert_not_called()

    def test_a_second_registration_in_the_same_application_stack_is_rejected(self):
        self.existing(); self.event["LogicalResourceId"] = "AnotherRoute"
        with self.assertRaises(ValueError): self.run_provider()
        self.db.transact_write_items.assert_not_called()

    def test_unknown_hosts_wildcards_and_urls_cannot_be_registered(self):
        for name in ["*.example.com", "127.0.0.1", "https://example.com", "example.com:8080", "a..example.com", "a.example.com\n"]:
            with self.assertRaises(ValueError, msg=name): provider.hostnames([name])

    def test_moving_cells_requires_an_explicit_migration(self):
        self.event["PhysicalResourceId"] = "another-cell/route"
        with self.assertRaises(ValueError): self.run_provider()
        self.db.transact_write_items.assert_not_called()

    def test_failed_create_rollback_with_legacy_physical_id_is_a_noop(self):
        self.event.update(RequestType="Delete", PhysicalResourceId="old-log-stream-fallback")
        physical, _ = self.run_provider()
        self.assertEqual(physical, "old-log-stream-fallback")
        self.db.transact_write_items.assert_not_called()

    def test_handler_failed_create_keeps_the_canonical_physical_id(self):
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        event = dict(self.event, ResponseURL="https://example.invalid/response")
        with patch.dict(provider.os.environ, self.env), patch.object(provider.boto3, "client", create=True), patch.object(provider, "provision", side_effect=ValueError("Invalid application port")), patch.object(provider.urllib.request, "urlopen", return_value=response) as send:
            provider.handler(event, types.SimpleNamespace(log_stream_name="fallback"))
        payload = provider.json.loads(send.call_args.args[0].data)
        self.assertEqual(payload["Status"], "FAILED")
        self.assertEqual(payload["PhysicalResourceId"], self.platform + "/tenant-route/" + self.tenant)

    def test_a_populated_cell_cannot_be_deleted_or_shrunk_below_current_use(self):
        self.event["ResourceType"] = "Custom::AppHubRoutingCell"
        self.db.get_item.return_value = {"Item": {"count": {"N": "10"}}}
        self.event["RequestType"] = "Delete"
        with self.assertRaises(ValueError): self.run_provider()
        self.event["RequestType"] = "Update"; self.env["MAX_TENANTS"] = "9"
        with self.assertRaises(ValueError): self.run_provider()
        self.db.get_item.return_value = {}; self.event["RequestType"] = "Delete"
        self.run_provider(); self.db.transact_write_items.assert_not_called()

    def test_populated_cell_identity_cannot_change(self):
        self.event["ResourceType"] = "Custom::AppHubRoutingCell"
        self.event["RequestType"] = "Update"
        self.event["OldResourceProperties"] = {"CellName": "original"}
        self.event["ResourceProperties"] = {"CellName": "replacement"}
        self.db.get_item.return_value = {"Item": {"count": {"N": "1"}}}
        with self.assertRaises(ValueError): self.run_provider()
        self.db.transact_write_items.assert_not_called()


if __name__ == "__main__": unittest.main()
