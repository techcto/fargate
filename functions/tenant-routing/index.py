"""CloudFormation-owned hostname registration for one bounded AppHub cell.

The HTTP router has read-only table access. Only this provider writes routes,
after checking the application's actual CloudFormation/ECS/Cloud Map resources.
"""
import hashlib
import json
import os
import re
import urllib.request

import boto3


def identity(stack):
    match = re.fullmatch(r"arn:(aws(?:-[a-z]+)*):cloudformation:([^:]+):(\d{12}):stack/[^/]+/([a-f0-9-]{36})", stack)
    if not match:
        raise ValueError("Invalid application stack")
    return hashlib.sha256(stack.encode()).hexdigest()[:32], "r-" + match[4].replace("-", ""), match


def hostnames(values):
    if not isinstance(values, list) or not 1 <= len(values) <= 20:
        raise ValueError("Register between one and 20 verified hostnames")
    names = set()
    for value in values:
        if not isinstance(value, str):
            raise ValueError("Invalid hostname")
        name = value.lower()
        labels = name.split(".")
        if (len(name) > 253 or len(labels) < 2 or re.fullmatch(r"[0-9.]+", name)
                or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels)):
            raise ValueError("Invalid hostname")
        names.add(name)
    return sorted(names)


def item(value):
    if isinstance(value, str):
        return {"S": value}
    if isinstance(value, int):
        return {"N": str(value)}
    if isinstance(value, list):
        return {"L": [item(x) for x in value]}
    raise ValueError("Unsupported registry value")


def key(value):
    return {"pk": item(value)}


def read(table, name, db):
    return db.get_item(TableName=table, Key=key(name), ConsistentRead=True).get("Item")


def verify_resources(event, ecs, discovery, formation, env):
    owner = event["StackId"]
    _, name, stack = identity(owner)
    _, _, platform = identity(env["PLATFORM_STACK_ID"])
    if stack.group(1, 2, 3) != platform.group(1, 2, 3) or owner == env["PLATFORM_STACK_ID"]:
        raise ValueError("Application must belong to this cell's account and region")
    props = event["ResourceProperties"]
    if props.get("RoutingCapability") != "private-discovery-v1":
        raise ValueError("Unsupported routing attachment capability")
    service_arn = props["ServiceArn"]
    record = formation.describe_stack_resource(StackName=owner, LogicalResourceId=props.get("ServiceLogicalId", "Service"))["StackResourceDetail"]
    if record["ResourceType"] != "AWS::ECS::Service" or record["PhysicalResourceId"] != service_arn:
        raise ValueError("Service is not owned by this application stack")
    service = ecs.describe_services(cluster=env["CLUSTER_ARN"], services=[service_arn])["services"]
    if len(service) != 1 or service[0]["clusterArn"] != env["CLUSTER_ARN"]:
        raise ValueError("Service is outside this cell")
    port = int(props["ContainerPort"])
    if port < 1 or port > 65535:
        raise ValueError("Invalid application port")
    definition = ecs.describe_task_definition(taskDefinition=service[0]["taskDefinition"])["taskDefinition"]
    if not any(container.get("name") == props["ContainerName"] and any(mapping.get("containerPort") == port and mapping.get("protocol", "tcp") == "tcp" for mapping in container.get("portMappings", [])) for container in definition["containerDefinitions"]):
        raise ValueError("Application port is not declared by the owned service")
    registrations = service[0].get("serviceRegistries", [])
    arn = props["DiscoveryServiceArn"]
    if not any(x.get("registryArn") == arn for x in registrations):
        raise ValueError("Service discovery binding mismatch")
    record = discovery.get_service(Id=arn.rsplit("/", 1)[-1])["Service"]
    if record["Arn"] != arn or record["Name"] != name or record["NamespaceId"] != env["NAMESPACE_ID"]:
        raise ValueError("Private service discovery identity mismatch")
    tags = {x["Key"]: x["Value"] for x in discovery.list_tags_for_resource(ResourceARN=arn)["Tags"]}
    if tags.get("ApplicationStackId") != owner or tags.get("PlatformStackId") != env["PLATFORM_STACK_ID"]:
        raise ValueError("Service discovery ownership mismatch")
    return name, port


