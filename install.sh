#!/bin/sh
# open-cross-session installer — GitHub Release 二进制，零 token。
#   curl -fsSL https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.sh | sh
set -eu

REPO="leeguooooo/open-cross-session"
INSTALL_DIR="${OCS_INSTALL_DIR:-$HOME/.local/bin}"
SKILLS_CLI_VERSION="${OCS_SKILLS_CLI_VERSION:-1.5.23}"

os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
case "$os-$arch" in
  darwin-arm64) asset="ocs-darwin-arm64" ;;
  darwin-x86_64) asset="ocs-darwin-x64" ;;
  linux-x86_64) asset="ocs-linux-x64" ;;
  linux-arm64|linux-aarch64) asset="ocs-linux-arm64" ;;
  *) echo "unsupported platform: $os-$arch" >&2; exit 1 ;;
esac

# 先定版本号，再从同一个 tag 下载包和 .sha256。直接用 /releases/latest/download/ 两次请求
# 各自跟随重定向，刚发版后 CDN 可能把包指到上一版、把校验文件指到新版（两者对不上）。
# OCS_VERSION=0.9.12（或 v0.9.12）可以指定版本；`ocs upgrade` 会传入它检查到的那个。
latest_tag() {
  location=$(curl -fsSI "https://github.com/$1/releases/latest" | tr -d '\r' |
    awk 'tolower($1) == "location:" { print $2 }' | tail -n 1)
  prefix="https://github.com/$1/releases/tag/"
  case "$location" in
    "$prefix"*) release=${location#"$prefix"} ;;
    *) return 1 ;;
  esac
  printf '%s\n' "$release" | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$'
}

# Resolve latest only once. The archive and checksum must come from the same tag.
checked_archive() {
  url="https://github.com/$1/releases/download/$2/$3.tar.gz"
  archive="$tmp/$3.tar.gz"
  echo "downloading $url"
  curl -fsSL "$url" -o "$archive" || return 1
  curl -fsSL "$url.sha256" -o "$archive.sha256" || return 1
  expected=$(awk 'NR==1{print $1}' "$archive.sha256") || return 1
  if command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$archive") || return 1
  elif command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$archive") || return 1
  else
    echo "neither shasum nor sha256sum found; cannot verify download" >&2
    return 1
  fi
  if [ -z "$expected" ] || [ "$expected" != "${actual%% *}" ]; then
    echo "sha256 mismatch: expected $expected got $actual" >&2
    return 1
  fi
}

if [ -n "${OCS_VERSION:-}" ]; then
  tag="v${OCS_VERSION#v}"
else
  tag=$(latest_tag "$REPO" || true)
fi
if ! printf '%s\n' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "could not determine the ocs release to install (got '${tag}'); set OCS_VERSION=x.y.z to pin one" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
checked_archive "$REPO" "$tag" "$asset"
tar -xzf "$tmp/$asset.tar.gz" -C "$tmp"
chmod +x "$tmp/ocs"
# 冒烟通过前不动现有安装；staging 放同一目录内，rename 才是原子的。
"$tmp/ocs" help >/dev/null || { echo "downloaded binary failed smoke test" >&2; exit 1; }
got_version=$("$tmp/ocs" version | awk 'NR == 1 { print $2 }')
if [ "v$got_version" != "$tag" ]; then
  echo "downloaded binary reports version $got_version, expected ${tag#v}" >&2
  exit 1
fi
mkdir -p "$INSTALL_DIR"
# 局域网守护进程在跑的话，换完二进制要用新版重启它（旧版本没有 lan 子命令，按没在跑处理）。
restart_lan=0
if [ -x "$INSTALL_DIR/ocs" ] && "$INSTALL_DIR/ocs" lan status --json 2>/dev/null | grep -q '"running": true'; then
  restart_lan=1
