@echo off
setlocal EnableExtensions
cd /d C:\Users\anana\discord-verify
if not exist "data" mkdir "data"
:loop
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3000 " ^| findstr "LISTENING"') do (
  echo [%date% %time%] Porta 3000 ja em uso (PID %%a). Aguardando... >> "data\watchdog.log"
  timeout /t 10 /nobreak >nul
  goto loop
)
echo [%date% %time%] Iniciando bot+site... >> "data\watchdog.log"
"C:\Program Files\nodejs\node.exe" index.js >> "data\app.log" 2>&1
echo [%date% %time%] Processo caiu (code %errorlevel%). Reiniciando em 5s... >> "data\watchdog.log"
timeout /t 5 /nobreak >nul
goto loop
