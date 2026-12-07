#!/bin/sh

if ! command -v node >/dev/null 2>&1; then
  PATH="${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}:/opt/homebrew/bin:/usr/local/bin${HOME:+:$HOME/.local/bin}"
  export PATH
fi
if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' '找不到 Node.js 22+；请让 Herdr 的 PATH 包含 node。' >&2
  exit 127
fi
# Both Herdr entries need the same Node resolution on the server's PATH.
case "${1-}" in
  '') exec node "${HERDR_PLUGIN_ROOT:?}/lib/dashboard.js" ;;
  refresh-codex)
    exec node --input-type=module -e '
      import { pathToFileURL } from "node:url";
      try {
        const { refreshCodex } = await import(pathToFileURL(process.argv[1]));
        const message = refreshCodex();
        if (message) { console.error(message); process.exitCode = 1; }
      } catch { console.error("无法启动额度采集动作；请检查 Node.js 和插件安装。"); process.exitCode = 1; }
    ' -- "${0%/*}/codex-cache.js"
    ;;
  *) exit 2 ;;
esac
