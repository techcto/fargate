#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
release_version="${1:?Supply the semantic release version without v}"
[[ "$release_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo 'Use a semantic version such as 0.1.0.' >&2
  exit 1
}
release_bucket="${FARGATE_RELEASE_BUCKET:-fargate-aws}"
release_region="${AWS_REGION:-us-east-1}"
release_prefix="s3://${release_bucket}/cloudformation/fargate/${release_version}"
router_image="${FARGATE_ROUTER_IMAGE:?Supply the released router image URI with immutable sha256 digest}"
[[ "$router_image" =~ @sha256:[a-f0-9]{64}$ ]] || { echo 'Router image must use an immutable digest.' >&2; exit 1; }
package_dir=$(mktemp -d)
trap 'rm -rf "$package_dir"' EXIT
python3 -m pip install --quiet --only-binary=:all: --platform manylinux2014_x86_64 \
  --implementation cp --python-version 3.13 \
  -r functions/tenant-services/requirements.txt --target "$package_dir/tenant-services"
cp functions/tenant-services/index.py "$package_dir/tenant-services/index.py"
curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
  -o "$package_dir/tenant-services/global-bundle.pem"
(cd "$package_dir/tenant-services" && zip -qr "$package_dir/tenant-services.zip" .)
aws s3 cp "$package_dir/tenant-services.zip" "${release_prefix}/tenant-services.zip" --region "$release_region" --no-progress
python3 -m pip install --quiet -r functions/tenant-database/requirements.txt --target "$package_dir/tenant-database"
cp functions/tenant-database/index.py "$package_dir/tenant-database/index.py"
cp "$package_dir/tenant-services/global-bundle.pem" "$package_dir/tenant-database/global-bundle.pem"
(cd "$package_dir/tenant-database" && zip -qr "$package_dir/tenant-database.zip" .)
aws s3 cp "$package_dir/tenant-database.zip" "${release_prefix}/tenant-database.zip" --region "$release_region" --no-progress
mkdir -p "$package_dir/tenant-routing"
cp functions/tenant-routing/index.py "$package_dir/tenant-routing/index.py"
(cd "$package_dir/tenant-routing" && zip -qr "$package_dir/tenant-routing.zip" .)
aws s3 cp "$package_dir/tenant-routing.zip" "${release_prefix}/tenant-routing.zip" --region "$release_region" --no-progress
aws s3 cp devops/cloudformation/tenant-routing.yaml "${release_prefix}/tenant-routing.yaml" --content-type text/yaml --region "$release_region" --no-progress
aws s3 cp devops/cloudformation/routed-application.yaml "${release_prefix}/routed-application.yaml" --content-type text/yaml --region "$release_region" --no-progress
python3 bin/render-release.py "$release_version" "$package_dir/apphub.yaml" "$router_image"
# Match Kubernetes publication: no catalog writes and no application deployment.
# GitFlow imports the tagged cloud.yaml after artifact publication succeeds.
aws s3 cp "$package_dir/apphub.yaml" "${release_prefix}/apphub.yaml" \
  --content-type text/yaml --region "$release_region" --no-progress
aws s3 cp configs/hosting-contract.json "${release_prefix}/hosting-contract.json" \
  --content-type application/json --region "$release_region" --no-progress
