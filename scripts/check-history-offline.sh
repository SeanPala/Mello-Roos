#!/usr/bin/env bash
# Offline fixtures only. Restore locally cached .NET dependencies first.
set -euo pipefail
cd "$(dirname "$0")/.."
export DOTNET_CLI_TELEMETRY_OPTOUT=1 CFD_LIVE_SCHEDULE_TESTS=0 PYTHONDONTWRITEBYTECODE=1
unset OPENAI_API_KEY ANTHROPIC_API_KEY TYPESAFE_API_KEY CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_AUTH_TOKEN
unset MELLOROOS_ENABLE_JEV MELLOROOS_ENABLE_CLAIRIC MELLOROOS_HISTORY_PATH MELLOROOS_BAML_PATH
unset MELLOROOS_INDEX_CATALOG_PATH MELLOROOS_INDEX_PERIODS_PATH
unset MELLOROOS_HISTORY_ACCOUNTS MELLOROOS_ADMIN_ACCOUNTS MELLOROOS_HISTORY_READ_ONLY MELLOROOS_MAINTENANCE_FILE
for name in cfd-review workflow-tools; do
  if [[ -f web/bin/Debug/net10.0/"$name" ]]; then
    echo "Use an unpacked development build. Found $name in the Debug directory." >&2
    exit 1
  fi
done
node -e 'require("playwright")'
bash -n scripts/deploy-gcp-vm.sh
bash -n scripts/pack-review.sh
options=(--no-restore --disable-build-servers -m:1 -p:UseSharedCompilation=false)
for project in web tests/{CfdProjectionChecks,WorkflowChecks,IndexRefinementChecks,ComparisonChecks}; do
  dotnet build "$project" "${options[@]}"
  if [[ $project != web ]]; then
    name=$(basename "$project"/*.csproj .csproj)
    args=()
    if [[ $name == MelloRoos.IndexRefinementChecks ]]; then
      if [[ -d Reference-Docs ]]; then args=(--pdf-controls)
      else echo "Reference PDFs excluded from clean exports. Run both local PDF controls in the full checkout."
      fi
    fi
    dotnet "$project/bin/Debug/net10.0/$name.dll" ${args[@]+"${args[@]}"}
  fi
done
baml --agent-skill-check off check
baml --agent-skill-check off test
node --test tests/*.test.js
python3 -B -m unittest discover -s tests -p 'test_*.py'
python3 -B tests/review_progress.py
node tests/review-browser.cjs
node tests/review-browser.cjs --shared
node tests/library-intake.cjs
for suite in pilot-access history-api history-debt history-recovery history-safety history-batch-sql history-navigation history-worker history-pinned history-accuracy \
             comparison-browser workflow-history workflow-canvas workflow-retry workflow-staged workflow-routing index-history; do
  echo "Running $suite"
  node "tests/$suite.cjs"
done
# Pack only in disposable output. Test the same CLI arguments as WorkflowBaml.
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/melloroos-release.XXXXXXXX")
trap 'rm -rf "$build_dir"' EXIT
dotnet publish web -c Release "${options[@]}" -o "$build_dir"
bash scripts/pack-review.sh "$build_dir"
python3 -B tests/release_smoke.py "$build_dir"
