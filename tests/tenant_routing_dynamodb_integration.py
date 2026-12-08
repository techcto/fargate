"""Run explicitly against DynamoDB Local; never uses a production table."""
import os
import unittest
import uuid

import boto3
from botocore.exceptions import ClientError
from tenant_routing_test import TenantRoutingTest, provider


class DynamoDbRoutingIntegration(unittest.TestCase):
    def setUp(self):
        endpoint = os.environ.get("DYNAMODB_ENDPOINT", "")
        if not endpoint.startswith("http://"):
            self.skipTest("DYNAMODB_ENDPOINT must point to an explicit local HTTP endpoint")
        self.db = boto3.client("dynamodb", endpoint_url=endpoint, region_name="us-east-1", aws_access_key_id="local", aws_secret_access_key="local")
        self.table = "apphub-routing-test-" + uuid.uuid4().hex
        self.db.create_table(TableName=self.table, BillingMode="PAY_PER_REQUEST", AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}], KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}])
        self.addCleanup(lambda: self.db.delete_table(TableName=self.table))

    def fixture(self, suffix, host):
        f = TenantRoutingTest(); f.setUp()
        f.stack = f.stack.rsplit("/", 1)[0] + "/" + suffix * 8 + "-1111-4111-8111-111111111111"
        f.tenant, f.name, _ = provider.identity(f.stack)
        f.event["StackId"] = f.stack
        f.event["RequestId"] = uuid.uuid4().hex
        f.event["ResourceProperties"]["Hostnames"] = [host]
        f.discovery.get_service.return_value["Service"]["Name"] = f.name
        f.discovery.list_tags_for_resource.return_value["Tags"][0]["Value"] = f.stack
        f.env["MAX_TENANTS"] = "2"
        f.env["ROUTE_TABLE"] = self.table
        f.db = self.db
        return f

    def read(self, name):
        return provider.read(self.table, name, self.db)

    def test_atomic_claim_capacity_retry_and_removal(self):
        a = self.fixture("a", "first.example.com")
        b = self.fixture("b", "first.example.com")
        c = self.fixture("c", "third.example.com")
        a.run_provider(); a.run_provider()  # A lost response must not consume capacity twice.
        self.assertEqual(self.read("CELL")["count"]["N"], "1")
        with self.assertRaises(ClientError): b.run_provider()
        self.assertEqual(self.read("HOST#first.example.com")["owner"]["S"], a.stack)
        self.assertIsNone(self.read("TENANT#" + b.tenant))
        self.assertEqual(self.read("CELL")["count"]["N"], "1")
        b.event["ResourceProperties"]["Hostnames"] = ["second.example.com"]
        b.run_provider()
        with self.assertRaises(ClientError): c.run_provider()  # Cell is full.
        self.assertIsNone(self.read("HOST#third.example.com"))
        self.assertEqual(self.read("CELL")["count"]["N"], "2")
        a.event.update(RequestType="Delete", RequestId=uuid.uuid4().hex)
        a.run_provider(); a.run_provider()
        self.assertIsNone(self.read("HOST#first.example.com"))
        self.assertEqual(self.read("CELL")["count"]["N"], "1")
        c.run_provider()
        b.event.update(RequestType="Update", RequestId=uuid.uuid4().hex)
        b.event["ResourceProperties"]["Hostnames"] = ["third.example.com"]
        with self.assertRaises(ClientError): b.run_provider()
        self.assertEqual(self.read("HOST#second.example.com")["owner"]["S"], b.stack)
        self.assertEqual(self.read("HOST#third.example.com")["owner"]["S"], c.stack)
        self.assertEqual(self.read("CELL")["count"]["N"], "2")
        b.event.update(ResourceType="Custom::AppHubRoutingCell", RequestType="Delete")
        with self.assertRaises(ValueError): b.run_provider()


if __name__ == "__main__": unittest.main()
