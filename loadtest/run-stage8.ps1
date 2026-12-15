# One stage 8 run on this PC: reset and seed a rush journey, start the API,
# optionally open seat maps (watchers) and profile the API, run k6, verify,
# and save everything in results/stage8/<label>/. Needs the local replica set
# (npm run db:local), Redis (Memurai on Windows) and k6.
#
#   powershell -File loadtest/run-stage8.ps1 -Label b1                                  # scenario B
#   powershell -File loadtest/run-stage8.ps1 -Label q1 -Scenario q -Users 1500 -ArriveS 10 -AdmitPerSecond 50
#   powershell -File loadtest/run-stage8.ps1 -Label r1 -Users 200000 -ArriveS 60 -Pay off -Waitlist off -Vus 100 -MaxInflight 20
#
# Files: machine.json (the PC and what else ran), processes.json (CPU and
# memory), redis-before/after.json, k6-summary.json, verify.json,
# api-log-summary.json, watchers.json, api-*-top.json (profiling runs).
# The full logs (*.full.log, *.cpuprofile) are big and stay out of git.
param(
  [Parameter(Mandatory = $true)][string]$Label,
  [ValidateSet('b', 'q')][string]$Scenario = 'b',
  [int]$Users = 3000,
  [int]$ArriveS = 20,
  # 0: the queue is open from the start. More: a timed opening this many
  # seconds after seeding, so everyone who arrives before it is drawn at once.
  [int]$OpensInS = 0,
  [int]$AdmitPerSecond = 250,
  [int]$Coaches = 10, # of 100 seats each
  [int]$Workers = 1,
  [int]$HoldSeconds = 600,
  [int]$PayWindowSeconds = 300,
  [ValidateSet('on', 'off')][string]$Pay = 'on',
  [ValidateSet('on', 'off')][string]$Waitlist = 'on',
  [ValidateSet('on', 'off')][string]$Live = 'on',
  [int]$Watchers = 0,
  [int]$Vus = 50,
  [int]$MaxInflight = 40,
  [int]$MaxWaitS = 300,
  [int]$WaitlistWaitS = 240,
  [int]$ProfileSeconds = 0,
  # Scenario Q only (one k6 VU per user, as in stage 5).
  [int]$PreVus = 500,
  [int]$MaxVus = 2000,
  # Trial runs go elsewhere, so results/stage8 holds only the runs the report uses.
  [string]$OutRoot = ''
)

function Get-ApiTree([int]$rootId) {
  $all = Get-CimInstance Win32_Process -Filter "Name='node.exe'"
  $ids = @($rootId); $frontier = @($rootId)
  while ($frontier.Count -gt 0) {
    $next = @($all | Where-Object { $frontier -contains $_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId })
    $ids += $next; $frontier = $next
  }
  $ids | ForEach-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }
}
function New-Secret {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  -join ($bytes | ForEach-Object { $_.ToString('x2') })
}
function Get-RedisInfo { (& node loadtest/redis-info.mjs) | ConvertFrom-Json }

$root = Split-Path -Parent $PSScriptRoot
if (-not $OutRoot) { $OutRoot = Join-Path $root 'results\stage8' }
$out = Join-Path $OutRoot $Label
if (Test-Path $out) { throw "$out exists; pick a new label" }
New-Item -ItemType Directory -Force $out | Out-Null
$tsx = Join-Path $root 'node_modules\.bin\tsx.cmd'
$k6 = (Get-Command k6 -ErrorAction SilentlyContinue).Source
if (-not $k6) { $k6 = 'C:\Program Files\k6\k6.exe' }

