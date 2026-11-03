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
  [int]$MaxVus = 2000
)

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root "results\stage3\$Label"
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

  $mongod = Get-Process mongod* -ErrorAction SilentlyContinue | Select-Object -First 1
  $before = @{ api = $api.TotalProcessorTime.TotalSeconds; mongod = $mongod.TotalProcessorTime.TotalSeconds }
  $started = Get-Date

  & $k6 run -e JOURNEY_ID=$journeyId -e JWT_SECRET=$env:JWT_SECRET -e ATTEMPTS=$Attempts -e DURATION_S=$DurationS `
    -e PRE_VUS=$PreVus -e MAX_VUS=$MaxVus -e OUT="$out\k6-summary.json" loadtest/scenario-a.js *> "$out\k6.log"

  $api.Refresh(); $mongod.Refresh()
  $wall = ((Get-Date) - $started).TotalSeconds
  [ordered]@{
    label = $Label; attempts = $Attempts; durationS = $DurationS; holdSeconds = $HoldSeconds; journeyId = $journeyId
    wallSeconds = [math]::Round($wall, 1)
    apiCpuSeconds = [math]::Round($api.TotalProcessorTime.TotalSeconds - $before.api, 1)
    apiPeakWorkingSetMB = [math]::Round($api.PeakWorkingSet64 / 1MB)
    mongodCpuSeconds = [math]::Round($mongod.TotalProcessorTime.TotalSeconds - $before.mongod, 1)
    mongodPeakWorkingSetMB = [math]::Round($mongod.PeakWorkingSet64 / 1MB)
  } | ConvertTo-Json | Set-Content -Encoding utf8 "$out\processes.json"

  & $tsx scripts/verify.ts $journeyId --json > "$out\verify.json" 2> "$out\verify-stderr.log"
  Write-Output "verify exit code: $LASTEXITCODE"
  Get-Content "$out\verify.json"
  Get-Content "$out\processes.json"
}
finally {
  if ($api -and -not $api.HasExited) { Stop-Process -Id $api.Id -Force }
  Pop-Location
}
