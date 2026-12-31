@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul

set "NODE_DIR=%LOCALAPPDATA%\nodejs"
if exist "%NODE_DIR%\node.exe" set "PATH=%NODE_DIR%;%PATH%"
if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 22.19+ from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "dist\index.js" (
  echo [INFO] Building project for the first time...
  where pnpm >nul 2>nul
  if errorlevel 1 (
    call npm install --ignore-scripts
    if errorlevel 1 (
      echo [ERROR] Dependency install failed
      pause
      exit /b 1
    )
    call npm run build
  ) else (
    call pnpm install --ignore-scripts
    if errorlevel 1 (
      echo [ERROR] Dependency install failed
      pause
      exit /b 1
    )
    call pnpm run build
  )
  if errorlevel 1 (
    echo [ERROR] Build failed
    pause
    exit /b 1
  )
)

node "dist\index.js" %*
if errorlevel 1 pause
endlocal
