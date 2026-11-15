@echo off
chcp 936 >nul
setlocal
title 修复 DSH 更新权限
echo.
echo   这个脚本会请求一次管理员权限，然后给当前账户
echo   授予 D:\dsh 目录的写入权限。
echo.
echo   目的：让 DSH 以后能自己完成更新，不用每次手动跑安装包。
echo.
pause
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0修复更新权限.ps1"
exit /b 0