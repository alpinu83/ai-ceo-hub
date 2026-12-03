<#
  CEO Hub -> Aside watcher
  - Checks the CEO Office outsourcing queue every minute (plain HTTP, no AI cost).
  - Bandwidth (Render 5GB/month): gzip replies + ETag/If-None-Match (unchanged queue = empty 304 reply, last reply reused).
  - When a request assigned to Aside is open, starts an Aside CLI task right away.
  - The Aside task follows the existing routine instructions (pdhjTu9y7wp80X31):
    claim -> work -> submit, or need-ceo when the CEO's hand is required.
  - All work goes into ONE Aside chat (aside session resume <id>) instead of a new chat each time.
    The chat id is saved in session.txt (default lAeDZ97QaZUdvYw9). A new chat is started ONLY when that chat no longer exists
(the CLI exit code is not trusted: on 12/1 it was non-zero even after the resumed chat finished the work).

  Usage (PowerShell):
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-watcher.ps1 -Install     # one-time setup + auto start at login
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-watcher.ps1 -Once        # single check (test)
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-watcher.ps1 -Status      # show recent log
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-watcher.ps1 -Uninstall   # stop + remove auto start
    add -ResetKey to enter the CEO Office key again
    add -SessionId <id> to pin the Aside chat to continue (e.g. with -Install)
    add -NewSession to forget the saved chat and start a fresh one next time
#>
param(
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$Once,
  [switch]$Status,
  [switch]$ResetKey,
  [string]$SessionId = '',
  [switch]$NewSession,
  [int]$IntervalSec = 60,
  [int]$RetryCooldownMin = 20,
  [int]$TaskTimeoutMin = 90
)

$ErrorActionPreference = 'Stop'
$Hub       = 'https://ai-ceo-hub.onrender.com'
$Worker    = 'aside'
$RoutineId = 'pdhjTu9y7wp80X31'
$AppDir    = Join-Path $env:LOCALAPPDATA 'CeoHubWatcher'
$KeyFile   = Join-Path $AppDir 'key.xml'
$LogFile   = Join-Path $AppDir 'watcher.log'
$SessionFile = Join-Path $AppDir 'session.txt'
$Target    = Join-Path $AppDir 'ceo-hub-watcher.ps1'
$Startup   = [Environment]::GetFolderPath('Startup')
$Shortcut  = Join-Path $Startup 'CEO Hub Watcher.lnk'
$PsExe     = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'

New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

function Write-Log([string]$msg) {
  if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 1MB)) {
    Move-Item $LogFile "$LogFile.old" -Force
  }
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
  Write-Host $line
}

