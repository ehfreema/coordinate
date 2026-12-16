@echo off
rem Coordinate installer (Windows). Double-click to run.
rem Downloads the client this relay ships, starts it, and opens the browser
rem so you can approve the code. No admin rights, no npm, nothing typed.
setlocal EnableDelayedExpansion

set "RELAY=__RELAY__"
set "TARBALL=__TARBALL__"
set "ROOT=%LOCALAPPDATA%\coordinate\app"
set "BIN=%LOCALAPPDATA%\coordinate\node"
set "NODE=%BIN%\node.exe"

echo.
echo   Coordinate
echo   ----------
echo.

if not exist "%ROOT%" mkdir "%ROOT%"
if not exist "%BIN%" mkdir "%BIN%"

rem ---- Node: the system one when new enough, else a portable node.exe
set "NODEEXE="
where node >nul 2>nul
if %ERRORLEVEL%==0 (
  for /f "tokens=1 delims=." %%v in ('node -v 2^>nul') do set "MAJOR=%%v"
  set "MAJOR=!MAJOR:v=!"
  if !MAJOR! GEQ 20 set "NODEEXE=node"
)
if not defined NODEEXE (
  if exist "%NODE%" (
    set "NODEEXE=%NODE%"
  ) else (
    echo   Setting up a private Node runtime ^(one time, ~60 MB^)...
    powershell -NoProfile -ExecutionPolicy Bypass -Command ^
      "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing 'https://nodejs.org/dist/latest-v22.x/win-x64/node.exe' -OutFile '%NODE%'" 2>nul
    if not exist "%NODE%" (
      echo.
      echo   Could not download Node automatically.
      echo   Install it once from https://nodejs.org and run this file again.
      echo.
      pause
      exit /b 1
    )
    set "NODEEXE=%NODE%"
  )
)

rem ---- Client: the exact build this relay runs
echo   Downloading the Coordinate client...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing '%TARBALL%' -OutFile '%ROOT%\client.tgz'" 2>nul
if not exist "%ROOT%\client.tgz" (
  echo.
  echo   Could not download the client. Check your connection and run this file again.
  echo.
  pause
  exit /b 1
)
if exist "%ROOT%\package" rmdir /s /q "%ROOT%\package"
tar -xzf "%ROOT%\client.tgz" -C "%ROOT%"
del "%ROOT%\client.tgz" >nul 2>nul

echo   Requesting an approval code...
echo.
"%NODEEXE%" "%ROOT%\package\dist\cli\main.js" connect --relay "%RELAY%"
if errorlevel 1 (
  echo.
  echo   Setup did not finish. The reason is printed above.
  echo   If another Coordinate client is already running, quit it from its
  echo   Control Center and run this file again.
  echo.
  pause
  exit /b 1
)

echo.
echo   Done. Coordinate is running and will start automatically at login.
echo   A browser window with the Control Center should have opened.
echo.
pause
