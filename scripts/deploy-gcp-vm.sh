#!/usr/bin/env bash
# Deploy a committed GitHub branch to the dedicated Mello-Roos VM.
# Run as root on the VM: /opt/melloroos/source/scripts/deploy-gcp-vm.sh <branch>
set -Eeuo pipefail

readonly REPOSITORY='git@github.com:SeanPala/Mello-Roos.git'
readonly REPO_DIR='/opt/melloroos/source'
readonly RELEASES_DIR='/opt/melloroos/releases'
readonly CURRENT='/opt/melloroos/current'
readonly SERVICE='melloroos'

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <branch-to-deploy>" >&2
  exit 2
fi
readonly BRANCH="$1"

if [[ ${EUID} -ne 0 ]]; then
  echo 'Run this script with sudo.' >&2
  exit 1
fi

if ! git check-ref-format --branch "$BRANCH" >/dev/null; then
  echo "Invalid branch name: $BRANCH" >&2
  exit 1
fi

for command in git dotnet systemctl python3; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "Required command is missing: $command" >&2
    exit 1
  fi
done

if ! dotnet --list-sdks | grep -q '^10\.'; then
  echo 'The .NET 10 SDK is required on the VM to build releases.' >&2
  exit 1
fi

if [[ ! -d "$REPO_DIR/.git" ]]; then
  echo "Git checkout not found at $REPO_DIR. Clone the repository there first." >&2
  exit 1
fi

configured_repository=$(git -C "$REPO_DIR" remote get-url origin)
if [[ "$configured_repository" != "$REPOSITORY" && "$configured_repository" != 'https://github.com/SeanPala/Mello-Roos.git' ]]; then
  echo "Unexpected origin in $REPO_DIR: $configured_repository" >&2
  exit 1
fi

mkdir -p "$RELEASES_DIR"
git -C "$REPO_DIR" fetch --prune origin "$BRANCH"
commit=$(git -C "$REPO_DIR" rev-parse FETCH_HEAD)
git -C "$REPO_DIR" checkout --detach --force "$commit"

BAML_BIN=''
if [[ -f "$REPO_DIR/baml_src/cfd_rate_extract_prompt.baml" ]]; then
  BAML_BIN=$(command -v baml || true)
  if [[ -z "$BAML_BIN" && -x /root/.baml/bin/baml ]]; then
    BAML_BIN=/root/.baml/bin/baml
  fi
  if [[ -z "$BAML_BIN" ]]; then
    echo 'BAML is required to package the six-table extractor. Install BAML 0.28.0 for root before deploying.' >&2
    exit 1
  fi
  "$BAML_BIN" check --project-dir "$REPO_DIR"
fi

release_name="release-$(date -u +%Y%m%dT%H%M%SZ)-${commit:0:12}"
release_dir="$RELEASES_DIR/$release_name"
build_dir=$(mktemp -d "$RELEASES_DIR/.build-XXXXXXXX")
cleanup() {
  if [[ -n ${build_dir:-} && -d $build_dir ]]; then
    rm -rf -- "$build_dir"
  fi
}
trap cleanup EXIT

dotnet publish "$REPO_DIR/web/MelloRoos.Web.csproj" \
  --configuration Release \
  --runtime linux-x64 \
  --self-contained false \
  --output "$build_dir"

if [[ -n ${BAML_BIN:-} ]]; then
  "$BAML_BIN" pack ExtractCfdRateReview \
    --project-dir "$REPO_DIR" \
    --output "$build_dir/cfd-review"
  "$build_dir/cfd-review" --help >/dev/null
  python3 "$build_dir/scripts/export_cfd_rate_review.py" --help >/dev/null
  test -s "$build_dir/wwwroot/cfd-review.html"
fi

chmod -R a+rX "$build_dir"
mv "$build_dir" "$release_dir"
build_dir=''

previous_release=''
if [[ -e "$CURRENT" || -L "$CURRENT" ]]; then
  previous_release=$(readlink -f "$CURRENT" 2>/dev/null || true)
fi

next_link="${CURRENT}.next"
rm -f "$next_link"
ln -s "$release_dir" "$next_link"
mv -Tf "$next_link" "$CURRENT"

if systemctl restart "$SERVICE" && systemctl is-active --quiet "$SERVICE"; then
  echo "Deployed commit $commit from origin/$BRANCH. Service is active."
  exit 0
fi

echo "Service failed after deploying $commit; restoring the previous release." >&2
journalctl -u "$SERVICE" -n 30 --no-pager >&2 || true
if [[ -n "$previous_release" && -d "$previous_release" ]]; then
  rollback_link="${CURRENT}.rollback"
  rm -f "$rollback_link"
  ln -s "$previous_release" "$rollback_link"
  mv -Tf "$rollback_link" "$CURRENT"
  systemctl restart "$SERVICE" || true
fi
exit 1
