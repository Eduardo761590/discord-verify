$ErrorActionPreference = "SilentlyContinue"
$root = "C:\Users\anana\discord-verify"
$node = "C:\Program Files\nodejs\node.exe"
$logDir = Join-Path $root "data"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir "watchdog.log"
$appLog = Join-Path $logDir "app.log"
$errLog = Join-Path $logDir "app.err.log"
$lock = Join-Path $logDir "watchdog.lock"

# single-instance guard
try {
  $existingPid = if (Test-Path $lock) { (Get-Content $lock -Raw).Trim() } else { '' }
  if ($existingPid) {
    $p = Get-Process -Id ([int]$existingPid) -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -match 'powershell') { exit 0 }
  }
  $PID | Out-File -FilePath $lock -Encoding ascii -Force
} catch {}

function Log($m){ ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m) | Out-File -FilePath $log -Append -Encoding utf8 }
Log "Watchdog iniciado (PID $PID)."

while ($true) {
  try {
    $listen = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listen) {
      Start-Sleep -Seconds 10
      continue
    }
    Log "Porta 3000 livre. Iniciando node index.js"
    $p = Start-Process -FilePath $node -ArgumentList "index.js" -WorkingDirectory $root -PassThru -WindowStyle Hidden -RedirectStandardOutput $appLog -RedirectStandardError $errLog
    Log "Node PID $($p.Id) iniciado."
    Wait-Process -Id $p.Id
    Log "Node PID $($p.Id) saiu. Reiniciando em 5s."
  } catch {
    Log "Erro watchdog: $($_.Exception.Message)"
  }
  Start-Sleep -Seconds 5
}
