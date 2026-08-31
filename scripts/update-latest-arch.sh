#!/usr/bin/env bash
#
# Install (or update to) the latest AgentLens release on Arch.
#
#   scripts/update-latest-arch.sh            # install the newest release
#   scripts/update-latest-arch.sh --force    # reinstall even if up to date
#   scripts/update-latest-arch.sh --tag v0.1.0
#
# Arch has no prebuilt AgentLens package, so this builds one from the release
# tarball with `packaging/arch/PKGBUILD` and installs it through pacman. The
# build takes a few minutes; the Ubuntu script installs a prebuilt .deb and is
# therefore much faster.
#
# Draft releases count: the gh CLI lists them for users who can see them, so
# this works before a release is published. Requires gh, authenticated.

set -euo pipefail

REPO="harrison-wallace/AgentLens"
PACKAGE="agentlens"
FORCE=0
TAG=""

usage() {
  cat <<'EOF'
Usage: scripts/update-latest-arch.sh [options]

      --tag TAG    Install a specific tag instead of the newest release
      --force      Reinstall even if that version is already installed
  -h, --help       Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag)
      TAG="${2:-}"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

step() { printf '\n\033[1;34m==>\033[0m %s\n' "$1"; }
fail() {
  printf '\033[1;31merror:\033[0m %s\n' "$1" >&2
  exit 1
}

[[ $EUID -ne 0 ]] || fail "do not run this as root — makepkg refuses, and it calls sudo itself"
command -v makepkg >/dev/null || fail "makepkg is required (pacman -S base-devel)"
command -v gh >/dev/null || fail "the gh CLI is required (pacman -S github-cli, then gh auth login)"
gh auth status >/dev/null 2>&1 || fail "gh is not authenticated — run: gh auth login"

step "Finding the release"
if [[ -z "$TAG" ]]; then
  TAG="$(gh release list --repo "$REPO" --limit 1 --json tagName --jq '.[0].tagName // empty')"
  [[ -n "$TAG" ]] || fail "no releases found in $REPO"
fi
VERSION="${TAG#v}"
echo "latest release: $TAG"

INSTALLED="$(pacman -Q "$PACKAGE" 2>/dev/null | awk '{print $2}' || true)"
if [[ -n "$INSTALLED" ]]; then
  echo "installed: $INSTALLED"
else
  echo "installed: none"
fi

if [[ "${INSTALLED%-*}" == "$VERSION" && $FORCE -eq 0 ]]; then
  echo "already up to date — pass --force to reinstall"
  exit 0
fi

# Unpacked into a scratch directory, so a failed or interrupted run never
# leaves a stray tarball or a build tree in the repository. The PKGBUILD used
# is the one inside that release, not the one in this checkout — the release
# packages itself, and the version comes from its own package.json.
step "Downloading $TAG"
BUILDDIR="$(mktemp -d)"
trap 'rm -rf "$BUILDDIR"' EXIT

curl -fsSL --max-time 300 \
  "https://github.com/$REPO/archive/refs/tags/$TAG.tar.gz" |
  tar xz -C "$BUILDDIR" ||
  fail "could not download or unpack the source tarball for $TAG"

SRCROOT="$(find "$BUILDDIR" -maxdepth 1 -mindepth 1 -type d -print -quit)"
[[ -d "$SRCROOT/packaging/arch" ]] ||
  fail "$TAG has no packaging/arch directory — it predates Arch support"

step "Building and installing (sudo, several minutes)"
cd "$SRCROOT/packaging/arch"
makepkg -si --noconfirm

step "Done"
pacman -Q "$PACKAGE" 2>/dev/null || true
echo "launch it with: agentlens"