# The PC as the run started: what else was using memory and CPU.
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$os = Get-CimInstance Win32_OperatingSystem
$busy = (Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 2 -MaxSamples 1).CounterSamples[0].CookedValue
[ordered]@{
  cpu = $cpu.Name.Trim(); cores = $cpu.NumberOfCores; logicalProcessors = $cpu.NumberOfLogicalProcessors
  ramGB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1); freeRamGBAtStart = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
  cpuBusyPercentBeforeStart = [math]::Round($busy, 1)
  os = $os.Caption; node = (& node --version); k6 = ((& $k6 version) -split "`n")[0]
  topProcessesByMemoryMB = @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 10 |
      ForEach-Object { "$($_.ProcessName) $([math]::Round($_.WorkingSet64 / 1MB))" })
  startedAt = (Get-Date).ToString('o')
} | ConvertTo-Json | Set-Content -Encoding utf8 "$out\machine.json"

# Throwaway secrets for this run only; k6 and the watchers sign with them.
$env:JWT_SECRET = New-Secret
Remove-Item Env:RAZORPAY_KEY_ID, Env:RAZORPAY_KEY_SECRET, Env:RAZORPAY_WEBHOOK_SECRET -ErrorAction SilentlyContinue
$payments = if ($Scenario -eq 'b' -and $Pay -eq 'on') { 'fake' } else { 'razorpay' }
$env:PAYMENTS = $payments
if ($payments -eq 'fake') { $env:RAZORPAY_WEBHOOK_SECRET = New-Secret }
$env:MONGO_URL = 'mongodb://127.0.0.1:27017/?replicaSet=rs0'
$env:MONGO_DB = 'seatsure_load'
$env:HOLD_SECONDS = "$HoldSeconds"
$env:PAY_WINDOW_SECONDS = "$PayWindowSeconds"
$env:LOG_LEVEL = 'info'
$env:PORT = '4000'
$env:API_WORKERS = "$Workers"
$env:REDIS_URL = 'redis://127.0.0.1:6379'
$prefix = "seatsure_load:${Label}:$(Get-Date -Format yyyyMMddHHmmss):"
$env:REDIS_PREFIX = $prefix
$env:ADMIT_PER_SECOND = "$AdmitPerSecond"
$env:RATE_LIMITS = 'on'
$env:TRUST_PROXY = 'loopback'
$env:LIVE_UPDATES = $Live
Remove-Item Env:PROFILE_OUT, Env:PROFILE_SECONDS -ErrorAction SilentlyContinue

