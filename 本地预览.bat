@echo off
chcp 65001 >nul
title 胃安 · 同 WiFi 问诊（患者端 + 医生端）
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js not found. Install Node.js 18+ first.
  echo.
  pause
  exit /b 1
)

rem 源码目录里服务在上一级 server\；只带这两个项目时，服务在「本地服务\」
set "SERVER=..\server\server.js"
if not exist "%SERVER%" set "SERVER=本地服务\server.js"
if not exist "%SERVER%" (
  echo.
  echo   Clinic service not found.
  echo   Expected ..\server\server.js or 本地服务\server.js
  echo.
  pause
  exit /b 1
)

echo.
echo   Starting WeiSafety clinic service (same WiFi)...
echo   Patient : http://127.0.0.1:8080/
echo   Doctor  : http://127.0.0.1:8080/doctor/
echo   Phone   : use https://^<this PC LAN IP^>:8443/
echo.
start "" "http://127.0.0.1:8080/"
node "%SERVER%"
pause
