# 一次性修复：让当前用户对 DSH 安装目录有写权限。
#
# 背景：DSH 当初是用管理员装到 D:\dsh 的，目录归 BUILTIN\Administrators，
# 普通用户只有"读取和执行"。于是应用内的更新程序能下载、但装不进去，
# 每次都只能手动跑安装包并同意 UAC。
#
# 这个脚本只做一件事：给当前用户对该目录的"修改"权限（含子目录），
# 不动系统策略、不改所有者、不影响其它用户。
$ErrorActionPreference = 'Stop'

$target = 'D:\dsh'
if (-not (Test-Path -LiteralPath $target)) {
  Write-Host "找不到 $target" -ForegroundColor Red
  Read-Host '按回车退出'
  exit 1
}

$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
Write-Host ("目标目录: " + $target)
Write-Host ("授权对象: " + $me)
Write-Host ''

$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host '没有管理员权限，正在请求提权…' -ForegroundColor Yellow
  try {
    Start-Process powershell.exe -Verb RunAs -ArgumentList @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath
    ) | Out-Null
  } catch {
    Write-Host ('提权被拒绝: ' + $_.Exception.Message) -ForegroundColor Red
    Read-Host '按回车退出'
  }
  exit 0
}

Write-Host '正在授权（可能要几十秒）…'
& icacls $target /grant "${me}:(OI)(CI)M" /T /C | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Host ('icacls 返回 ' + $LASTEXITCODE + '，授权可能不完整') -ForegroundColor Yellow
}

# 验证：真的能写了吗
$probe = Join-Path $target '.write-test.tmp'
$ok = $false
try {
  Set-Content -LiteralPath $probe -Value 'ok' -Encoding ASCII
  Remove-Item -LiteralPath $probe -Force
  $ok = $true
} catch { $ok = $false }

Write-Host ''
if ($ok) {
  Write-Host '✅ 已修复：现在能在安装目录里写文件了，以后应用内更新可以自己装。' -ForegroundColor Green
  Write-Host '   下一次 DSH 提示有更新时，直接让它装，不用再手动跑安装包。'
} else {
  Write-Host '❌ 还是写不了，授权没生效。' -ForegroundColor Red
  Write-Host '   可以改用"重新安装到用户目录"的方式彻底解决。'
}
Write-Host ''
Read-Host '按回车退出'