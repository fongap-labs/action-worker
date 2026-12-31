#!/usr/bin/env bash
# reason: Linux-specific runner setup; keep production and synthetic acceptance on one reviewed adapter.
set -Eeuo pipefail

sudo apt-get update -qq
sudo apt-get install -y bubblewrap apparmor-profiles apparmor-utils
# Ubuntu Noble supplies this restrictive profile as an extra profile.
test "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns)" = 1
profile=/usr/share/apparmor/extra-profiles/bwrap-userns-restrict
dpkg-query -S "$profile" | grep -E '^apparmor-profiles: '
sudo install -m 0644 "$profile" /etc/apparmor.d/bwrap-userns-restrict
sudo apparmor_parser --replace /etc/apparmor.d/bwrap-userns-restrict
test "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns)" = 1
command -v unshare >/dev/null
if unshare --user --map-root-user /bin/true; then
  echo "::error::Unrestricted user namespaces must remain denied."
  exit 1
fi
dpkg-query --show bubblewrap
