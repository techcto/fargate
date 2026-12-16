#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
version="${1:?Supply release version}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Use a semantic version.' >&2; exit 1; }
region="${AWS_REGION:-us-east-1}"
account="$(aws sts get-caller-identity --query Account --output text)"
repository="${FARGATE_ROUTER_REPOSITORY:-${account}.dkr.ecr.${region}.amazonaws.com/solodev/fargate-apphub-router}"
[[ "$repository" =~ ^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/[^[:space:]]+$ ]] || { echo 'Invalid ECR repository URI.' >&2; exit 1; }
registry="${repository%%/*}"
name="${repository#*/}"
[[ "$registry" == "$account.dkr.ecr.$region.amazonaws.com" ]] || { echo 'Use the existing seller account registry.' >&2; exit 1; }
# Follow aws-kubernetes/marketplace/prepare-repositories.sh inside the existing
# publication step. These are seller release artifacts, not customer app stacks.
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
if ! aws ecr describe-repositories --repository-names "$name" --region "$region" >/dev/null 2>"$workdir/error"; then
  if ! grep -q 'RepositoryNotFoundException' "$workdir/error"; then cat "$workdir/error" >&2; exit 1; fi
  aws ecr create-repository --repository-name "$name" --region "$region" --image-tag-mutability IMMUTABLE --image-scanning-configuration scanOnPush=true >/dev/null
fi
# Customer pull grants belong to Cloud subscription entitlements. Publishing
# must not replace a repository policy with a single customer account.
bash bin/share-source-images.sh "$name"
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry"
tag="router-${version}"
docker build --platform linux/amd64 -t "${repository}:${tag}" runtime/router
docker push "${repository}:${tag}"
digest="$(aws ecr describe-images --repository-name "$name" --image-ids imageTag="$tag" --region "$region" --query 'imageDetails[0].imageDigest' --output text)"
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Image digest lookup failed.' >&2; exit 1; }
mkdir -p artifacts
printf '%s@%s\n' "$repository" "$digest" > artifacts/router-image.txt
