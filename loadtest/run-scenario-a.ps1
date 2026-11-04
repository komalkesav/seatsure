# Scenario A on this PC: reset and seed the load-test database, start the API,
# run k6, verify the invariants, and save everything in results/stage3/<label>/.
# Needs the local replica set running first (npm run db:local) and k6 installed.
#
#   powershell -File loadtest/run-scenario-a.ps1 -Label a1
param(
  [string]$Label = 'a1',
  [int]$Attempts = 200000,
  [int]$DurationS = 60,
  # Longer than the run, so every seat granted is still held when verify reads it.
  [int]$HoldSeconds = 600,
  [int]$PreVus = 300,
  [int]$MaxVus = 2000,
  # API HTTP processes (API_WORKERS); above 1 the API runs as a primary plus workers.
  [int]$Workers = 1,
  # Which results folder: stage 5 reruns scenario A next to scenario Q.
  [string]$Stage = 'stage3'
)

# The API process and every node process below it (its cluster workers).
function Get-ApiTree([int]$rootId) {
  $all = Get-CimInstance Win32_Process -Filter "Name='node.exe'"
  $ids = @($rootId); $frontier = @($rootId)
  while ($frontier.Count -gt 0) {
    $next = @($all | Where-Object { $frontier -contains $_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId })
    $ids += $next; $frontier = $next
  }
  $ids | ForEach-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }
}

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root "results\$Stage\$Label"
New-Item -ItemType Directory -Force $out | Out-Null
$tsx = Join-Path $root 'node_modules\.bin\tsx.cmd'
$k6 = (Get-Command k6 -ErrorAction SilentlyContinue).Source
if (-not $k6) { $k6 = 'C:\Program Files\k6\k6.exe' }

# A throwaway secret for this run only; k6 signs its users' tokens with it.
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$env:JWT_SECRET = -join ($bytes | ForEach-Object { $_.ToString('x2') })
$env:MONGO_URL = 'mongodb://127.0.0.1:27017/?replicaSet=rs0'
$env:MONGO_DB = 'seatsure_load'
$env:HOLD_SECONDS = "$HoldSeconds"
$env:LOG_LEVEL = 'warn'
$env:PORT = '4000'
$env:API_WORKERS = "$Workers"
# Scenario A measures the claim alone, and k6 sends everything from one address.
$env:RATE_LIMITS = 'off'

Push-Location $root
try {
  $journeyId = (& $tsx scripts/seed.ts --reset 2> "$out\seed.log") | Select-Object -Last 1
  if ($LASTEXITCODE -ne 0 -or -not $journeyId) { throw "seed failed, see $out\seed.log" }

  $api = Start-Process -FilePath node -ArgumentList '--import', 'tsx', 'api/src/server.ts' -NoNewWindow -PassThru `
    -RedirectStandardOutput "$out\api.log" -RedirectStandardError "$out\api-stderr.log"
  $up = $false
  foreach ($i in 1..60) {
    try { Invoke-RestMethod http://127.0.0.1:4000/api/health | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $up) { throw "API did not start, see $out\api-stderr.log" }
  # Workers connect to MongoDB and start listening one by one; give the last ones time.
  if ($Workers -gt 1) { Start-Sleep -Seconds 5 }

  $apiProcs = @(Get-ApiTree $api.Id)
  if ($apiProcs.Count -lt $Workers) { throw "only $($apiProcs.Count) API processes for $Workers workers" }
  $mongod = Get-Process mongod* -ErrorAction SilentlyContinue | Select-Object -First 1
  $before = @{ mongod = $mongod.TotalProcessorTime.TotalSeconds }
  foreach ($p in $apiProcs) { $before[$p.Id] = $p.TotalProcessorTime.TotalSeconds }
  $started = Get-Date

  & $k6 run -e JOURNEY_ID=$journeyId -e JWT_SECRET=$env:JWT_SECRET -e ATTEMPTS=$Attempts -e DURATION_S=$DurationS `
    -e PRE_VUS=$PreVus -e MAX_VUS=$MaxVus -e OUT="$out\k6-summary.json" loadtest/scenario-a.js *> "$out\k6.log"

  foreach ($p in $apiProcs) { $p.Refresh() }
  $mongod.Refresh()
  $wall = ((Get-Date) - $started).TotalSeconds
  $perProcess = @($apiProcs | ForEach-Object { [math]::Round($_.TotalProcessorTime.TotalSeconds - $before[$_.Id], 1) })
  [ordered]@{
    label = $Label; attempts = $Attempts; durationS = $DurationS; holdSeconds = $HoldSeconds; journeyId = $journeyId
    workers = $Workers
    wallSeconds = [math]::Round($wall, 1)
    apiCpuSeconds = [math]::Round(($perProcess | Measure-Object -Sum).Sum, 1)
    # The first entry is the process started (in cluster mode the primary, which only sweeps).
    apiCpuSecondsPerProcess = $perProcess
    apiPeakWorkingSetMB = [math]::Round((($apiProcs | Measure-Object -Property PeakWorkingSet64 -Sum).Sum) / 1MB)
    mongodCpuSeconds = [math]::Round($mongod.TotalProcessorTime.TotalSeconds - $before.mongod, 1)
    mongodPeakWorkingSetMB = [math]::Round($mongod.PeakWorkingSet64 / 1MB)
  } | ConvertTo-Json | Set-Content -Encoding utf8 "$out\processes.json"

  & $tsx scripts/verify.ts $journeyId --json > "$out\verify.json" 2> "$out\verify-stderr.log"
  Write-Output "verify exit code: $LASTEXITCODE"
  Get-Content "$out\verify.json"
  Get-Content "$out\processes.json"
}
finally {
  if ($api) {
    # Workers first, then the process started.
    $tree = @(Get-ApiTree $api.Id)
    [array]::Reverse($tree)
    foreach ($p in $tree) { if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
  }
  Pop-Location
}
