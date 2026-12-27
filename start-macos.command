#!/bin/sh
cd -P "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1 || ! node -e "if(Number(process.versions.node.split('.')[0])<20)process.exit(1)"; then
  printf '%s\n' '需要 Node.js 20 或更新版本。请从 https://nodejs.org 安装后重新启动。'
  printf '%s' '按回车关闭…'
  read -r answer
  exit 1
fi
node ./bin/codex-fp.mjs app "$@"
status=$?
if [ "$status" -ne 0 ]; then
  printf '%s' '启动失败，按回车关闭…'
  read -r answer
fi
exit "$status"
