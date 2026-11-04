# Scenario Q on this PC (stage 5): reset and seed a rush journey, start the API
# with the queue and rate limits on, run k6, verify, and save everything in
# results/stage5/<label>/. Needs the local replica set (npm run db:local),
# Redis (Memurai on Windows) and k6.
#
#   powershell -File loadtest/run-scenario-q.ps1 -Label q1
param(
  [string]$Label = 'q1',
  [int]$Users = 1500,
  [int]$ArriveS = 10,
  # Small next to the arrival rate (Users / ArriveS), so the cap is what shows.
  [int]$AdmitPerSecond = 50,
  [int]$PreVus = 500,
  [int]$MaxVus = 2000
)

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root "results\stage5\$Label"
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
$env:HOLD_SECONDS = '600'
$env:LOG_LEVEL = 'info' # the admission worker logs each round; kept in api.log
$env:PORT = '4000'
$env:API_WORKERS = '1'
$env:REDIS_URL = 'redis://127.0.0.1:6379'
$env:REDIS_PREFIX = "seatsure_load:${Label}:$(Get-Date -Format yyyyMMddHHmmss):"
$env:ADMIT_PER_SECOND = "$AdmitPerSecond"
$env:RATE_LIMITS = 'on'
$env:TRUST_PROXY = 'loopback'

Push-Location $root
try {
  $journeyId = (& $tsx scripts/seed.ts --reset --rush 2> "$out\seed.log") | Select-Object -Last 1
  if ($LASTEXITCODE -ne 0 -or -not $journeyId) { throw "seed failed, see $out\seed.log" }

  $api = Start-Process -FilePath node -ArgumentList '--import', 'tsx', 'api/src/server.ts' -NoNewWindow -PassThru `
    -RedirectStandardOutput "$out\api.log" -RedirectStandardError "$out\api-stderr.log"
  $up = $false
  foreach ($i in 1..60) {
    try { Invoke-RestMethod http://127.0.0.1:4000/api/health | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $up) { throw "API did not start, see $out\api-stderr.log" }

  $apiProc = Get-Process -Id $api.Id
  $mongod = Get-Process mongod* -ErrorAction SilentlyContinue | Select-Object -First 1
  $redisProc = Get-Process memurai*, redis-server* -ErrorAction SilentlyContinue | Select-Object -First 1
  $before = @{ api = $apiProc.TotalProcessorTime.TotalSeconds; mongod = $mongod.TotalProcessorTime.TotalSeconds }
  if ($redisProc) { $before.redis = $redisProc.TotalProcessorTime.TotalSeconds }
  $started = Get-Date

  & $k6 run -e JOURNEY_ID=$journeyId -e JWT_SECRET=$env:JWT_SECRET -e USERS=$Users -e ARRIVE_S=$ArriveS `
    -e PRE_VUS=$PreVus -e MAX_VUS=$MaxVus -e OUT="$out\k6-summary.json" loadtest/scenario-q.js *> "$out\k6.log"

  $apiProc.Refresh(); $mongod.Refresh()
  if ($redisProc) { $redisProc.Refresh() }
  [ordered]@{
    label = $Label; users = $Users; arriveS = $ArriveS; admitPerSecond = $AdmitPerSecond; journeyId = $journeyId
    wallSeconds = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
    apiCpuSeconds = [math]::Round($apiProc.TotalProcessorTime.TotalSeconds - $before.api, 1)
    apiPeakWorkingSetMB = [math]::Round($apiProc.PeakWorkingSet64 / 1MB)
    mongodCpuSeconds = [math]::Round($mongod.TotalProcessorTime.TotalSeconds - $before.mongod, 1)
    redisProcess = $(if ($redisProc) { $redisProc.ProcessName } else { $null })
    redisCpuSeconds = $(if ($redisProc) { [math]::Round($redisProc.TotalProcessorTime.TotalSeconds - $before.redis, 1) } else { $null })
  } | ConvertTo-Json | Set-Content -Encoding utf8 "$out\processes.json"

  & $tsx scripts/verify.ts $journeyId --json > "$out\verify.json" 2> "$out\verify-stderr.log"
  Write-Output "verify exit code: $LASTEXITCODE"
  Get-Content "$out\verify.json"
  Get-Content "$out\processes.json"
}
finally {
  if ($api -and -not $api.HasExited) { Stop-Process -Id $api.Id -Force -ErrorAction SilentlyContinue }
  Pop-Location
}
