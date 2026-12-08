#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
version="${1:?Supply release version}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Use a semantic version.' >&2; exit 1; }
repository="${FARGATE_ROUTER_REPOSITORY:?Set the existing CloudFormation-owned ECR repository URI}"
[[ "$repository" =~ ^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/[^[:space:]]+$ ]] || { echo 'Invalid ECR repository URI.' >&2; exit 1; }
region="${AWS_REGION:-us-east-1}"
registry="${repository%%/*}"
name="${repository#*/}"
# This script publishes images only; registry lifecycle belongs to CloudFormation.
aws ecr describe-repositories --repository-names "$name" --region "$region" >/dev/null
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry"
tag="router-${version}"
docker build --platform linux/amd64 -t "${repository}:${tag}" runtime/router
docker push "${repository}:${tag}"
digest="$(aws ecr describe-images --repository-name "$name" --image-ids imageTag="$tag" --region "$region" --query 'imageDetails[0].imageDigest' --output text)"
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Image digest lookup failed.' >&2; exit 1; }
mkdir -p artifacts
printf '%s@%s\n' "$repository" "$digest" > artifacts/router-image.txt
