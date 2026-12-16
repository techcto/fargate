#!/usr/bin/env bash
# Seller publication artifacts only. Customer grants are owned by Cloud subscriptions.
set -euo pipefail
repository="${1:?Supply the seller source repository name}"
region="${AWS_REGION:-us-east-1}"
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
if ! aws ecr get-repository-policy --repository-name "$repository" --region "$region" --query policyText --output text >"$workdir/policy.json" 2>"$workdir/error"; then
  if ! grep -q 'RepositoryPolicyNotFoundException' "$workdir/error"; then cat "$workdir/error" >&2; exit 1; fi
  printf '{"Version":"2012-10-17","Statement":[]}\n' >"$workdir/policy.json"
fi
# Merge only this publisher-to-SpaceMade read grant; retain Marketplace and other policies.
jq '.Statement = ((.Statement // [] | if type == "array" then . else [.] end | map(select(.Sid != "SpaceMadeSourceImageRead"))) + [{
  Sid: "SpaceMadeSourceImageRead", Effect: "Allow",
  Principal: {AWS: "arn:aws:iam::317530278439:root"},
  Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
}])' "$workdir/policy.json" >"$workdir/shared-policy.json"
aws ecr set-repository-policy --repository-name "$repository" --region "$region" --policy-text "file://$workdir/shared-policy.json" >/dev/null
