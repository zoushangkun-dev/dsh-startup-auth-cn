@echo off
chcp 936 >nul
setlocal

rem 最后一次尝试：NSIS 的 /D 参数指定安装目录。
rem 注意：/D 必须放在最后，且不能加引号，否则被当成普通参数忽略。
rem 没有 /D 时，静默安装会去找默认目录，找不到就"成功退出但不装东西"。

set "PKG=%LOCALAPPDATA%\@deepseek-aidsh-desktop-updater\pending\deepseek-harness-0.2.2-rc.3-win-x64.exe"
set "APP=D:\dsh\DeepSeek Harness.exe"
set "LOG=%LOCALAPPDATA%\@deepseek-aidsh-desktop-updater\install-attempt3.log"

echo [%DATE% %TIME%] 开始 >> "%LOG%"
timeout /t 2 >nul
echo [%DATE% %TIME%] 关闭 DSH >> "%LOG%"
taskkill /IM "DeepSeek Harness.exe" /F >> "%LOG%" 2>&1
timeout /t 5 >nul

echo [%DATE% %TIME%] 安装 /S /D=D:\dsh >> "%LOG%"
start /wait "" "%PKG%" /S --updated /D=D:\dsh
echo [%DATE% %TIME%] 退出码 %ERRORLEVEL% >> "%LOG%"

timeout /t 8 >nul
if exist "%APP%" (
  for /f "tokens=2 delims=," %%v in ('wmic datafile where "name='D:\\dsh\\DeepSeek Harness.exe'" get version /format:csv ^| find "."') do echo [%DATE% %TIME%] 安装后版本 %%v >> "%LOG%"
  start "" "%APP%"
)
exit /b 0