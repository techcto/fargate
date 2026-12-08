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
if [[ -n "${DIRECT_PULL_ACCOUNT_ID:-}" ]]; then
  [[ "$DIRECT_PULL_ACCOUNT_ID" =~ ^[0-9]{12}$ ]] || { echo 'Use a 12-digit pull account.' >&2; exit 1; }
  if ! aws ecr get-repository-policy --repository-name "$name" --region "$region" --query policyText --output text >"$workdir/policy.json" 2>"$workdir/error"; then
    if ! grep -q 'RepositoryPolicyNotFoundException' "$workdir/error"; then cat "$workdir/error" >&2; exit 1; fi
    printf '{"Version":"2012-10-17","Statement":[]}\n' >"$workdir/policy.json"
  fi
  python3 - "$workdir/policy.json" "$workdir/shared-policy.json" "$DIRECT_PULL_ACCOUNT_ID" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))
statements = p.get('Statement', [])
if isinstance(statements, dict): statements = [statements]
p['Statement'] = [s for s in statements if s.get('Sid') != 'DirectCrossAccountPull'] + [{
    'Sid': 'DirectCrossAccountPull', 'Effect': 'Allow', 'Principal': {'AWS': 'arn:aws:iam::' + sys.argv[3] + ':root'},
    'Action': ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchCheckLayerAvailability']}]
with open(sys.argv[2], 'w') as f: json.dump(p, f)
PY
  aws ecr set-repository-policy --repository-name "$name" --region "$region" --policy-text "file://$workdir/shared-policy.json" >/dev/null
fi
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry"
tag="router-${version}"
docker build --platform linux/amd64 -t "${repository}:${tag}" runtime/router
docker push "${repository}:${tag}"
digest="$(aws ecr describe-images --repository-name "$name" --image-ids imageTag="$tag" --region "$region" --query 'imageDetails[0].imageDigest' --output text)"
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Image digest lookup failed.' >&2; exit 1; }
mkdir -p artifacts
printf '%s@%s\n' "$repository" "$digest" > artifacts/router-image.txt