function Get-CeoKey([bool]$AllowPrompt) {
  if ($ResetKey -and (Test-Path $KeyFile)) { Remove-Item $KeyFile -Force }
  if (-not (Test-Path $KeyFile)) {
    if (-not $AllowPrompt) { throw "No saved CEO Office key. Run with -Install first." }
    $sec = Read-Host 'Paste the CEO Office admin key (hidden)' -AsSecureString
    $sec | Export-Clixml -Path $KeyFile   # encrypted with Windows DPAPI, readable only by this user on this PC
  }
  $sec = Import-Clixml -Path $KeyFile
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

function Find-AsideCli {
  # Do NOT use plain "aside": Aside.exe (the browser) is also on PATH and may win.
  $dir = Join-Path $env:LOCALAPPDATA 'Aside\CLI\current'
  foreach ($n in 'aside.exe', 'aside.cmd', 'aside.bat', 'aside.ps1') {
    $p = Join-Path $dir $n
    if (Test-Path $p) { return $p }
  }
  $c = Get-Command aside -All -ErrorAction SilentlyContinue |
       Where-Object { $_.Source -and $_.Source -notlike '*\Aside\Application\*' } |
       Select-Object -First 1
  if ($c) { return $c.Source }
  throw "Aside CLI not found in $dir"
}

function Get-SavedSession {
  if (Test-Path $SessionFile) { return ((Get-Content $SessionFile -Raw) -replace '\s', '') }
  return ''
}

function Set-SavedSession([string]$id) {
  if ($id) { Set-Content -Path $SessionFile -Value $id -Encoding ASCII } elseif (Test-Path $SessionFile) { Remove-Item $SessionFile -Force }
}

function Find-SessionIdInOutput([string]$path) {
  if (-not (Test-Path $path)) { return '' }
  $text = Get-Content $path -Raw -ErrorAction SilentlyContinue
  if (-not $text) { return '' }
  $m = [regex]::Match($text, '(?i)session[^A-Za-z0-9]{1,24}([A-Za-z0-9]{16})(?![A-Za-z0-9])')
  if ($m.Success) { return $m.Groups[1].Value }
  return ''
}

# Last reply of the queue check (ETag + parsed JSON): an unchanged queue comes back as an empty 304 and this copy is reused
$script:QueueEtag = ''
$script:QueueData = $null

function Get-OpenRequests([string]$key) {
  # HttpWebRequest instead of Invoke-RestMethod: gzip + ETag, and explicit UTF-8 decoding (PS 5.1)
  $req = [System.Net.HttpWebRequest]::Create("$Hub/api/outsourcing?worker=$Worker")
  $req.Method = 'GET'
  $req.Timeout = 120000
  $req.ReadWriteTimeout = 120000
  $req.Accept = 'application/json'
  $req.UserAgent = 'ceo-hub-watcher-aside'
  $req.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
  $req.Headers.Add('x-ceo-key', $key)
  if ($script:QueueEtag -and ($null -ne $script:QueueData)) { $req.Headers.Add('If-None-Match', $script:QueueEtag) }
  $r = $null
  try {
    $res = $req.GetResponse()
    try {
      $rd = New-Object System.IO.StreamReader($res.GetResponseStream(), [System.Text.Encoding]::UTF8)
      try { $r = $rd.ReadToEnd() | ConvertFrom-Json } finally { $rd.Dispose() }
      $script:QueueEtag = [string]$res.Headers['ETag']
      $script:QueueData = $r
    } finally { $res.Close() }
  } catch [System.Net.WebException] {
    $wr = $_.Exception.Response
    if ($wr -and ([int]$wr.StatusCode -eq 304) -and ($null -ne $script:QueueData)) {
      # .NET Framework raises 304 Not Modified as a WebException: nothing changed since the last check
      try { $wr.Close() } catch { }
      $r = $script:QueueData
    } else {
      # rethrow the WebException itself so -Install can still read .Response.StatusCode (401/403 = wrong key)
      throw $_.Exception
    }
  }
  @($r.requests | Where-Object { $_.status -eq 'open' })
}

function Invoke-AsideCli([string]$cli, [string]$cliArgs, [string]$tag) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $out = Join-Path $AppDir "task-$stamp-$tag.out.log"
  $err = Join-Path $AppDir "task-$stamp-$tag.err.log"
  if ($cli -like '*.ps1') {
    $file = $PsExe
    $argStr = "-NoProfile -ExecutionPolicy Bypass -File `"$cli`" $cliArgs"
  } else {
    $file = $cli
    $argStr = $cliArgs
  }
  $p = Start-Process -FilePath $file -ArgumentList $argStr -PassThru -NoNewWindow `
         -RedirectStandardOutput $out -RedirectStandardError $err
  if (-not $p.WaitForExit($TaskTimeoutMin * 60 * 1000)) {
    Write-Log "Aside task timed out after $TaskTimeoutMin min, stopping it (pid $($p.Id))"
    & taskkill.exe /PID $p.Id /T /F | Out-Null
    return @{ ExitCode = -1; Out = $out; Err = $err }
  }
  return @{ ExitCode = $p.ExitCode; Out = $out; Err = $err }
}

# The Aside CLI can exit non-zero even after the resumed chat finished the work (seen 12/1: resume ran the task,
# then exit != 0 made this script start a NEW chat that did the same work again). So the exit code is not trusted:
# a new chat is started only when the saved chat really does not exist anymore.
$DefaultSessionId = 'lAeDZ97QaZUdvYw9'
$ChatGoneRe = '(?i)(not found|no such session|does not exist|unknown session|invalid session|session .{0,20}deleted|archived)'

function Read-CliText($r) {
  $t = ''
  foreach ($p in @($r.Out, $r.Err)) { if ($p -and (Test-Path $p)) { $t += [string](Get-Content $p -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) + "`n" } }
  return $t
}

function Start-AsideTask([string]$cli, [string]$ids) {
  $prompt = "CEO Office collaboration queue has new work for Aside ($ids). " +
            "In the REPL, read aside.routines.get('$RoutineId').prompt and follow those instructions exactly, right now. " +
            "Final answer in Korean."
  $sid = Get-SavedSession
  if (-not $sid) { $sid = $DefaultSessionId; Set-SavedSession $sid }
  $r = Invoke-AsideCli $cli "session resume $sid `"$prompt`"" 'resume'
  if ($r.ExitCode -eq 0) {
    Write-Log "Aside chat $sid continued (exit 0)."
    return
  }
  $text = Read-CliText $r
  $gone = [System.Text.RegularExpressions.Regex]::IsMatch($text, $ChatGoneRe)
  if (-not $gone) {
    # double check with inspect: if the chat exists, keep using it (no new chat, no duplicate work)
    $ins = Invoke-AsideCli $cli "session inspect $sid" 'inspect'
    $insText = Read-CliText $ins
    $gone = ($ins.ExitCode -ne 0) -and [System.Text.RegularExpressions.Regex]::IsMatch($insText, $ChatGoneRe)
  }
  if (-not $gone) {
    Write-Log "Aside chat ${sid}: resume exit $($r.ExitCode), but the chat exists -> kept the same chat (no new chat). If the request is still open it is retried after $RetryCooldownMin min."
    return
  }
  Write-Log "Aside chat $sid no longer exists -> starting a new chat."
  Set-SavedSession ''
  $r = Invoke-AsideCli $cli "`"$prompt`"" 'new'
  $newId = Find-SessionIdInOutput $r.Out
  if (-not $newId) { $newId = Find-SessionIdInOutput $r.Err }
  if ($newId) {
    Set-SavedSession $newId
    Write-Log "New Aside chat $newId saved for next time (exit $($r.ExitCode))."
  } else {
    Write-Log "Aside task finished (exit $($r.ExitCode)) but no chat id found in output; next work tries the default chat $DefaultSessionId."
  }
}

$script:lastLaunch = @{}

function Invoke-Check([string]$key, [string]$cli) {
  $open = Get-OpenRequests $key
  $now = Get-Date
  $due = @($open | Where-Object {
    -not $script:lastLaunch.ContainsKey($_.id) -or
    ($now - $script:lastLaunch[$_.id]).TotalMinutes -ge $RetryCooldownMin
  })
  if ($due.Count -eq 0) { return $false }
  $ids = ($due | ForEach-Object { $_.id }) -join ', '
  foreach ($d in $due) { $script:lastLaunch[$d.id] = $now }
  Write-Log "Open for Aside: $ids -> starting Aside task"
  Start-AsideTask $cli $ids
  return $true
}

# ---------- commands ----------

if ($Status) {
  $running = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
             Where-Object { $_.CommandLine -like '*ceo-hub-watcher.ps1*' -and $_.ProcessId -ne $PID }
  Write-Host ("Watcher running: " + [bool]$running)
  Write-Host ("Auto start: " + (Test-Path $Shortcut))
  $savedChat = Get-SavedSession
  if (-not $savedChat) { $savedChat = '(new chat on next work)' }
  Write-Host ("Aside chat: " + $savedChat)
  if (Test-Path $LogFile) { Get-Content $LogFile -Tail 20 }
  exit 0
}

if ($Uninstall) {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*ceo-hub-watcher.ps1*' -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  if (Test-Path $Shortcut) { Remove-Item $Shortcut -Force }
  Write-Host "Watcher stopped and auto start removed. (Saved key and logs stay in $AppDir)"
  exit 0
}

if ($NewSession) { Set-SavedSession ''; Write-Host 'Saved Aside chat forgotten. The next work starts a new chat.' }
if ($SessionId) { Set-SavedSession $SessionId.Trim(); Write-Host "Aside chat pinned: $($SessionId.Trim())" }

if ($Install) {
  # stop the running watcher so the new version takes over
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*ceo-hub-watcher.ps1*' -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($PSCommandPath -ne $Target) { Copy-Item $PSCommandPath $Target -Force }
  $key = Get-CeoKey $true
  try {
    [void](Get-OpenRequests $key)
    Write-Host "CEO Office key OK."
  } catch {
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch {}
    if ($code -eq 401 -or $code -eq 403) {
      # only a wrong key is removed; server down / suspended keeps the key
      Remove-Item $KeyFile -Force -ErrorAction SilentlyContinue
      throw "CEO Office rejected the key (HTTP $code). Run -Install again and paste the correct key."
    }
    Write-Host "CEO Office is not reachable right now (HTTP $code). Installing anyway; the watcher retries automatically when the server is back." -ForegroundColor Yellow
  }
  $cli = Find-AsideCli
  Write-Host "Aside CLI: $cli"

  $argLine = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Target`""
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut($Shortcut)
  $s.TargetPath = $PsExe
  $s.Arguments = $argLine
  $s.WorkingDirectory = $AppDir
  $s.WindowStyle = 7
  $s.Save()

  Start-Process -FilePath $PsExe -ArgumentList $argLine -WindowStyle Hidden
  Write-Host "Installed. Running in background now and at every Windows login."
  Write-Host "Log: $LogFile"
  exit 0
}

# ---------- run ----------

$key = Get-CeoKey ($Once.IsPresent)
$cli = Find-AsideCli

if ($Once) {
  $ran = Invoke-Check $key $cli
  if (-not $ran) { Write-Log "No open request for Aside right now." }
  exit 0
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\CeoHubWatcher')
if (-not $mutex.WaitOne(0)) { Write-Host 'Watcher is already running.'; exit 0 }

Write-Log "Watcher started (every $IntervalSec s). CLI: $cli"
$fail = 0
while ($true) {
  try {
    [void](Invoke-Check $key $cli)
    $fail = 0
    Start-Sleep -Seconds $IntervalSec
  } catch {
    $fail++
    Write-Log "Check failed ($fail): $($_.Exception.Message)"
    Start-Sleep -Seconds ([Math]::Min(600, $IntervalSec * [Math]::Pow(2, [Math]::Min($fail, 4))))
  }
}