Push-Location $root
$api = $null; $watch = $null
try {
  $seedArgs = @('scripts/seed.ts', '--reset', '--rush', '--coaches', "$Coaches")
  if ($OpensInS -gt 0) { $seedArgs += '--opens-in', "$OpensInS" }
  $journeyId = (& $tsx @seedArgs 2> "$out\seed.log") | Select-Object -Last 1
  if ($LASTEXITCODE -ne 0 -or -not $journeyId) { throw "seed failed, see $out\seed.log" }
  $seededAt = Get-Date

  $nodeArgs = @()
  if ($ProfileSeconds -gt 0) {
    $env:PROFILE_OUT = "$out\api"; $env:PROFILE_SECONDS = "$ProfileSeconds"
    $nodeArgs += '--import', './loadtest/cpu-profile.mjs'
  }
  $nodeArgs += '--import', 'tsx', 'api/src/server.ts'
  $api = Start-Process -FilePath node -ArgumentList $nodeArgs -NoNewWindow -PassThru `
    -RedirectStandardOutput "$out\api.full.log" -RedirectStandardError "$out\api-stderr.log"
  $up = $false
  foreach ($i in 1..60) {
    try { Invoke-RestMethod http://127.0.0.1:4000/api/health | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $up) { throw "API did not start, see $out\api-stderr.log" }
  Remove-Item Env:PROFILE_OUT, Env:PROFILE_SECONDS -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2 # cluster workers start after the first one answers

  if ($Watchers -gt 0) {
    $env:JOURNEY_ID = $journeyId; $env:WATCHERS = "$Watchers"; $env:OUT = "$out\watchers.json"
    $env:STOP_FILE = "$out\watchers.stop"; $env:READY_FILE = "$out\watchers-ready.json"; $env:API_LOG = "$out\api.full.log"
    $watch = Start-Process -FilePath node -ArgumentList 'loadtest/watchers.mjs' -NoNewWindow -PassThru `
      -RedirectStandardOutput "$out\watchers.log" -RedirectStandardError "$out\watchers-stderr.log"
    $null = $watch.Handle
    foreach ($i in 1..120) { if (Test-Path $env:READY_FILE) { break }; Start-Sleep -Milliseconds 500 }
    if (-not (Test-Path $env:READY_FILE)) { throw "watchers not ready, see $out\watchers-stderr.log" }
  }

  $apiProcs = @(Get-ApiTree $api.Id)
  foreach ($p in $apiProcs) { $null = $p.Handle }
  $mongod = Get-Process mongod* -ErrorAction SilentlyContinue | Select-Object -First 1
  $before = @{ mongod = $mongod.TotalProcessorTime.TotalSeconds }
  foreach ($p in $apiProcs) { $before[$p.Id] = $p.TotalProcessorTime.TotalSeconds }
  if ($watch) { $before.watchers = $watch.TotalProcessorTime.TotalSeconds }
  Get-RedisInfo | ConvertTo-Json | Set-Content -Encoding utf8 "$out\redis-before.json"
  & node loadtest/mongo-status.mjs | Set-Content -Encoding utf8 "$out\mongo-before.json"
  $redisBefore = Get-Content "$out\redis-before.json" | ConvertFrom-Json
  $started = Get-Date

  $common = @('-e', "JOURNEY_ID=$journeyId", '-e', "JWT_SECRET=$env:JWT_SECRET", '-e', "USERS=$Users", '-e', "ARRIVE_S=$ArriveS", '-e', "OUT=$out\k6-summary.json")
  if ($Scenario -eq 'q') {
    $k6Args = @('run', '--quiet') + $common + @('-e', "PRE_VUS=$PreVus", '-e', "MAX_VUS=$MaxVus", 'loadtest/scenario-q.js')
  }
  else {
    $k6Args = @('run', '--quiet') + $common + @('-e', "VUS=$Vus", '-e', "MAX_INFLIGHT=$MaxInflight", '-e', "MAX_WAIT_S=$MaxWaitS",
      '-e', "PAY=$Pay", '-e', "WAITLIST=$Waitlist", '-e', "PAY_WINDOW_S=$PayWindowSeconds", '-e', "WAITLIST_WAIT_S=$WaitlistWaitS")
    if ($payments -eq 'fake') { $k6Args += '-e', "WEBHOOK_SECRET=$env:RAZORPAY_WEBHOOK_SECRET" }
    $k6Args += 'loadtest/scenario-b.js'
  }
  $k6Proc = Start-Process -FilePath $k6 -ArgumentList $k6Args -NoNewWindow -PassThru `
    -RedirectStandardOutput "$out\k6-stdout.full.log" -RedirectStandardError "$out\k6-stderr.full.log"
  $null = $k6Proc.Handle
  # While k6 runs: its memory (unreadable once it exits) and the whole PC's CPU each second.
  $k6Peak = 0; $k6Cpu = 0; $pcBusy = @()
  while (-not $k6Proc.HasExited) {
    try { $k6Proc.Refresh(); $k6Peak = [math]::Max($k6Peak, $k6Proc.PeakWorkingSet64); $k6Cpu = $k6Proc.TotalProcessorTime.TotalSeconds } catch {}
    try { $pcBusy += [math]::Round((Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 1 -MaxSamples 1).CounterSamples[0].CookedValue) }
    catch { Start-Sleep -Seconds 1 }
  }
  try { $k6Cpu = $k6Proc.TotalProcessorTime.TotalSeconds } catch {}
  $wall = ((Get-Date) - $started).TotalSeconds

  $redisAfter = Get-RedisInfo
  & node loadtest/mongo-status.mjs | Set-Content -Encoding utf8 "$out\mongo-after.json"
  $redisAfter | ConvertTo-Json | Set-Content -Encoding utf8 "$out\redis-after.json"
  $mongod.Refresh()
  $perProcess = @(foreach ($p in $apiProcs) { $p.Refresh(); [math]::Round($p.TotalProcessorTime.TotalSeconds - $before[$p.Id], 1) })
  $watchCpu = $null
  if ($watch) {
    $watch.Refresh(); $watchCpu = [math]::Round($watch.TotalProcessorTime.TotalSeconds - $before.watchers, 1)
    New-Item -ItemType File "$out\watchers.stop" | Out-Null
    if (-not $watch.WaitForExit(120000)) { Write-Warning 'watchers did not finish in 2 minutes' }
  }
  [ordered]@{
    label = $Label; scenario = $Scenario; seats = $Coaches * 100; users = $Users; arriveS = $ArriveS; opensInS = $OpensInS; admitPerSecond = $AdmitPerSecond
    workers = $Workers; holdSeconds = $HoldSeconds; payWindowSeconds = $PayWindowSeconds; payments = $payments; pay = $Pay
    waitlist = $Waitlist; live = $Live; watchers = $Watchers; vus = $Vus; maxInflightPerVu = $MaxInflight; maxWaitS = $MaxWaitS
    profileSeconds = $ProfileSeconds; journeyId = $journeyId
    k6StartedSecondsAfterSeed = [math]::Round(($started - $seededAt).TotalSeconds, 1)
    wallSeconds = [math]::Round($wall, 1)
    apiCpuSeconds = [math]::Round(($perProcess | Measure-Object -Sum).Sum, 1)
    apiCpuSecondsPerProcess = $perProcess
    apiPeakWorkingSetMB = [math]::Round((($apiProcs | Measure-Object -Property PeakWorkingSet64 -Sum).Sum) / 1MB)
    mongodCpuSeconds = [math]::Round($mongod.TotalProcessorTime.TotalSeconds - $before.mongod, 1)
    mongodPeakWorkingSetMB = [math]::Round($mongod.PeakWorkingSet64 / 1MB)
    redisCpuSeconds = [math]::Round(($redisAfter.usedCpuSys + $redisAfter.usedCpuUser) - ($redisBefore.usedCpuSys + $redisBefore.usedCpuUser), 1)
    redisCommands = $redisAfter.totalCommandsProcessed - $redisBefore.totalCommandsProcessed
    k6CpuSeconds = [math]::Round($k6Cpu, 1)
    k6PeakWorkingSetMB = [math]::Round($k6Peak / 1MB)
    k6ExitCode = $k6Proc.ExitCode
    watchersCpuSeconds = $watchCpu
    pcCpuBusyPercentEachSecond = $pcBusy
  } | ConvertTo-Json | Set-Content -Encoding utf8 "$out\processes.json"

  if ($ProfileSeconds -gt 0) {
    # The profile is written PROFILE_SECONDS after the API started.
    foreach ($i in 1..240) { if (Get-ChildItem "$out\api-*-top.json" -ErrorAction SilentlyContinue) { break }; Start-Sleep -Milliseconds 500 }
  }

  # Through Set-Content: Windows PowerShell's ">" writes UTF-16.
  & $tsx scripts/verify.ts $journeyId --json 2> "$out\verify-stderr.log" | Set-Content -Encoding utf8 "$out\verify.json"
  $verifyExit = $LASTEXITCODE
  Set-Content -Encoding utf8 "$out\verify-exit-code.txt" "$verifyExit"
  Write-Output "verify exit code: $verifyExit"
  Get-Content "$out\k6-stdout.full.log" -Tail 400 | Set-Content -Encoding utf8 "$out\k6-tail.log"
}
finally {
  if ($api -and -not $api.HasExited) {
    foreach ($p in @(Get-ApiTree $api.Id)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  }
  if ($watch -and -not $watch.HasExited) { Stop-Process -Id $watch.Id -Force -ErrorAction SilentlyContinue }
  if (Test-Path "$out\api.full.log") { & node loadtest/log-summary.mjs "$out\api.full.log" "$out\api-log-summary.json" }
  & node loadtest/redis-info.mjs --clean $prefix | Set-Content -Encoding utf8 "$out\redis-clean.json"
  Pop-Location
}
Write-Output "done: $out"
