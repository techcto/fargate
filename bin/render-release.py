#!/usr/bin/env python3
"""Render the canonical AppHub installer with matching immutable release artifacts."""
import json
import re
import sys
from pathlib import Path


def render(version, image):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Use a semantic release version")
    if not re.fullmatch(r".+@sha256:[a-f0-9]{64}", image):
        raise ValueError("Use an immutable router image digest")
    root = Path(__file__).resolve().parents[1]
    template = json.loads((root / "devops/cloudformation/apphub.yaml").read_text())
    template["Resources"]["TenantServicesProvider"]["Properties"]["Code"]["S3Key"] = f"cloudformation/fargate/{version}/tenant-services.zip"
    template["Resources"]["TenantDatabaseProvider"]["Properties"]["Code"]["Fn::If"][1]["S3Key"] = f"cloudformation/fargate/{version}/tenant-database.zip"
    template["Parameters"]["TenantRoutingArtifactVersion"]["Default"] = version
    template["Parameters"]["TenantRouterImage"]["Default"] = image
    return template


if __name__ == "__main__":
    version, destination, image = sys.argv[1:]
    Path(destination).write_text(json.dumps(render(version, image), indent=2) + "\n")
