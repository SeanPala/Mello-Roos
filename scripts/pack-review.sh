#!/usr/bin/env bash
# Package exactly the operations used by the web app, without running inference.
set -euo pipefail
REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
build_dir=$(cd "${1:?Supply an isolated published web directory}" && pwd)
BAML_BIN=${BAML_BIN:-baml}
if [[ ! -s "$build_dir/MelloRoos.Web.dll" ]]; then
  echo 'Publish the web application to a clean output directory before packing.' >&2
  exit 1
fi
for name in cfd-review workflow-tools; do
  if [[ -e "$build_dir/$name" || -L "$build_dir/$name" ]]; then
    echo "Refusing to overwrite $name. Use a clean publish directory." >&2
    exit 1
  fi
done
if ! "$BAML_BIN" --agent-skill-check off --version --project-dir "$REPO_DIR" | grep -Fx 'baml-cli 0.28.0' >/dev/null; then
  echo 'Packaging requires the BAML 0.28.0 toolchain pinned in baml.toml.' >&2
  exit 1
fi
"$BAML_BIN" --agent-skill-check off pack ExtractCfdRateReview \
  --project-dir "$REPO_DIR" \
  --output "$build_dir/cfd-review"
"$BAML_BIN" --agent-skill-check off pack \
  --function PreviewConfigured --function ReplayConfigured --function RunConfigured \
  --function RunSchedules --function RunRates \
  --function RunProposal --function RunChargeCheck --function RunTableReader \
  --function RunSuggestion --function RunInventory --function RunIndex \
  --project-dir "$REPO_DIR" --output "$build_dir/workflow-tools"
python3 -I -B "$REPO_DIR/scripts/check-release.py" "$build_dir"
