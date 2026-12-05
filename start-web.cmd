@echo off
rem Start the Meross setup web page (http://localhost:8080 by default).
rem Extra arguments are passed to the server, e.g.: start-web.cmd --port 3000
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install || exit /b 1
)
echo Building...
call npm run build --silent || exit /b 1
node dist\server.js %*
