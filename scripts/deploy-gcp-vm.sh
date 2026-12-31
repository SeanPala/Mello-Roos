#!/usr/bin/env bash
# Run a reviewed copy of THIS script outside the VM checkout. See deploy/README.md.
set -Eeuo pipefail
umask 022
readonly root=/opt/melloroos
readonly repo="$root/source"
readonly releases="$root/releases"
if [[ $# -ne 4 && $# -ne 5 ]]; then
  echo "Usage: $0 <branch> <40-char-sha> <https-hostname> browser|pilot|recovery [--first-install|--legacy-drained|--resume-queue]" >&2
  exit 2
fi
readonly branch=$1 sha=$2 hostname=$3 mode=$4
case "${5:-}" in
  --first-install) transition=first ;;
  --legacy-drained) transition=legacy ;;
  --resume-queue)
    [[ $mode == pilot ]] || { echo 'Queue continuation requires pilot mode.' >&2; exit 2; }
    transition=queue ;;
  '') transition=upgrade ;;
  *) echo 'Unknown transition.' >&2; exit 2 ;;
esac
if ! [[ $sha =~ ^[a-f0-9]{40}$ && $hostname =~ ^[a-zA-Z0-9.-]+$ &&
        $mode =~ ^(browser|pilot|recovery)$ && $branch != -* ]] ||
   ! git check-ref-format "refs/heads/$branch"; then
  echo 'Supply an exact branch, full commit SHA, HTTPS hostname and target mode.' >&2
  exit 2
fi
if [[ $EUID -ne 0 || $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
  echo 'Only run as root on the dedicated Linux x64 VM.' >&2
  exit 1
fi
if [[ $(realpath "$0") == "$repo/"* || ! -d "$repo/.git" ]]; then
  echo 'Use the pinned bootstrap outside /opt/melloroos/source.' >&2
  exit 1
fi
for tool in git flock python3 dotnet systemctl runuser; do command -v "$tool" >/dev/null; done
exec 9>"$root/deploy.lock"
flock -n 9 || { echo 'Another deployment is running.' >&2; exit 1; }
[[ ! -e "$root/maintenance" && ! -L "$root/maintenance" ]] || { echo 'Resolve the existing maintenance hold first.' >&2; exit 1; }
case $(git -C "$repo" remote get-url origin) in
  git@github.com:SeanPala/Mello-Roos.git|https://github.com/SeanPala/Mello-Roos.git) ;;
  *) echo 'Unexpected origin.' >&2; exit 1 ;;
esac
git -C "$repo" fetch --no-tags origin "refs/heads/$branch"
[[ $(git -C "$repo" rev-parse --verify 'FETCH_HEAD^{commit}') == "$sha" ]] ||
  { echo 'Branch tip differs from the approved commit.' >&2; exit 1; }
git -C "$repo" show "$sha:scripts/deploy-gcp-vm.sh" | cmp -s - "$0" ||
  { echo 'Use the reviewed bootstrap from that exact commit.' >&2; exit 1; }
dotnet --list-sdks | grep '^10\.' >/dev/null || { echo '.NET 10 SDK required.' >&2; exit 1; }
baml=$(command -v baml || true)
if [[ -z $baml ]]; then baml=/root/.baml/bin/baml; fi
[[ -x "$baml" ]] || { echo 'Install BAML 0.28.0 before deploying.' >&2; exit 1; }
systemctl show -p Environment --value melloroos | grep -F 'MELLOROOS_MAINTENANCE_FILE=/opt/melloroos/maintenance' >/dev/null ||
  { echo 'Install and reload the reviewed service unit first.' >&2; exit 1; }
systemctl show -p EnvironmentFiles --value melloroos | grep -F '/etc/melloroos/pilot.env' >/dev/null ||
  { echo 'Missing service configuration for the pilot.' >&2; exit 1; }
if [[ $transition == first ]] && systemctl is-active --quiet melloroos; then
  echo 'An existing service must be drained before upgrading.' >&2
  exit 1
fi
install -d -m 0755 "$releases"
work=$(mktemp -d "$releases/.build-XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
source_dir="$work/source"
publish="$work/publish"
git -C "$repo" show "$sha:scripts/release-inputs.py" > "$work/inputs.py"
python3 -I -B "$work/inputs.py" export-commit "$repo" "$sha" "$source_dir"
cd "$source_dir"
"$baml" --agent-skill-check off check
dotnet publish web/MelloRoos.Web.csproj --configuration Release --runtime linux-x64 \
  --self-contained false --disable-build-servers --output "$publish"
BAML_BIN="$baml" bash scripts/pack-review.sh "$publish"
if [[ $transition == queue ]]; then
  # Keep the deployed baseline together with its exact prompt sources. Only
  # the worker can choose this package, by matching a saved engine fingerprint.
  previous=$(cd "$root/current" && pwd -P)
  [[ ${previous%/*} == "$releases" && -x "$previous/cfd-review" && -f "$previous/release.sha" ]] ||
    { echo 'Expected an installed baseline release.' >&2; exit 1; }
  if cmp -s "$publish/baml.toml" "$previous/baml.toml" &&
      diff -qr "$publish/baml_src" "$previous/baml_src" >/dev/null &&
      [[ -d "$previous/previous-baseline" ]]; then
    # A subsequent UI-only upgrade can retain the same in-flight baseline.
    previous="$previous/previous-baseline"
  fi
  unsafe=$(find "$previous" \( -type l -o ! -user "$EUID" -o -perm -002 -o -perm -020 \) -print -quit)
  [[ -z $unsafe && ! -L "$previous" && -d "$previous/baml_src" && -s "$previous/baml.toml" ]] ||
    { echo 'Previous release must contain protected baseline files.' >&2; exit 1; }
  compat="$publish/previous-baseline"
  mkdir "$compat"
  cp -R "$previous/baml_src" "$previous/baml.toml" "$previous/cfd-review" "$previous/release.sha" "$compat/"
  cmp "$previous/cfd-review" "$compat/cfd-review"
fi
printf '%s\n' "$sha" > "$publish/release.sha"
chmod -R u=rwX,go=rX "$publish"
release="$releases/release-$(date -u +%Y%m%dT%H%M%SZ)-${sha:0:12}"
[[ ! -e "$release" && ! -L "$release" ]]
mv -T "$publish" "$release"
# Run from the actual release without root's BAML CLI, provider or model environment.
(cd "$release" && runuser -u melloroos -- env -i PATH=/usr/bin:/bin \
  /usr/bin/python3 -I -B scripts/check-release.py "$release" --linux-x64)
if [[ $transition == queue ]]; then
  runuser -u melloroos -- env -i PATH=/usr/bin:/bin "$release/previous-baseline/cfd-review" --help |
    grep -F 'function ExtractCfdRateReview(' >/dev/null
fi
python3 -I -B scripts/release_switch.py "$release" "$hostname" "$mode" "$transition"