fi
# An existing Lark user needs the companion before the old CLI is replaced.
# Preserve custom homes. Never change a login item during a downgrade to pre-split OCS.
migrate_lark() {
  [ "${OCS_MIGRATE_LARK:-1}" != 0 ] || return 0
  [ -x "$INSTALL_DIR/ocs" ] || return 0
  case "${OCS_HOME:-}" in /*) state="$OCS_HOME/lark" ;; *) state="$HOME/.ocs/lark" ;; esac
  if [ ! -f "$state/state.json" ] && [ ! -f "$state/poller.json" ] &&
     [ ! -f "$state/migration.pending.json" ] &&
     [ ! -f "$HOME/Library/LaunchAgents/com.leeguooooo.ocs.lark.plist" ] &&
     [ ! -f "$HOME/.config/systemd/user/ocs-lark.service" ]; then
    return 0
  fi
  echo "$got_version" | awk -F. '{ exit !($1>0 || $2>9 || ($2==9 && $3>=44)) }' || return 0
  dir=$(cd "$INSTALL_DIR" && pwd -P)
  companion="$dir/shikigami"
  if [ ! -e "$companion" ]; then
    existing=$(command -v shikigami 2>/dev/null || true)
    case "$existing" in /*) companion="$existing" ;; esac
  fi
  companion_repo=leeguooooo/shikigami
  companion_tag=$(latest_tag "$companion_repo") || {
    echo "Cannot determine the latest stable Shikigami release" >&2
    return 1
  }
  companion_version=${companion_tag#v}
  need=1
  if [ -e "$companion" ] || [ -L "$companion" ]; then
    reported=$("$companion" --version 2>/dev/null || true)
    if ! echo "$reported" | grep -Eq '^shikigami [0-9]+\.[0-9]+\.[0-9]+$'; then
      echo "Refusing to replace an unrelated executable at $companion" >&2
      return 1
    fi
    if echo "${reported#shikigami }" | awk -F. -v minimum="$companion_version" '{
      split(minimum, v, /[.]/)
      for (i=1; i<=3; i++) {
        if ($i+0 > v[i]+0) exit 0
        if ($i+0 < v[i]+0) exit 1
      }
    }'; then
      need=0
    elif [ "$companion" != "$dir/shikigami" ]; then
      echo "Upgrade $companion to Shikigami v${companion_version} or later first" >&2
      return 1
    fi
  fi
  if [ "$need" = 1 ]; then
    echo "OCS Lark detected. Installing Shikigami v${companion_version} for migration."
    companion_asset="shikigami-${asset#ocs-}"
    checked_archive "$companion_repo" "$companion_tag" "$companion_asset" || return 1
    tar -xzf "$tmp/$companion_asset.tar.gz" -C "$tmp" shikigami || return 1
    [ -f "$tmp/shikigami" ] && [ ! -L "$tmp/shikigami" ] || return 1
    if [ "$os" = darwin ]; then codesign --verify "$tmp/shikigami" || return 1; fi
    if [ "$("$tmp/shikigami" --version)" != "shikigami $companion_version" ]; then
      echo "Shikigami binary does not match $companion_tag" >&2
      return 1
    fi
    stage=$(mktemp "$dir/.shikigami.XXXXXXXX") || return 1
    if ! install -m 755 "$tmp/shikigami" "$stage" || ! mv -f "$stage" "$companion"; then
      rm -f "$stage"
      return 1
    fi
    if ! command -v shiki >/dev/null 2>&1 && [ ! -e "$dir/shiki" ] && [ ! -L "$dir/shiki" ]; then
      ln -s shikigami "$dir/shiki" || echo "Optional shiki alias unavailable" >&2
    fi
  fi
  PATH="$dir:$PATH" SHIKIGAMI_LEGACY_OCS="$dir/ocs" "$companion" lark migrate --json </dev/null || return 1
  if [ "$need" = 1 ] && [ "$os" = darwin ] && [ "${SHIKIGAMI_REFRESH:-1}" = 1 ]; then
    "$companion" lark _refresh </dev/null || echo "Check existing services with shikigami lark oncall status" >&2
  fi
  echo "Lark and Feishu now use Shikigami. Existing ocs lark commands still work."
  echo "Check your watches and groups: shikigami lark status && shikigami lark party list"
  echo "Guide: https://github.com/leeguooooo/shikigami/blob/main/docs/lark.md#migrate-from-ocs-lark"
  pi_ext="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/ocs.ts"
  if [ "${OCS_INSTALL_SKILLS:-1}" != 0 ] && [ -f "$pi_ext" ] && grep -q 'lark-cli' "$pi_ext"; then
    "$companion" lark hook install pi </dev/null || echo "warning: inspect your Pi extension and run shikigami lark hook install pi" >&2
  fi
}

staged="$INSTALL_DIR/.ocs.staged.$$"
mv "$tmp/ocs" "$staged"
if ! migrate_lark; then
  rm -f "$staged"
  echo "Lark migration incomplete. Kept the previous OCS binary. Inspect shikigami lark migrate --dry-run before retrying." >&2
  exit 1
fi
mv -f "$staged" "$INSTALL_DIR/ocs"

echo "installed: $INSTALL_DIR/ocs"
if [ "$restart_lan" = 1 ]; then
  "$INSTALL_DIR/ocs" lan down >/dev/null 2>&1 || true
  "$INSTALL_DIR/ocs" lan up || echo "warning: could not restart the LAN daemon; run: ocs lan up" >&2
fi
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "note: add $INSTALL_DIR to your PATH" ;;
esac

# Install the same versioned ocs skill for the tools found on this computer. The
# skills CLI is optional: the binary has an embedded fallback and also installs
# Pi's extension and OpenCode's local plugin, which SKILL.md alone cannot provide.
# OCS_SKILL_TARGETS=codex,pi (or "all") names the tools instead of detecting them.
if [ "${OCS_INSTALL_SKILLS:-1}" != "0" ]; then
  # Releases before "skill targets" install for every tool; keep that when one is pinned.
  if ! targets=$("$INSTALL_DIR/ocs" skill targets ${OCS_SKILL_TARGETS:+--for "$OCS_SKILL_TARGETS"} </dev/null 2>/dev/null); then
    if [ -n "${OCS_SKILL_TARGETS:-}" ]; then
      echo "warning: OCS_SKILL_TARGETS=$OCS_SKILL_TARGETS is not usable with this ocs; using its default" >&2
      OCS_SKILL_TARGETS=
    fi
    targets=$("$INSTALL_DIR/ocs" skill targets </dev/null 2>/dev/null) || targets="claude codex pi opencode"
  fi
  set --
  for target in $targets; do
    case "$target" in
      claude) set -- "$@" --agent claude-code ;;
      codex|pi|opencode) set -- "$@" --agent "$target" ;;
    esac
  done
  ocs_version=$("$INSTALL_DIR/ocs" version | awk 'NR == 1 { print $2 }')
  skill_source="https://github.com/$REPO/tree/v$ocs_version/skills/ocs"
  if [ "$#" = 0 ]; then
    : # nothing the skills CLI covers; the embedded installer below reports what it found
  elif command -v npx >/dev/null 2>&1; then
    echo "installing ocs skill for:" $targets
    if DISABLE_TELEMETRY=1 npx -y "skills@$SKILLS_CLI_VERSION" add "$skill_source" \
      --skill ocs --global \
      "$@" --yes </dev/null; then
      echo "skill registered via skills CLI (source: v$ocs_version)"
    else
      echo "warning: skills CLI failed; using the embedded skill installer" >&2
    fi
  else
    echo "note: npx not found; using the embedded skill installer" >&2
  fi
  if ! "$INSTALL_DIR/ocs" skill install ${OCS_SKILL_TARGETS:+--for "$OCS_SKILL_TARGETS"} </dev/null; then
    echo "warning: ocs installed, but skill/Pi extension/OpenCode plugin setup failed; rerun: ocs skill install" >&2
  fi
else
  echo "note: skill installation skipped (OCS_INSTALL_SKILLS=0)"
fi
echo "ok: run \`ocs doctor\` to get started"
