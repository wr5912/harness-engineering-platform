#!/usr/bin/env bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
version=8.30.0
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) platform=linux_x64; digest=79a3ab579b53f71efd634f3aaf7e04a0fa0cf206b7ed434638d1547a2470a66e ;;
  Linux/aarch64|Linux/arm64) platform=linux_arm64; digest=b4cbbb6ddf7d1b2a603088cd03a4e3f7ce48ee7fd449b51f7de6ee2906f5fa2f ;;
  Darwin/x86_64) platform=darwin_x64; digest=ca221d012d247080c2f6f61f4b7a83bffa2453806b0c195c795bbe9a8c775ed5 ;;
  Darwin/arm64) platform=darwin_arm64; digest=b251ab2bcd4cd8ba9e56ff37698c033ebf38582b477d21ebd86586d927cf87e7 ;;
  *) echo 'bootstrap-gitleaks: 当前系统或架构没有锁定制品' >&2; exit 2 ;;
esac
destination="${1:-$root/.hep/state/check-tools/gitleaks}"
if [[ -x "$destination" && "$("$destination" version)" == "$version" ]]; then exit 0; fi
mkdir -p -- "$(dirname -- "$destination")"
temporary="$(mktemp -d "$(dirname -- "$destination")/.gitleaks.XXXXXX")"
trap 'rm -rf -- "$temporary"' EXIT
asset="gitleaks_${version}_${platform}.tar.gz"
curl --fail --location --silent --show-error --retry 2 --connect-timeout 15 --max-time 180 \
  -o "$temporary/$asset" "https://github.com/gitleaks/gitleaks/releases/download/v$version/$asset"
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$temporary/$asset")"
else
  actual="$(shasum -a 256 "$temporary/$asset")"
fi
[[ "${actual%% *}" == "$digest" ]] || { echo 'bootstrap-gitleaks: 制品 SHA-256 不匹配' >&2; exit 1; }
tar -xzf "$temporary/$asset" -C "$temporary" gitleaks
[[ "$("$temporary/gitleaks" version)" == "$version" ]]
mv -- "$temporary/gitleaks" "$destination"
