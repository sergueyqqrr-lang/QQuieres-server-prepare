@echo off
title Panel de Publicacion
cd /d "%~dp0"

echo ============================================
echo   Iniciando el Panel de Publicacion...
echo   No cierres esta ventana mientras lo uses.
echo ============================================
echo.

start "" cmd /c "timeout /t 3 /nobreak >nul && start http://localhost:3000"

npm start
