@echo off
chcp 65001 >nul
title 胃安 v5.6 - 本地预览
cd /d "%~dp0"

echo.
echo   正在启动本地服务器...
echo.
echo   应用：   http://localhost:8000/
echo   自检页： http://localhost:8000/诊断.html    ^(地图打不开时先看这一页^)
echo.
echo   注意：直接双击 index.html 会以 file:// 打开，定位和地图脚本会被浏览器拦住，
echo         所以请用这个脚本起服务，或者部署到 GitHub Pages。
echo   关闭这个窗口即停止服务器。
echo.

start "" "http://localhost:8000/"

where py >nul 2>nul
if %errorlevel%==0 (
  py -m http.server 8000
  goto :eof
)

where python >nul 2>nul
if %errorlevel%==0 (
  python -m http.server 8000
  goto :eof
)

echo   没找到 Python。请安装 Python 后重试，
echo   或者把整个文件夹传到 GitHub Pages 上用 https 访问。
pause
