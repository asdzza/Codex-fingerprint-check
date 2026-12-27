@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto missing_node
node -e "if(Number(process.versions.node.split('.')[0])<20)process.exit(1)"
if errorlevel 1 goto missing_node
node "%~dp0bin\codex-fp.mjs" app %*
if errorlevel 1 (
  echo 启动失败，请查看上方提示。
  pause
  exit /b 1
)
exit /b 0
:missing_node
echo 需要 Node.js 20 或更新版本。
echo 请从 https://nodejs.org 安装后重新启动。
pause
exit /b 1