def provision(event, db, ecs, discovery, formation, env):
    if event["RequestType"] not in ["Create", "Update", "Delete"]:
        raise ValueError("Invalid lifecycle action")
    if event.get("ResourceType") == "Custom::AppHubRoutingCell":
        # Created last/deleted first: a populated cell cannot be disabled or destroyed.
        counter = read(env["ROUTE_TABLE"], "CELL", db) or {}
        count = int(counter.get("count", {}).get("N", "0"))
        old_cell = event.get("OldResourceProperties", {}).get("CellName")
        new_cell = event.get("ResourceProperties", {}).get("CellName")
        if count and old_cell and old_cell != new_cell:
            raise ValueError("Changing a populated cell identity requires a reviewed migration")
        if (event["RequestType"] == "Delete" and count) or count > int(env["MAX_TENANTS"]):
            raise ValueError("Migrate applications before removing or shrinking this routing cell")
        return env["PLATFORM_STACK_ID"] + "/routing-cell", {"RegisteredServices": count}
    owner = event["StackId"]
    tenant, name, _ = identity(owner)
    table = env["ROUTE_TABLE"]
    physical = env["PLATFORM_STACK_ID"] + "/tenant-route/" + tenant
    existing = read(table, "TENANT#" + tenant, db)
    # A failed Create may have returned a fallback physical ID. Its rollback is
    # already complete when no registration exists; never strand the app stack.
    if event["RequestType"] == "Delete" and not existing:
        return event.get("PhysicalResourceId", physical), {"TenantId": tenant, "ServiceName": name}
    if event.get("PhysicalResourceId", physical) != physical:
        raise ValueError("Changing cells requires a reviewed migration")
    old_names = [x["S"] for x in existing.get("hosts", {}).get("L", [])] if existing else []
    if existing and existing["owner"]["S"] != owner:
        raise ValueError("Registration belongs to another application")
    if existing and existing.get("resource", {}).get("S") != event["LogicalResourceId"]:
        raise ValueError("An application stack owns exactly one routing registration")
    deleting = event["RequestType"] == "Delete"
    if not deleting:
        name, port = verify_resources(event, ecs, discovery, formation, env)
        names = hostnames(event["ResourceProperties"]["Hostnames"])
        if existing and existing.get("request", {}).get("S") == event["RequestId"]:
            return physical, {"TenantId": tenant, "ServiceName": name}
    else:
        names = []
    owner_condition = {":owner": item(owner)}
    operations = []
    for host in names:
        row = {"pk": "HOST#" + host, "owner": owner, "tenant": tenant, "service": name, "port": port}
        operations.append({"Put": {"TableName": table, "Item": {k: item(v) for k, v in row.items()},
            "ConditionExpression": "attribute_not_exists(pk) OR #owner = :owner", "ExpressionAttributeNames": {"#owner": "owner"}, "ExpressionAttributeValues": owner_condition}})
    for host in set(old_names) - set(names):
        operations.append({"Delete": {"TableName": table, "Key": key("HOST#" + host),
            "ConditionExpression": "#owner = :owner", "ExpressionAttributeNames": {"#owner": "owner"}, "ExpressionAttributeValues": owner_condition}})
    if existing:
        condition = "#request = :previous"
        revision = {"ConditionExpression": condition, "ExpressionAttributeNames": {"#request": "request"}, "ExpressionAttributeValues": {":previous": existing["request"]}}
    else:
        revision = {"ConditionExpression": "attribute_not_exists(pk)"}
    if deleting:
        operations.append({"Delete": {"TableName": table, "Key": key("TENANT#" + tenant), **revision}})
    else:
        row = {"pk": "TENANT#" + tenant, "owner": owner, "resource": event["LogicalResourceId"], "hosts": names, "request": event["RequestId"]}
        operations.append({"Put": {"TableName": table, "Item": {k: item(v) for k, v in row.items()}, **revision}})
    if not existing or deleting:
        operations.append({"Update": {"TableName": table, "Key": key("CELL"),
            "UpdateExpression": "ADD #count :delta", "ConditionExpression": "#count >= :one" if deleting else "attribute_not_exists(#count) OR #count < :maximum",
            "ExpressionAttributeNames": {"#count": "count"},
            "ExpressionAttributeValues": {":delta": item(-1 if deleting else 1), **({":one": item(1)} if deleting else {":maximum": item(int(env["MAX_TENANTS"]))})}}})
    # One atomic transaction: collisions/capacity failures leave every old route intact.
    db.transact_write_items(TransactItems=operations, ClientRequestToken=hashlib.sha256((owner + event["RequestId"]).encode()).hexdigest()[:36])
    return physical, {"TenantId": tenant, "ServiceName": name}


def handler(event, context):
    status = "FAILED"
    physical = event.get("PhysicalResourceId", context.log_stream_name)
    values = {}
    try:
        # Preserve the deterministic identity even when resource validation fails.
        if event.get("ResourceType") == "Custom::AppHubRoutingCell":
            physical = os.environ["PLATFORM_STACK_ID"] + "/routing-cell"
        elif "PhysicalResourceId" not in event:
            physical = os.environ["PLATFORM_STACK_ID"] + "/tenant-route/" + identity(event["StackId"])[0]
        physical, values = provision(event, boto3.client("dynamodb"), boto3.client("ecs"), boto3.client("servicediscovery"), boto3.client("cloudformation"), os.environ)
        status = "SUCCESS"
    except Exception as error:
        # Do not disclose request headers, host secrets, credentials or service payloads.
        code = getattr(error, "response", {}).get("Error", {}).get("Code", type(error).__name__)
        operation = getattr(error, "operation_name", "validation")
        detail = str(error) if isinstance(error, (ValueError, KeyError)) else ""
        print("Tenant routing registration failed", code, operation, detail)
    response = {"Status": status, "Reason": "Tenant routing registration " + status.lower(), "PhysicalResourceId": physical,
        "StackId": event["StackId"], "RequestId": event["RequestId"], "LogicalResourceId": event["LogicalResourceId"], "Data": values}
    data = json.dumps(response).encode()
    request = urllib.request.Request(event["ResponseURL"], data=data, method="PUT", headers={"Content-Type": "", "Content-Length": str(len(data))})
    with urllib.request.urlopen(request, timeout=20) as result:
        result.read()
