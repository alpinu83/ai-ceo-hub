#Requires -Version 5.1
<#
  CEO Hub <- Local AI usage reporter (Aside / Claude, AGY / Antigravity, plus a manual/hook one-shot for any worker)
  - Official usage first (same numbers the apps show; only % and reset times are sent):
      a) Claude 5h / weekly: api.anthropic.com/api/oauth/usage with the Claude Code login token of this PC
         (the token is read locally for that one request; never logged, printed or sent to CEO Hub)
      b) AGY 5h / weekly: local Antigravity language server (127.0.0.1) GetUserStatus model quota
  - Fallback for Aside when (a) is unavailable: local evidence on this PC (no AI calls, no browser):
      1) Claude Code local session logs (%USERPROFILE%\.claude\projects\**\*.jsonl or CLAUDE_CONFIG_DIR):
         token usage per assistant message -> current 5-hour block and its reset time,
         "usage limit reached" / rate_limit_error lines -> limited=true (+ reset time when the text has one)
      2) Aside watcher task logs (%LOCALAPPDATA%\CeoHubWatcher\task-*.log):
         Claude usage-limit / 429 phrases written by the Aside CLI -> limited=true
  - Posts POST /api/ops/usage-snapshot { worker:'aside', limited, resetAt, remainingPercent?, note }
    only when the state changes (or every HeartbeatMinutes while a 5h block is active).
  - remainingPercent is sent ONLY when config.json has claudeTokenBudget5h > 0 (your own budget).
    Claude has no official local "remaining %" value, so it is never guessed otherwise.
  - Auth (never printed or logged): own DPAPI MCP token -> AGY watcher MCP token -> Aside watcher CEO key.
  - Manual / hook one-shot: -Worker aside|agy|gemini_app [-Limited] [-ResetAt ISO] [-RemainingPercent N] [-Note text] [-Clear]

  Usage (Windows PowerShell 5.1):
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-usage-reporter.ps1 -Install    # copy + auto start at login (every 5 min)
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-usage-reporter.ps1 -DryRun     # collect only, print, send nothing
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-usage-reporter.ps1 -Once       # collect + send once
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-usage-reporter.ps1 -Status     # running? + last log lines
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-usage-reporter.ps1 -Diagnose   # check official sources (no secrets printed, nothing sent)
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-usage-reporter.ps1 -Uninstall  # stop + remove auto start
    powershell -ExecutionPolicy Bypass -File .\ceo-hub-usage-reporter.ps1 -Worker aside -Limited -ResetAt 2026-11-28T15:00:00+09:00
#>
param(
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$Status,
  [switch]$Once,
  [switch]$DryRun,
  [switch]$ResetToken,
  [int]$IntervalMinutes = 5,
  [int]$HeartbeatMinutes = 60,
  [string]$Worker = '',
  [switch]$Limited,
  [string]$ResetAt = '',
  [int]$RemainingPercent = -1,
  [string]$Note = '',
  [switch]$Clear,
  [switch]$Diagnose
)

$ErrorActionPreference = 'Stop'

$BaseDir       = Join-Path $env:LOCALAPPDATA 'CeoHubUsageReporter'
$OwnTokenFile  = Join-Path $BaseDir 'mcp-token.dpapi'
$AgyTokenFile  = Join-Path $env:LOCALAPPDATA 'CeoHubAgyWatcher\mcp-token.dpapi'
$AsideKeyFile  = Join-Path $env:LOCALAPPDATA 'CeoHubWatcher\key.xml'
$AsideTaskDir  = Join-Path $env:LOCALAPPDATA 'CeoHubWatcher'
$ConfigFile    = Join-Path $BaseDir 'config.json'
$StateFile     = Join-Path $BaseDir 'reporter-state.json'
$LogFile       = Join-Path $BaseDir 'reporter.log'
$Target        = Join-Path $BaseDir 'ceo-hub-usage-reporter.ps1'
$StartupDir    = [Environment]::GetFolderPath('Startup')
if (-not $StartupDir -and $env:APPDATA) { $StartupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup' }
$StartupVbs    = ''
if ($StartupDir) { $StartupVbs = Join-Path $StartupDir 'CeoHubUsageReporter.vbs' }

if (-not (Test-Path $BaseDir)) { New-Item -ItemType Directory -Path $BaseDir -Force | Out-Null }
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

# Korean text is kept as \uXXXX escapes so this file stays pure ASCII (PS 5.1 reads BOM-less files as ANSI)
function K([string]$Escaped) { return [System.Text.RegularExpressions.Regex]::Unescape($Escaped) }

function Write-Log([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message
  try {
    if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 1MB)) { Move-Item -Path $LogFile -Destination "$LogFile.bak" -Force }
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
  } catch { }
  if ($Once -or $DryRun -or $Worker -or $Install) { Write-Host $line }
}

function Load-Config {
  $cfg = [PSCustomObject]@{
    hubBaseUrl          = 'https://ai-ceo-hub.onrender.com'
    claudeTokenBudget5h = 0
    claudeLogDirs       = @()
    asideTaskLogDir     = $AsideTaskDir
  }
  if (Test-Path $ConfigFile) {
    try {
      $loaded = Get-Content -Path $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($loaded.hubBaseUrl) { $cfg.hubBaseUrl = [string]$loaded.hubBaseUrl }
      if ($loaded.claudeTokenBudget5h) { $cfg.claudeTokenBudget5h = [double]$loaded.claudeTokenBudget5h }
      if ($loaded.claudeLogDirs) { $cfg.claudeLogDirs = @($loaded.claudeLogDirs | ForEach-Object { [string]$_ }) }
      if ($loaded.asideTaskLogDir) { $cfg.asideTaskLogDir = [string]$loaded.asideTaskLogDir }
    } catch { }
  }
  return $cfg
}

function Read-DpapiText([string]$Path) {
  $enc = (Get-Content -Path $Path -Raw -Encoding UTF8).Trim()
  $secure = ConvertTo-SecureString $enc
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

# Returns @{ Header; Value; Source } -- the secret value is never written to the log or console
function Get-HubAuth([bool]$AllowPrompt) {
  if ($ResetToken -and (Test-Path $OwnTokenFile)) { Remove-Item $OwnTokenFile -Force }
  if (Test-Path $OwnTokenFile) { return @{ Header = 'Authorization'; Value = ('Bearer ' + (Read-DpapiText $OwnTokenFile)); Source = 'reporter MCP token' } }
  if (Test-Path $AgyTokenFile) { return @{ Header = 'Authorization'; Value = ('Bearer ' + (Read-DpapiText $AgyTokenFile)); Source = 'AGY watcher MCP token' } }
  if (Test-Path $AsideKeyFile) {
    $sec = Import-Clixml -Path $AsideKeyFile
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
    return @{ Header = 'x-ceo-key'; Value = $plain; Source = 'Aside watcher CEO key' }
  }
  if (-not $AllowPrompt) { throw 'No saved token. Run with -Install first (or install the AGY / Aside watcher).' }
  $secToken = Read-Host 'CEO Office MCP token (hidden, saved with Windows DPAPI)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secToken)
  try { $plainToken = ([Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)).Trim() -replace '^Bearer\s+', '' } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if ([string]::IsNullOrWhiteSpace($plainToken)) { throw 'MCP token is empty.' }
  Set-Content -Path $OwnTokenFile -Value (ConvertFrom-SecureString (ConvertTo-SecureString $plainToken -AsPlainText -Force)) -Encoding UTF8
  return @{ Header = 'Authorization'; Value = ('Bearer ' + $plainToken); Source = 'reporter MCP token' }
}

function Send-UsageSnapshot([hashtable]$Auth, [string]$BaseUrl, [hashtable]$Body) {
  $json = $Body | ConvertTo-Json -Compress -Depth 4
  $req = [System.Net.HttpWebRequest]::Create("$($BaseUrl.TrimEnd('/'))/api/ops/usage-snapshot")
  $req.Method = 'POST'
  $req.Timeout = 20000
  $req.ReadWriteTimeout = 20000
  # gzip/deflate: the hub reply is compressed on the wire (Render bandwidth); .NET decompresses transparently
  $req.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
  $req.UserAgent = 'ceo-hub-usage-reporter'
  $req.Accept = 'application/json'
  $req.ContentType = 'application/json; charset=utf-8'
  $req.Headers.Add($Auth.Header, $Auth.Value)
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $req.ContentLength = $bytes.Length
  $s = $req.GetRequestStream()
  try { $s.Write($bytes, 0, $bytes.Length) } finally { $s.Dispose() }
  try {
    $res = $req.GetResponse()
    $code = [int]$res.StatusCode
    $res.Close()
    return [PSCustomObject]@{ Ok = $true; Status = $code; Error = '' }
  } catch [System.Net.WebException] {
    $code = 0
    $msg = $_.Exception.Message
    if ($_.Exception.Response) {
      $code = [int]$_.Exception.Response.StatusCode
      try {
        $rd = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream(), [System.Text.Encoding]::UTF8)
        try { $raw = $rd.ReadToEnd(); $o = $raw | ConvertFrom-Json; if ($o.error) { $msg = [string]$o.error } } finally { $rd.Dispose() }
      } catch { }
    }
    return [PSCustomObject]@{ Ok = $false; Status = $code; Error = $msg }
  }
}

# ---------- local evidence ----------

function Read-SharedLines([string]$Path) {
  # FileShare.ReadWrite: never block the app that is still writing the log
  $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  try {
    $rd = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
    try { return ($rd.ReadToEnd() -split "\r?\n") } finally { $rd.Dispose() }
  } finally { $fs.Dispose() }
}

function Resolve-ResetFromText([string]$Text, [DateTime]$SeenAtUtc) {
  # 1) Older Claude Code format: "Claude AI usage limit reached|1764310800"
  $m = [System.Text.RegularExpressions.Regex]::Match($Text, 'limit reached\|(\d{10})')
  if ($m.Success) { return [DateTimeOffset]::FromUnixTimeSeconds([int64]$m.Groups[1].Value).UtcDateTime }
  # 2) "resets 3pm" / "resets 3:30 pm" / "resets 15:00" (PC local time, next occurrence after the message)
  $m = [System.Text.RegularExpressions.Regex]::Match($Text, '(?i)resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?')
  if ($m.Success) {
    $h = [int]$m.Groups[1].Value
    $mi = 0
    if ($m.Groups[2].Success) { $mi = [int]$m.Groups[2].Value }
    if ($m.Groups[3].Success) {
      $ap = $m.Groups[3].Value.ToLower()
      if ($ap -eq 'pm' -and $h -lt 12) { $h += 12 }
      if ($ap -eq 'am' -and $h -eq 12) { $h = 0 }
    }
    if ($h -le 23 -and $mi -le 59) {
      $seenLocal = $SeenAtUtc.ToLocalTime()
      $cand = New-Object DateTime($seenLocal.Year, $seenLocal.Month, $seenLocal.Day, $h, $mi, 0, [DateTimeKind]::Local)
      if ($cand -le $seenLocal) { $cand = $cand.AddDays(1) }
      return $cand.ToUniversalTime()
    }
  }
  return $null
}

$ClaudeLimitRe = '(?i)(usage limit reached|limit reached\|\d{10}|hit your (usage )?limit|5-hour limit|weekly limit reached|rate_limit_error)'

function Get-ClaudeLogDirs([object]$Cfg) {
  $dirs = New-Object System.Collections.Generic.List[string]
  foreach ($d in @($Cfg.claudeLogDirs)) { if ($d) { $dirs.Add([string]$d) } }
  if ($env:CLAUDE_CONFIG_DIR) {
    foreach ($d in ($env:CLAUDE_CONFIG_DIR -split ',')) { if ($d.Trim()) { $dirs.Add((Join-Path $d.Trim() 'projects')) } }
  }
  $dirs.Add((Join-Path $env:USERPROFILE '.claude\projects'))
  $dirs.Add((Join-Path $env:USERPROFILE '.config\claude\projects'))
  return @($dirs | Select-Object -Unique | Where-Object { Test-Path $_ })
}

function Get-ClaudeUsage([object]$Cfg, [DateTime]$NowUtc) {
  $result = [PSCustomObject]@{ Found = $false; Files = 0; BlockStart = $null; ResetAt = $null; Tokens = 0; Messages = 0; LimitedAt = $null; LimitResetAt = $null }
  $since = $NowUtc.AddHours(-12)
  $entries = New-Object System.Collections.Generic.List[object]
  $seenReq = @{}
  foreach ($dir in (Get-ClaudeLogDirs $Cfg)) {
    $files = @(Get-ChildItem -Path $dir -Filter '*.jsonl' -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTimeUtc -ge $since })
    foreach ($f in $files) {
      $result.Files++
      $lines = @()
      try { $lines = Read-SharedLines $f.FullName } catch { continue }
      foreach ($ln in $lines) {
        if ($ln.Length -lt 20) { continue }
        $hasUsage = $ln.Contains('"usage"')
        $hasLimit = [System.Text.RegularExpressions.Regex]::IsMatch($ln, $ClaudeLimitRe)
        if (-not $hasUsage -and -not $hasLimit) { continue }
        $o = $null
        try { $o = $ln | ConvertFrom-Json } catch { continue }
        if (-not $o -or -not $o.timestamp) { continue }
        $t = [DateTime]::MinValue
        if (-not [DateTime]::TryParse([string]$o.timestamp, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$t)) { continue }
        if ($t -lt $since) { continue }
        if ($hasLimit) {
          if ((-not $result.LimitedAt) -or ($t -gt $result.LimitedAt)) {
            $result.LimitedAt = $t
            $result.LimitResetAt = Resolve-ResetFromText -Text $ln -SeenAtUtc $t
          }
        }
        if ($hasUsage -and $o.message -and $o.message.usage) {
          # The same API response can be logged on several lines: count it once per requestId / message id
          $rid = ''
          if ($o.requestId) { $rid = [string]$o.requestId } elseif ($o.message.id) { $rid = [string]$o.message.id }
          if ($rid) {
            if ($seenReq.ContainsKey($rid)) { continue }
            $seenReq[$rid] = $true
          }
          $u = $o.message.usage
          $tok = 0
          foreach ($k in @('input_tokens', 'output_tokens', 'cache_creation_input_tokens')) { if ($u.$k) { $tok += [double]$u.$k } }
          $entries.Add([PSCustomObject]@{ T = $t; Tokens = $tok })
        }
      }
    }
  }
  if ($entries.Count -eq 0 -and -not $result.LimitedAt) { return $result }
  $result.Found = $true
  # 5-hour blocks: a block starts at the hour of the first message after the previous block ended
  $blockStart = $null
  foreach ($e in ($entries | Sort-Object T)) {
    if ((-not $blockStart) -or ($e.T -ge $blockStart.AddHours(5))) {
      $blockStart = New-Object DateTime($e.T.Year, $e.T.Month, $e.T.Day, $e.T.Hour, 0, 0, [DateTimeKind]::Utc)
    }
  }
  if ($blockStart -and ($NowUtc -lt $blockStart.AddHours(5))) {
    $result.BlockStart = $blockStart
    $result.ResetAt = $blockStart.AddHours(5)
    foreach ($e in $entries) { if ($e.T -ge $blockStart) { $result.Tokens += $e.Tokens; $result.Messages++ } }
  }
  return $result
}

# GitHub "API rate limit exceeded" text is deliberately NOT matched (Aside tasks often mention it)
$AsideCliLimitRe = '(?i)(usage limit reached|limit reached\|\d{10}|hit your (usage )?limit|5-hour limit|weekly limit reached|rate_limit_error|claude.{0,40}\b429\b|\b429\b.{0,40}(anthropic|claude))'

function Get-AsideTaskLogLimit([object]$Cfg, [DateTime]$NowUtc) {
  $hit = $null
  if (-not $Cfg.asideTaskLogDir -or -not (Test-Path $Cfg.asideTaskLogDir)) { return $null }
  $files = @(Get-ChildItem -Path $Cfg.asideTaskLogDir -Filter 'task-*.log' -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTimeUtc -ge $NowUtc.AddHours(-6) } | Sort-Object LastWriteTimeUtc)
  foreach ($f in $files) {
    $lines = @()
    try { $lines = @(Read-SharedLines $f.FullName) } catch { continue }
    $tail = $lines
    if ($lines.Count -gt 200) { $tail = $lines[($lines.Count - 200)..($lines.Count - 1)] }
    foreach ($ln in $tail) {
      if ([System.Text.RegularExpressions.Regex]::IsMatch($ln, $AsideCliLimitRe)) {
        $hit = [PSCustomObject]@{ At = $f.LastWriteTimeUtc; ResetAt = (Resolve-ResetFromText -Text $ln -SeenAtUtc $f.LastWriteTimeUtc); File = $f.Name }
      }
    }
  }
  return $hit
}

function Load-State {
  if (Test-Path $StateFile) { try { return (Get-Content -Path $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { } }
  return [PSCustomObject]@{ lastKey = ''; lastSentAt = ''; limited = $false }
}

function Save-State([string]$Key, [bool]$IsLimited) {
  $o = @{ lastKey = $Key; lastSentAt = [DateTime]::UtcNow.ToString('o'); limited = $IsLimited }
  Set-Content -Path $StateFile -Value ($o | ConvertTo-Json) -Encoding UTF8
}

function Build-AsideSnapshot([object]$Cfg) {
  $nowUtc = [DateTime]::UtcNow
  $cu = Get-ClaudeUsage -Cfg $Cfg -NowUtc $nowUtc
  $tl = Get-AsideTaskLogLimit -Cfg $Cfg -NowUtc $nowUtc

  # Limit evidence (newest wins). It stays active until its reset time, or 5h after it was seen when no reset time is known.
  $limAt = $null; $limReset = $null; $limSrc = ''
  if ($cu.LimitedAt) { $limAt = $cu.LimitedAt; $limReset = $cu.LimitResetAt; $limSrc = 'Claude Code log' }
  if ($tl -and ((-not $limAt) -or ($tl.At -gt $limAt))) { $limAt = $tl.At; $limReset = $tl.ResetAt; $limSrc = "Aside task log $($tl.File)" }
  $isLimited = $false
  if ($limAt) {
    $until = $limAt.AddHours(5)
    if ($limReset) { $until = $limReset }
    # a new 5h block that started after the limit message means the limit already lifted
    $usedAfter = ($cu.BlockStart -ne $null) -and ($cu.Messages -gt 0) -and ($cu.BlockStart -gt $limAt)
    if (($nowUtc -lt $until) -and (-not $usedAfter)) { $isLimited = $true }
  }

  $body = @{ worker = 'aside'; by = 'usage-reporter' }
  if ($isLimited) {
    $body.limited = $true
    if ($limReset) { $body.resetAt = $limReset.ToString('o') }
    $body.note = (K '\ud55c\ub3c4 \ub3c4\ub2ec \uac10\uc9c0') + " ($limSrc)"
  } elseif ($cu.ResetAt) {
    $body.limited = $false
    $body.resetAt = $cu.ResetAt.ToString('o')
    $tokK = [Math]::Round($cu.Tokens / 1000)
    $body.note = (K 'Claude Code \ub85c\uceec \uae30\ub85d: \uc774\ubc88 5\uc2dc\uac04 \ube14\ub85d \uba54\uc2dc\uc9c0 ') + $cu.Messages + ', ' + (K '\ud1a0\ud070 \uc57d ') + $tokK + 'k'
    if ($Cfg.claudeTokenBudget5h -gt 0) {
      $pct = [Math]::Max(0, [Math]::Min(100, [Math]::Round(100 - ($cu.Tokens / $Cfg.claudeTokenBudget5h) * 100)))
      $body.remainingPercent = $pct
      $body.note += ' / ' + (K '\ub0a8\uc740 %\ub294 config \uc608\uc0b0 \uae30\uc900 \ucd94\uc815')
    }
  } else {
    return [PSCustomObject]@{ Body = $null; Usage = $cu; TaskLog = $tl; Reason = 'no active 5h block and no limit evidence (nothing to report)' }
  }
  return [PSCustomObject]@{ Body = $body; Usage = $cu; TaskLog = $tl; Reason = '' }
}

function Get-SnapshotKey([hashtable]$Body) {
  $r = ''
  if ($Body.resetAt) { $r = ([DateTime]::Parse([string]$Body.resetAt)).ToUniversalTime().ToString('yyyyMMddHHmm') }
  $p = ''
  if ($Body.ContainsKey('remainingPercent')) { $p = [string]([Math]::Floor([double]$Body.remainingPercent / 5) * 5) }
  return "$($Body.limited)|$r|$p"
}

function Invoke-ReportCycle([object]$Cfg, [object]$Auth, [bool]$Force) {
  # Official usage first (Claude 5h/weekly, AGY 5h/weekly). When Claude official works, the local-log estimate for Aside is skipped.
  if (Invoke-OfficialCycle -Cfg $Cfg -Auth $Auth -Force $Force) { return }
  $snap = Build-AsideSnapshot -Cfg $Cfg
  $state = Load-State
  if (-not $snap.Body) {
    if ($state.limited -eq $true) {
      # Clear the limit we reported earlier once the evidence is gone (reset time passed)
      $clearBody = @{ worker = 'aside'; by = 'usage-reporter'; limited = $false; note = (K '\ud55c\ub3c4 \ub9ac\uc14b \uc2dc\uac01 \uc9c0\ub0a8 (\ub85c\uceec \uae30\ub85d \uae30\uc900)') }
      $snap = [PSCustomObject]@{ Body = $clearBody; Usage = $snap.Usage; TaskLog = $snap.TaskLog; Reason = '' }
    } else {
      Write-Log "aside: $($snap.Reason) (claude files=$($snap.Usage.Files))"
      return
    }
  }
  $key = Get-SnapshotKey $snap.Body
  $due = $Force -or ($key -ne [string]$state.lastKey)
  if ((-not $due) -and $state.lastSentAt) {
    $last = [DateTime]::Parse([string]$state.lastSentAt).ToUniversalTime()
    if (([DateTime]::UtcNow - $last).TotalMinutes -ge $HeartbeatMinutes) { $due = $true }
  }
  $summary = "aside: limited=$($snap.Body.limited) resetAt=$($snap.Body.resetAt) remaining=$($snap.Body.remainingPercent) msgs=$($snap.Usage.Messages) files=$($snap.Usage.Files)"
  if ($DryRun) { Write-Log "DRY RUN (not sent) $summary"; return }
  if (-not $due) { Write-Log "$summary (unchanged, not sent)"; return }
  $res = Send-UsageSnapshot -Auth $Auth -BaseUrl $Cfg.hubBaseUrl -Body $snap.Body
  if ($res.Ok) {
    Save-State -Key $key -IsLimited ([bool]$snap.Body.limited)
    Write-Log "$summary -> sent (HTTP $($res.Status))"
  } else {
    Write-Log "$summary -> send failed (HTTP $($res.Status)): $($res.Error)"
  }
}

# ---------- official usage (the same numbers the apps show) ----------
# Claude (Aside runs on the Claude Code login of this PC):
#   GET https://api.anthropic.com/api/oauth/usage with the Claude Code OAuth token (~/.claude/.credentials.json).
#   The token is read only to make this one request. It is never logged, printed, saved elsewhere or sent to CEO Hub.
# AGY (Antigravity): the local Antigravity language server on 127.0.0.1 -> GetUserStatus (model quota: remaining fraction + reset time).
# Only percentages and reset times are sent to CEO Hub. If an official source is not available, the old local-log estimate is used.
$OfficialLimitUsedPercent = 98
$AgyRawFile = Join-Path $BaseDir 'agy-user-status.json'

if (-not ('CeoHubLocalTls' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
public static class CeoHubLocalTls {
  public static bool LoopbackOnly(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
    if (errors == SslPolicyErrors.None) return true;
    HttpWebRequest req = sender as HttpWebRequest;
    if (req != null && req.RequestUri != null && (req.RequestUri.Host == "127.0.0.1" || req.RequestUri.Host == "localhost")) return true;
    return false;
  }
}
'@
}
$LoopbackTlsCallback = [System.Delegate]::CreateDelegate([System.Net.Security.RemoteCertificateValidationCallback], [CeoHubLocalTls].GetMethod('LoopbackOnly'))

function New-UsageWindow([string]$Key, [string]$Label, [double]$UsedPercent, [string]$ResetAt) {
  $u = [Math]::Max(0, [Math]::Min(100, [Math]::Round($UsedPercent)))
  $w = @{ key = $Key; label = $Label; usedPercent = [int]$u }
  if ($ResetAt) {
    $t = [DateTime]::MinValue
    if ([DateTime]::TryParse($ResetAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$t)) { $w.resetAt = $t.ToString('o') }
  }
  return $w
}

function Get-ClaudeCredentialPath {
  $cands = New-Object System.Collections.Generic.List[string]
  # Aside keeps its Claude Code login in %USERPROFILE%\.aside\u\<n>\credentials.json (key 'claude-code')
  $asideRoot = Join-Path $env:USERPROFILE '.aside\u'
  if (Test-Path $asideRoot) { foreach ($d in @(Get-ChildItem -Path $asideRoot -Directory -ErrorAction SilentlyContinue)) { $f = Join-Path $d.FullName 'credentials.json'; if (Test-Path $f) { $cands.Add($f) } } }
  if ($env:CLAUDE_CONFIG_DIR) { foreach ($d in ($env:CLAUDE_CONFIG_DIR -split ',')) { if ($d.Trim()) { $cands.Add((Join-Path $d.Trim() '.credentials.json')) } } }
  $cands.Add((Join-Path $env:USERPROFILE '.claude\.credentials.json'))
  foreach ($c in $cands) { if (Test-Path $c) { return $c } }
  return $null
}

function Get-ClaudeOfficialUsage {
  $r = [PSCustomObject]@{ Ok = $false; Reason = ''; Windows = @() }
  $path = Get-ClaudeCredentialPath
  if (-not $path) { $r.Reason = 'Claude login not found (Aside ~/.aside/u/*/credentials.json or ~/.claude/.credentials.json)'; return $r }
  $tok = ''
  $exp = 0
  try {
    $j = Get-Content -Path $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($j.claudeAiOauth) {
      $tok = [string]$j.claudeAiOauth.accessToken
      if ($j.claudeAiOauth.expiresAt) { $exp = [double]$j.claudeAiOauth.expiresAt }
    } elseif ($j.PSObject.Properties['claude-code']) {
      $cc = $j.PSObject.Properties['claude-code'].Value
      if ($cc.access) { $tok = [string]$cc.access }
      if ($cc.expires) { $exp = [double]$cc.expires }
    }
  } catch { $r.Reason = 'cannot read the Claude Code login file'; return $r }
  if (-not $tok) { $r.Reason = 'no Claude OAuth token in the login file'; return $r }
  if (($exp -gt 0) -and ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -gt $exp)) { $tok = ''; $r.Reason = 'Claude login token expired (it refreshes on the next Aside/Claude Code use)'; return $r }
  $res = $null
  try {
    $req = [System.Net.HttpWebRequest]::Create('https://api.anthropic.com/api/oauth/usage')
    $req.Method = 'GET'
    $req.Timeout = 20000
    $req.ReadWriteTimeout = 20000
    $req.Accept = 'application/json'
    $req.UserAgent = 'ceo-hub-usage-reporter'
    $req.Headers.Add('Authorization', 'Bearer ' + $tok)
    $req.Headers.Add('anthropic-beta', 'oauth-2025-04-20')
    $resp = $req.GetResponse()
    $rd = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    try { $res = $rd.ReadToEnd() | ConvertFrom-Json } finally { $rd.Dispose(); $resp.Close() }
  } catch [System.Net.WebException] {
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    $r.Reason = "Claude usage API failed (HTTP $code)"
    return $r
  } catch {
    $r.Reason = 'Claude usage API failed'
    return $r
  } finally { $tok = '' }
  $wins = New-Object System.Collections.Generic.List[object]
  $map = @(
    @('five_hour', '5h', (K '5\uc2dc\uac04')),
    @('seven_day', 'weekly', (K '\uc8fc\uac04')),
    @('seven_day_opus', 'weekly_opus', (K 'Opus \uc8fc\uac04'))
  )
  foreach ($m in $map) {
    $p = $res.PSObject.Properties[$m[0]]
    if ($p -and $p.Value -and ($p.Value.PSObject.Properties['utilization']) -and ($null -ne $p.Value.utilization)) {
      $wins.Add((New-UsageWindow -Key $m[1] -Label $m[2] -UsedPercent ([double]$p.Value.utilization) -ResetAt ([string]$p.Value.resets_at)))
    }
  }
  if ($wins.Count -eq 0) { $r.Reason = 'Claude usage API returned no windows'; return $r }
  $r.Ok = $true
  $r.Windows = $wins.ToArray()  # PS 5.1: @(List) -> "Argument types do not match"
  return $r
}

$LocalDiag = New-Object System.Collections.Generic.List[string]
function Invoke-LocalJson([string]$Url, [string]$Json, [hashtable]$Headers) {
  try {
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = 'POST'
    $req.Timeout = 5000
    $req.ReadWriteTimeout = 5000
    $req.Proxy = $null
    $req.ContentType = 'application/json'
    $req.Accept = 'application/json'
    if ($Url.StartsWith('https')) { $req.ServerCertificateValidationCallback = $LoopbackTlsCallback }
    foreach ($k in $Headers.Keys) { if ($Headers[$k]) { $req.Headers.Add($k, [string]$Headers[$k]) } }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Json)
    $req.ContentLength = $bytes.Length
    $s = $req.GetRequestStream()
    try { $s.Write($bytes, 0, $bytes.Length) } finally { $s.Dispose() }
    $resp = $req.GetResponse()
    $rd = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    try { $out = $rd.ReadToEnd(); $LocalDiag.Add("$Url -> 200 (" + $out.Length + ' bytes)'); return $out } finally { $rd.Dispose(); $resp.Close() }
  } catch [System.Net.WebException] {
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    $msg = $_.Exception.Message
    if ($msg.Length -gt 90) { $msg = $msg.Substring(0, 90) }
    $LocalDiag.Add("$Url -> HTTP $code $msg")
    return $null
  } catch {
    $msg = $_.Exception.Message
    if ($msg.Length -gt 90) { $msg = $msg.Substring(0, 90) }
    $LocalDiag.Add("$Url -> $msg")
    return $null
  }
}

function Get-AgyLanguageServers {
  $list = @()
  $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^language_server' -and $_.CommandLine -and ($_.CommandLine -match '(?i)antigravity') })
  foreach ($p in $procs) {
    $csrf = ''
    $m = [System.Text.RegularExpressions.Regex]::Match($p.CommandLine, '--csrf_token[= ]+"?([A-Za-z0-9_\-]+)')
    if ($m.Success) { $csrf = $m.Groups[1].Value }
    $ports = New-Object System.Collections.Generic.List[int]
    try { foreach ($c in @(Get-NetTCPConnection -State Listen -OwningProcess $p.ProcessId -ErrorAction SilentlyContinue)) { $ports.Add([int]$c.LocalPort) } } catch { }
    if ($ports.Count -eq 0) {
      try {
        foreach ($ln in @(netstat -ano -p tcp 2>$null)) {
          $mm2 = [System.Text.RegularExpressions.Regex]::Match($ln, '^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$')
          if ($mm2.Success -and ([int]$mm2.Groups[2].Value -eq [int]$p.ProcessId)) { $ports.Add([int]$mm2.Groups[1].Value) }
        }
      } catch { }
    }
    foreach ($pat in @('--extension_server_port[= ]+(\d+)', '--server_port[= ]+(\d+)', '--http_server_port[= ]+(\d+)')) {
      foreach ($mm in [System.Text.RegularExpressions.Regex]::Matches($p.CommandLine, $pat)) { $ports.Add([int]$mm.Groups[1].Value) }
    }
    $flags = @([System.Text.RegularExpressions.Regex]::Matches($p.CommandLine, '--([A-Za-z0-9_]+)') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
    $list += [PSCustomObject]@{ ProcessId = $p.ProcessId; Name = $p.Name; Csrf = $csrf; Ports = @($ports | Select-Object -Unique); Flags = $flags }
  }
  return $list
}

# Walk GetUserStatus JSON: any object with resetTime + remainingFraction (or a quotaInfo object; a missing remainingFraction there means 0 left)
function Find-AgyQuotas($Node, [string]$Label, [string]$Key, [System.Collections.Generic.List[object]]$Out, [int]$Depth) {
  if (($Depth -gt 14) -or ($null -eq $Node)) { return }
  if ($Node -is [System.Array]) { foreach ($x in $Node) { Find-AgyQuotas $x $Label $Key $Out ($Depth + 1) }; return }
  if (-not ($Node -is [System.Management.Automation.PSCustomObject])) { return }
  $lbl = $Label
  foreach ($n in @('label', 'displayName', 'modelName', 'model', 'name')) {
    $v = $Node.PSObject.Properties[$n]
    if ($v -and ($v.Value -is [string]) -and $v.Value) { $lbl = [string]$v.Value; break }
  }
  $rt = $Node.PSObject.Properties['resetTime']
  $fr = $Node.PSObject.Properties['remainingFraction']
  if ($rt -and $rt.Value -and ($fr -or ($Key -match '(?i)quota'))) {
    $frac = 0.0
    if ($fr -and ($null -ne $fr.Value)) { $frac = [double]$fr.Value }
    $Out.Add([PSCustomObject]@{ Label = $lbl; Remaining = $frac; ResetTime = [string]$rt.Value; Key = $Key })
  }
  foreach ($p in $Node.PSObject.Properties) {
    if (($p.Value -is [System.Management.Automation.PSCustomObject]) -or ($p.Value -is [System.Array])) { Find-AgyQuotas $p.Value $lbl $p.Name $Out ($Depth + 1) }
  }
}

function Get-AgyOfficialUsage {
  $r = [PSCustomObject]@{ Ok = $false; Reason = ''; Windows = @(); Quotas = 0 }
  $servers = @(Get-AgyLanguageServers)
  if ($servers.Count -eq 0) { $r.Reason = 'Antigravity is not running (language server not found)'; return $r }
  $body = '{"metadata":{"ideName":"antigravity","extensionName":"antigravity","locale":"en"}}'
  $txt = $null
  foreach ($srv in $servers) {
    foreach ($port in $srv.Ports) {
      foreach ($scheme in @('https', 'http')) {
        $t = Invoke-LocalJson ($scheme + '://127.0.0.1:' + $port + '/exa.language_server_pb.LanguageServerService/GetUserStatus') $body @{ 'X-Codeium-Csrf-Token' = $srv.Csrf; 'Connect-Protocol-Version' = '1' }
        if ($t -and $t.TrimStart().StartsWith('{') -and ($t -match 'userStatus|quota|resetTime')) { $txt = $t; break }
      }
      if ($txt) { break }
    }
    if ($txt) { break }
  }
  if (-not $txt) {
    $pc = (@($servers | ForEach-Object { $_.Ports.Count }) | Measure-Object -Sum).Sum
    $r.Reason = "Antigravity GetUserStatus not reachable (servers=$($servers.Count), ports=$pc, csrf=$([bool]($servers[0].Csrf))) - run -Diagnose for details"
    return $r
  }
  try { Set-Content -Path $AgyRawFile -Value $txt -Encoding UTF8 } catch { }
  $obj = $null
  try { $obj = $txt | ConvertFrom-Json } catch { $r.Reason = 'Antigravity GetUserStatus is not JSON'; return $r }
  $found = New-Object System.Collections.Generic.List[object]
  Find-AgyQuotas $obj '' '' $found 0
  $r.Quotas = $found.Count
  if ($found.Count -eq 0) { $r.Reason = "no quota fields in GetUserStatus (saved to $AgyRawFile)"; return $r }
  $use = @($found | Where-Object { $_.Label -match '(?i)gemini' })
  if ($use.Count -eq 0) { $use = @($found) }
  # Group by reset time: a reset more than 24h away is the weekly limit, otherwise the 5-hour limit (same as the app's Usage panel)
  $now = [DateTime]::UtcNow
  $groups = @{}
  foreach ($q in $use) {
    $t = [DateTime]::MinValue
    if (-not [DateTime]::TryParse($q.ResetTime, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$t)) { continue }
    $key = '5h'
    if (($t - $now).TotalHours -gt 24) { $key = 'weekly' }
    if ((-not $groups.ContainsKey($key)) -or ($q.Remaining -lt $groups[$key].Remaining) -or (($q.Remaining -eq $groups[$key].Remaining) -and ($t -gt $groups[$key].T))) {
      $groups[$key] = [PSCustomObject]@{ Remaining = $q.Remaining; T = $t }
    }
  }
  if ($groups.Count -eq 0) { $r.Reason = 'quota fields have no usable reset time'; return $r }
  $wins = New-Object System.Collections.Generic.List[object]
  foreach ($k in @('5h', 'weekly')) {
    if ($groups.ContainsKey($k)) {
      $label = (K '5\uc2dc\uac04')
      if ($k -eq 'weekly') { $label = (K '\uc8fc\uac04') }
      $wins.Add((New-UsageWindow -Key $k -Label $label -UsedPercent (100 - ($groups[$k].Remaining * 100)) -ResetAt ($groups[$k].T.ToString('o'))))
    }
  }
  $r.Ok = $true
  $r.Windows = $wins.ToArray()  # PS 5.1: @(List) -> "Argument types do not match"
  return $r
}

# ---------- AGY fallback: Google Cloud Code quota with Antigravity's saved sign-in ----------
# Antigravity 2.x (standalone) gets its local CSRF token via stdin, so the local GetUserStatus answers 401.
# The same quota the app's "Model Quota" screen shows is served by Cloud Code retrieveUserQuotaSummary,
# using the Google session Antigravity saved in Windows Credential Manager ("gemini:antigravity").
# The token is only read locally for that one request: never logged, printed, saved or sent to CEO Hub.
if (-not ('CeoHubCred' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CeoHubCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr cred);
  public static byte[] ReadGeneric(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p) || p == IntPtr.Zero) { return null; }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.CredentialBlobSize <= 0 || c.CredentialBlobSize > 65536 || c.CredentialBlob == IntPtr.Zero) { return null; }
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return b;
    } finally { CredFree(p); }
  }
}
'@
}

function ConvertFrom-SavedBlob([byte[]]$Bytes) {
  if (-not $Bytes -or $Bytes.Length -eq 0) { return '' }
  $isUtf16 = (($Bytes.Length % 2) -eq 0) -and ((($Bytes[0] -eq 0xFF) -and ($Bytes[1] -eq 0xFE)) -or ([Array]::IndexOf($Bytes, [byte]0) -ge 0))
  if ($isUtf16) { $t = [System.Text.Encoding]::Unicode.GetString($Bytes) } else { $t = [System.Text.Encoding]::UTF8.GetString($Bytes) }
  $t = $t.Trim([char]0xFEFF, [char]0, [char]10, [char]13, [char]32)
  if ($t.StartsWith('go-keyring-base64:')) {
    try { $t = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($t.Substring(18).Trim())) } catch { return '' }
  }
  return $t
}

function Get-AgySavedToken {
  # returns @{ Token; ExpiresUtc; Source } or @{ Reason }
  $raw = ''
  $src = ''
  try { $raw = ConvertFrom-SavedBlob ([CeoHubCred]::ReadGeneric('gemini:antigravity')); if ($raw) { $src = 'Windows Credential Manager' } } catch { }
  if (-not $raw) {
    $f = Join-Path $env:USERPROFILE '.gemini\antigravity-cli\antigravity-oauth-token'
    if (Test-Path $f) { try { $raw = ConvertFrom-SavedBlob ([System.IO.File]::ReadAllBytes($f)); if ($raw) { $src = 'agy CLI token file' } } catch { } }
  }
  if (-not $raw) { return @{ Reason = 'no saved Antigravity sign-in found (Credential Manager gemini:antigravity)' } }
  $j = $null
  try { $j = $raw | ConvertFrom-Json } catch { $raw = ''; return @{ Reason = 'saved Antigravity sign-in is not JSON' } }
  $raw = ''
  $node = $j
  if ($j.PSObject.Properties['token'] -and ($j.token -is [System.Management.Automation.PSCustomObject])) { $node = $j.token }
  $tok = ''
  foreach ($k in @('access_token', 'accessToken', 'token', 'bearerToken', 'auth_token', 'authToken')) {
    $p = $node.PSObject.Properties[$k]
    if ($p -and ($p.Value -is [string]) -and $p.Value.Trim()) { $tok = $p.Value.Trim(); break }
  }
  $rtok = ''
  foreach ($k in @('refresh_token', 'refreshToken')) {
    $p = $node.PSObject.Properties[$k]
    if ($p -and ($p.Value -is [string]) -and $p.Value.Trim()) { $rtok = $p.Value.Trim(); break }
  }
  if ((-not $tok) -and (-not $rtok)) { return @{ Reason = 'saved Antigravity sign-in has no access token' } }
  $exp = $null
  foreach ($k in @('expiry', 'expires_at', 'expiresAt')) {
    $p = $node.PSObject.Properties[$k]
    if (-not $p -or ($null -eq $p.Value)) { continue }
    $v = $p.Value
    $d = 0.0
    if ($v -is [DateTime]) { $exp = $v.ToUniversalTime(); break }
    if ([double]::TryParse([string]$v, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$d) -and ($d -gt 0)) {
      if ($d -lt 1e11) { $d = $d * 1000 }
      $exp = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$d).UtcDateTime; break
    }
    $t = [DateTime]::MinValue
    if ([DateTime]::TryParse([string]$v, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$t)) { $exp = $t; break }
  }
  $fp = ''
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $seed = $rtok; if (-not $seed) { $seed = $tok }
    $fp = (($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($seed)) | ForEach-Object { $_.ToString('x2') }) -join '').Substring(0, 16)
    $sha.Dispose()
  } catch { }
  return @{ Token = $tok; Refresh = $rtok; ExpiresUtc = $exp; Source = $src; Fingerprint = $fp }
}

function Write-DpapiText([string]$Path, [string]$Text) {
  Set-Content -Path $Path -Value (ConvertFrom-SecureString (ConvertTo-SecureString $Text -AsPlainText -Force)) -Encoding UTF8
}

# Antigravity's own Google OAuth client (public installed-app client, RFC 8252). It is NOT stored in this public script:
# it is read once from the Antigravity files on this PC (or config.json agyOAuthClientId / agyOAuthClientSecret)
# and cached locally with Windows DPAPI. A refreshed access token is cached the same way (never logged / sent).
$AgyClientFile = Join-Path $BaseDir 'agy-oauth-client.dat'
$AgyAccessFile = Join-Path $BaseDir 'agy-oauth-access.dat'

function Find-AgyOAuthClients {
  $ids = New-Object System.Collections.Generic.List[string]
  $secs = New-Object System.Collections.Generic.List[string]
  $cfgFile = $ConfigFile
  if (Test-Path $cfgFile) {
    try { $c = Get-Content -Path $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json; if ($c.agyOAuthClientId -and $c.agyOAuthClientSecret) { $ids.Add([string]$c.agyOAuthClientId); $secs.Add([string]$c.agyOAuthClientSecret); return @{ Ids = $ids; Secrets = $secs; From = 'config.json' } } } catch { }
  }
  $files = New-Object System.Collections.Generic.List[string]
  $roots = New-Object System.Collections.Generic.List[string]
  foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.Name -match '^language_server' -and $_.CommandLine -match '(?i)antigravity') -or ($_.Name -match '(?i)^antigravity') })) {
    if ($p.ExecutablePath) {
      if (-not $files.Contains($p.ExecutablePath)) { $files.Add($p.ExecutablePath) }
      $d = Split-Path $p.ExecutablePath -Parent
      for ($i = 0; ($i -lt 5) -and $d; $i++) {
        if ((Test-Path (Join-Path $d 'resources')) -and (-not $roots.Contains($d))) { $roots.Add($d) }
        $d = Split-Path $d -Parent
      }
    }
  }
  foreach ($cand in @((Join-Path $env:LOCALAPPDATA 'Programs\Antigravity'), (Join-Path $env:ProgramFiles 'Antigravity'))) { if ((Test-Path $cand) -and (-not $roots.Contains($cand))) { $roots.Add($cand) } }
  foreach ($r in $roots) {
    foreach ($f in @(Get-ChildItem -Path (Join-Path $r 'resources') -Recurse -File -Include '*.js', '*.asar', '*.cjs', '*.mjs' -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 300MB } | Sort-Object Length -Descending)) {
      if (-not $files.Contains($f.FullName)) { $files.Add($f.FullName) }
    }
  }
  $latin = [System.Text.Encoding]::GetEncoding(28591)
  $n = 0
  foreach ($f in $files) {
    if ($n -ge 400) { break }
    $n++
    try {
      $info = Get-Item $f -ErrorAction Stop
      if ($info.Length -gt 400MB) { continue }
      $text = $latin.GetString([System.IO.File]::ReadAllBytes($f))
      if ($text.IndexOf('GOCSPX-') -lt 0) { $text = $null; continue }
      foreach ($m in [System.Text.RegularExpressions.Regex]::Matches($text, '\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com')) { if (-not $ids.Contains($m.Value)) { $ids.Add($m.Value) } }
      foreach ($m in [System.Text.RegularExpressions.Regex]::Matches($text, 'GOCSPX-[A-Za-z0-9_\-]{28}')) { if (-not $secs.Contains($m.Value)) { $secs.Add($m.Value) } }
      $text = $null
      if (($ids.Count -gt 0) -and ($secs.Count -gt 0)) { break }
    } catch { }
  }
  [GC]::Collect()
  # Antigravity's default client id starts with 1071006060591- (a second "GCP terms" client may also be present)
  $sorted = New-Object System.Collections.Generic.List[string]
  foreach ($i in $ids) { if ($i.StartsWith('1071006060591-')) { $sorted.Add($i) } }
  foreach ($i in $ids) { if (-not $sorted.Contains($i)) { $sorted.Add($i) } }
  return @{ Ids = $sorted; Secrets = $secs; From = "Antigravity files ($n scanned)" }
}

function Invoke-GoogleRefresh([string]$ClientId, [string]$ClientSecret, [string]$RefreshToken) {
  try {
    $req = [System.Net.HttpWebRequest]::Create('https://oauth2.googleapis.com/token')
    $req.Method = 'POST'
    $req.Timeout = 15000
    $req.ReadWriteTimeout = 15000
    $req.ContentType = 'application/x-www-form-urlencoded'
    $req.Accept = 'application/json'
    $form = 'grant_type=refresh_token&refresh_token=' + [Uri]::EscapeDataString($RefreshToken) + '&client_id=' + [Uri]::EscapeDataString($ClientId) + '&client_secret=' + [Uri]::EscapeDataString($ClientSecret)
    $b = [System.Text.Encoding]::UTF8.GetBytes($form)
    $form = ''
    $req.ContentLength = $b.Length
    $s = $req.GetRequestStream()
    try { $s.Write($b, 0, $b.Length) } finally { $s.Dispose() }
    $resp = $req.GetResponse()
    $rd = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    try { $j = $rd.ReadToEnd() | ConvertFrom-Json } finally { $rd.Dispose(); $resp.Close() }
    if (-not $j.access_token) { return @{ Status = 200; Reason = 'no access_token in refresh answer' } }
    $sec = 3000
    if ($j.expires_in) { $sec = [int]$j.expires_in }
    return @{ Status = 200; Token = [string]$j.access_token; ExpiresUtc = [DateTime]::UtcNow.AddSeconds($sec - 60) }
  } catch [System.Net.WebException] {
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    return @{ Status = $code; Reason = "HTTP $code" }
  } catch {
    return @{ Status = -1; Reason = 'request failed' }
  }
}

# Returns @{ Token; How } or @{ Reason }. Order: saved token (still valid) -> cached refreshed token -> refresh now
function Get-AgyAccessToken {
  $st = Get-AgySavedToken
  if ((-not $st.Token) -and (-not $st.Refresh)) { return @{ Reason = $st.Reason } }
  if ($st.Token -and $st.ExpiresUtc -and ($st.ExpiresUtc -gt [DateTime]::UtcNow.AddSeconds(60))) { return @{ Token = $st.Token; How = 'saved sign-in' } }
  if (Test-Path $AgyAccessFile) {
    try {
      $c = Read-DpapiText $AgyAccessFile | ConvertFrom-Json
      if (($c.fp -eq $st.Fingerprint) -and ([DateTime]::Parse([string]$c.exp).ToUniversalTime() -gt [DateTime]::UtcNow.AddSeconds(60))) { return @{ Token = [string]$c.at; How = 'cached refresh' } }
    } catch { }
  }
  if (-not $st.Refresh) { return @{ Reason = 'saved Antigravity sign-in is expired and has no refresh token; open Antigravity and sign in again' } }
  $pairs = New-Object System.Collections.Generic.List[object]
  if (Test-Path $AgyClientFile) { try { $cc = Read-DpapiText $AgyClientFile | ConvertFrom-Json; if ($cc.id -and $cc.secret) { $pairs.Add(@([string]$cc.id, [string]$cc.secret)) } } catch { } }
  $found = $null
  if ($pairs.Count -eq 0) {
    $found = Find-AgyOAuthClients
    foreach ($i in $found.Ids) { foreach ($s in $found.Secrets) { $pairs.Add(@($i, $s)) } }
    if ($pairs.Count -eq 0) { return @{ Reason = "saved sign-in expired and Antigravity's OAuth client was not found in its files (set agyOAuthClientId / agyOAuthClientSecret in config.json)" } }
  }
  $last = ''
  foreach ($pr in ($pairs | Select-Object -First 6)) {
    $r = Invoke-GoogleRefresh $pr[0] $pr[1] $st.Refresh
    if ($r.Token) {
      try { Write-DpapiText $AgyClientFile (@{ id = $pr[0]; secret = $pr[1] } | ConvertTo-Json -Compress) } catch { }
      try { Write-DpapiText $AgyAccessFile (@{ at = $r.Token; exp = $r.ExpiresUtc.ToString('o'); fp = $st.Fingerprint } | ConvertTo-Json -Compress) } catch { }
      $st = $null
      return @{ Token = $r.Token; How = 'refreshed now' }
    }
    $last = $r.Reason
    if (($r.Status -eq 0) -or ($r.Status -eq -1)) { break }
  }
  if (Test-Path $AgyClientFile) { Remove-Item $AgyClientFile -Force -ErrorAction SilentlyContinue }
  $st = $null
  if ($last -eq 'HTTP 0' -or $last -eq 'request failed') { return @{ Reason = 'token refresh: oauth2.googleapis.com not reachable (network / company firewall?)' } }
  return @{ Reason = "token refresh failed ($last); open Antigravity and sign in again if this repeats" }
}

function Invoke-CloudJson([string]$Url, [string]$Body, [string]$UserAgent, [string]$Token) {
  try {
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = 'POST'
    $req.Timeout = 15000
    $req.ReadWriteTimeout = 15000
    $req.ContentType = 'application/json'
    $req.Accept = 'application/json'
    $req.UserAgent = $UserAgent
    $req.Headers.Add('Authorization', 'Bearer ' + $Token)
    $b = [System.Text.Encoding]::UTF8.GetBytes($Body)
    $req.ContentLength = $b.Length
    $s = $req.GetRequestStream()
    try { $s.Write($b, 0, $b.Length) } finally { $s.Dispose() }
    $resp = $req.GetResponse()
    $rd = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    try { $t = $rd.ReadToEnd() } finally { $rd.Dispose(); $resp.Close() }
    $short = ($Url -replace '^https://', '' -replace 'googleapis\.com/v1internal:', '')
    $LocalDiag.Add("$short -> 200")
    return @{ Status = 200; Text = $t }
  } catch [System.Net.WebException] {
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    $short = ($Url -replace '^https://', '' -replace 'googleapis\.com/v1internal:', '')
    $LocalDiag.Add("$short -> HTTP $code")
    return @{ Status = $code; Text = '' }
  } catch {
    $LocalDiag.Add("$Url -> request failed")
    return @{ Status = -1; Text = '' }
  }
}

function Get-AgyCloudUsage {
  $r = [PSCustomObject]@{ Ok = $false; Reason = ''; Windows = @(); Extra = '' }
  $st = Get-AgyAccessToken
  if (-not $st.Token) { $r.Reason = $st.Reason; return $r }
  $r | Add-Member -NotePropertyName How -NotePropertyValue $st.How -Force
  $hosts = @('https://daily-cloudcode-pa.sandbox.googleapis.com', 'https://daily-cloudcode-pa.googleapis.com', 'https://cloudcode-pa.googleapis.com')
  $cliUa = 'antigravity/cli/1.4.2'
  # 1) the account's managed Cloud Code project (the quota view is per project)
  $project = ''
  foreach ($h in $hosts) {
    $x = Invoke-CloudJson ($h + '/v1internal:loadCodeAssist') '{"metadata":{"ideType":"ANTIGRAVITY"}}' $cliUa $st.Token
    if ($x.Status -eq 200) {
      try { $o = $x.Text | ConvertFrom-Json; $bd = $o; if ($o.PSObject.Properties['response']) { $bd = $o.response }; $p = $bd.cloudaicompanionProject; if ($p -is [string]) { $project = $p } elseif ($p -and $p.id) { $project = [string]$p.id } } catch { }
      if ($project) { break }
    }
    if (($x.Status -eq 401) -or ($x.Status -eq 403)) { break }
  }
  $bodies = @('{}')
  if ($project) { $bodies = @(('{"project":"' + $project + '"}'), '{}') }
  # 2) quota summary: every host x body until Gemini buckets show up
  $texts = New-Object System.Collections.Generic.List[string]
  $last = 0
  $gotGemini = $false
  foreach ($h in $hosts) {
    foreach ($bd in $bodies) {
      foreach ($ua in @('antigravity', $cliUa)) {
        $x = Invoke-CloudJson ($h + '/v1internal:retrieveUserQuotaSummary') $bd $ua $st.Token
        $last = $x.Status
        if ($x.Status -eq 200) { $texts.Add($x.Text); if ($x.Text -match '"bucketId"\s*:\s*"gemini-') { $gotGemini = $true } ; break }
        if (($x.Status -eq 401) -or ($x.Status -eq 0) -or ($x.Status -eq -1)) { break }
      }
      if ($gotGemini -or ($last -eq 401)) { break }
    }
    if ($gotGemini -or ($last -eq 401)) { break }
  }
  # 3) fallback for Gemini: per-model quotaInfo from fetchAvailableModels (same numbers the app's model picker uses)
  $modelQuotas = New-Object System.Collections.Generic.List[object]
  if ((-not $gotGemini) -and ($last -ne 401)) {
    foreach ($h in $hosts) {
      $x = Invoke-CloudJson ($h + '/v1internal:fetchAvailableModels') $bodies[0] $cliUa $st.Token
      if ($x.Status -ne 200) { if ($x.Status -eq 401) { break }; continue }
      try { $o = $x.Text | ConvertFrom-Json } catch { continue }
      $found = New-Object System.Collections.Generic.List[object]
      Find-AgyQuotas $o '' '' $found 0
      foreach ($q in $found) { if (($q.Label + ' ' + $q.Key) -match '(?i)gemini') { $modelQuotas.Add($q) } }
      if ($modelQuotas.Count -gt 0) { $texts.Add($x.Text); break }
    }
  }
  $st.Token = ''
  if (($texts.Count -eq 0) -and ($modelQuotas.Count -eq 0)) {
    if (($last -eq 401) -or ($last -eq 403)) {
      if (Test-Path $AgyAccessFile) { Remove-Item $AgyAccessFile -Force -ErrorAction SilentlyContinue }
      $r.Reason = "Cloud Code quota rejected the sign-in (HTTP $last, token: $($r.How)); it retries with a fresh token next time"
    }
    elseif (($last -eq 0) -or ($last -eq -1)) { $r.Reason = 'Cloud Code quota not reachable (network / company firewall?)' }
    else { $r.Reason = "Cloud Code quota failed (HTTP $last)" }
    return $r
  }
  try { Set-Content -Path $AgyRawFile -Value ($texts -join "`n") -Encoding UTF8 } catch { }
  $byId = @{}
  foreach ($txt in $texts) {
    $obj = $null
    try { $obj = $txt | ConvertFrom-Json } catch { continue }
    $root = $obj
    if ($obj.PSObject.Properties['response'] -and $obj.response) { $root = $obj.response }
    if (-not $root.PSObject.Properties['groups']) { continue }
    foreach ($g in @($root.groups)) {
      foreach ($bk in @($g.buckets)) {
        if (-not $bk) { continue }
        $id = [string]$bk.bucketId
        if ((-not $id) -or $byId.ContainsKey($id)) { continue }
        # JSON from Google omits zero values: a bucket with a reset time but no remainingFraction is used up (0 left)
        $fr = $bk.PSObject.Properties['remainingFraction']
        $frac = 0.0
        if ($fr -and ($null -ne $fr.Value)) { $frac = [double]$fr.Value } elseif (-not $bk.resetTime) { continue }
        $byId[$id] = [PSCustomObject]@{ remainingFraction = $frac; resetTime = [string]$bk.resetTime }
      }
    }
  }
  $wins = New-Object System.Collections.Generic.List[object]
  $l5 = (K '5\uc2dc\uac04')
  $lw = (K '\uc8fc\uac04')
  # a) Gemini buckets from the quota summary
  foreach ($pair in @(@('gemini-5h', '5h', $l5), @('gemini-weekly', 'weekly', $lw))) {
    if ($byId.ContainsKey($pair[0])) { $bk = $byId[$pair[0]]; $wins.Add((New-UsageWindow -Key $pair[1] -Label $pair[2] -UsedPercent (100 - ([double]$bk.remainingFraction * 100)) -ResetAt ([string]$bk.resetTime))) }
  }
  # b) Gemini per-model quota (lowest remaining per window; reset > 24h away = weekly)
  if (($wins.Count -eq 0) -and ($modelQuotas.Count -gt 0)) {
    $now = [DateTime]::UtcNow
    $grp = @{}
    foreach ($q in $modelQuotas) {
      $t = [DateTime]::MinValue
      if (-not [DateTime]::TryParse($q.ResetTime, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$t)) { continue }
      $k = '5h'; if (($t - $now).TotalHours -gt 24) { $k = 'weekly' }
      if ((-not $grp.ContainsKey($k)) -or ($q.Remaining -lt $grp[$k].Remaining)) { $grp[$k] = [PSCustomObject]@{ Remaining = $q.Remaining; T = $t } }
    }
    foreach ($k in @('5h', 'weekly')) {
      if ($grp.ContainsKey($k)) { $lab = $l5; if ($k -eq 'weekly') { $lab = $lw }; $wins.Add((New-UsageWindow -Key $k -Label ('Gemini ' + $lab) -UsedPercent (100 - ($grp[$k].Remaining * 100)) -ResetAt ($grp[$k].T.ToString('o')))) }
    }
  }
  # c) only when Google reports no Gemini limit at all: the Claude/GPT model limits
  if ($wins.Count -eq 0) {
    foreach ($pair in @(@('3p-5h', '5h', ('Claude/GPT ' + $l5)), @('3p-weekly', 'weekly', ('Claude/GPT ' + $lw)))) {
      if ($byId.ContainsKey($pair[0])) { $bk = $byId[$pair[0]]; $wins.Add((New-UsageWindow -Key $pair[1] -Label $pair[2] -UsedPercent (100 - ([double]$bk.remainingFraction * 100)) -ResetAt ([string]$bk.resetTime))) }
    }
  }
  $ex = @()
  foreach ($id in @($byId.Keys | Sort-Object)) { $ex += ("$id used=" + [int][Math]::Round(100 - ([double]$byId[$id].remainingFraction * 100)) + '%') }
  if ($modelQuotas.Count -gt 0) { $ex += ("gemini models=" + $modelQuotas.Count) }
  $ex += ('project=' + $(if ($project) { 'found' } else { 'none' }))
  $r.Extra = ($ex -join ', ')
  if ($wins.Count -eq 0) { $r.Reason = 'Cloud Code quota has no 5h/weekly limit we recognise (saved to ' + $AgyRawFile + ')'; return $r }
  $r.Ok = $true
  $r.Windows = $wins.ToArray()
  return $r
}

# A window missing from one answer keeps its last value for up to 30 minutes (and never past its own reset time),
# so one incomplete read does not flip AGY between "limited" and "free". Longer than that, a missing window is treated
# as gone: Google also drops a window after an early reset (e.g. a quota reset gift on 12/1).
function Merge-CachedWindows([string]$W, $Windows) {
  $file = Join-Path $BaseDir "official-windows-$W.json"
  $now = [DateTime]::UtcNow
  $out = New-Object System.Collections.Generic.List[object]
  $keys = @{}
  foreach ($x in @($Windows)) { $out.Add(@{ key = [string]$x.key; label = [string]$x.label; usedPercent = [int]$x.usedPercent; resetAt = [string]$x.resetAt; seenAt = $now.ToString('o') }); $keys[[string]$x.key] = $true }
  if (Test-Path $file) {
    try {
      # PS 5.1 ConvertFrom-Json returns a JSON array as one object: unroll it with ForEach-Object
      $cached = Get-Content -Path $file -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($c in @($cached | ForEach-Object { $_ })) {
        if (-not $c -or $keys.ContainsKey([string]$c.key) -or (-not $c.resetAt) -or (-not $c.seenAt)) { continue }
        $t = [DateTime]::MinValue
        $s = [DateTime]::MinValue
        $okT = [DateTime]::TryParse([string]$c.resetAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$t)
        $okS = [DateTime]::TryParse([string]$c.seenAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$s)
        if ($okT -and $okS -and ($t -gt $now) -and (($now - $s).TotalMinutes -lt 30)) {
          $out.Add(@{ key = [string]$c.key; label = [string]$c.label; usedPercent = [int]$c.usedPercent; resetAt = [string]$c.resetAt; seenAt = [string]$c.seenAt })
          $keys[[string]$c.key] = $true
        }
      }
    } catch { }
  }
  try { Set-Content -Path $file -Value (ConvertTo-Json -InputObject @($out.ToArray()) -Depth 4) -Encoding UTF8 } catch { }
  $send = New-Object System.Collections.Generic.List[object]
  foreach ($x in $out) { $send.Add(@{ key = $x.key; label = $x.label; usedPercent = $x.usedPercent; resetAt = $x.resetAt }) }
  return $send.ToArray()
}

function Format-Windows($Windows) {
  return (@($Windows | ForEach-Object { "$($_.key) used=$($_.usedPercent)% reset=$($_.resetAt)" }) -join ', ')
}

function Send-OfficialSnapshot([string]$W, $Windows, [string]$Src, [object]$Cfg, [object]$Auth, [bool]$Force) {
  $tight = @($Windows | Sort-Object { [int]$_.usedPercent } -Descending)[0]
  $isLimited = ([int]$tight.usedPercent -ge $OfficialLimitUsedPercent)
  $body = @{ worker = $W; by = 'usage-reporter:official'; source = 'official'; windows = @($Windows); limited = $isLimited; note = $Src }
  $key = "$isLimited|" + (@($Windows | ForEach-Object { "$($_.key)=$([Math]::Floor([int]$_.usedPercent / 2) * 2)" }) -join ',')
  $stFile = Join-Path $BaseDir "reporter-state-$W-official.json"
  $last = $null
  if (Test-Path $stFile) { try { $last = Get-Content -Path $stFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { } }
  $due = $Force -or (-not $last) -or ([string]$last.key -ne $key)
  if ((-not $due) -and $last.at) {
    # The hub trusts official values for 30 min, so resend every 10 min even when unchanged
    if (([DateTime]::UtcNow - [DateTime]::Parse([string]$last.at).ToUniversalTime()).TotalMinutes -ge 10) { $due = $true }
  }
  $summary = "$W official ($Src): limited=$isLimited $(Format-Windows $Windows)"
  if ($DryRun) { Write-Log "DRY RUN (not sent) $summary"; return }
  if (-not $due) { Write-Log "$summary (unchanged, not sent)"; return }
  $res = Send-UsageSnapshot -Auth $Auth -BaseUrl $Cfg.hubBaseUrl -Body $body
  if ($res.Ok) {
    Set-Content -Path $stFile -Value (@{ key = $key; at = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json) -Encoding UTF8
    Write-Log "$summary -> sent (HTTP $($res.Status))"
  } else {
    Write-Log "$summary -> send failed (HTTP $($res.Status)): $($res.Error)"
  }
}

function Invoke-OfficialCycle([object]$Cfg, [object]$Auth, [bool]$Force) {
  $claudeOk = $false
  try {
    $c = Get-ClaudeOfficialUsage
    if ($c.Ok) { Send-OfficialSnapshot -W 'aside' -Windows $c.Windows -Src 'Claude usage API' -Cfg $Cfg -Auth $Auth -Force $Force; $claudeOk = $true }
    else { Write-Log "aside official: $($c.Reason) -> using local log estimate" }
  } catch { Write-Log "aside official error: $($_.Exception.Message)" }
  try {
    $a = Get-AgyOfficialUsage
    if ($a.Ok) { Send-OfficialSnapshot -W 'agy' -Windows (Merge-CachedWindows 'agy' $a.Windows) -Src 'Antigravity GetUserStatus' -Cfg $Cfg -Auth $Auth -Force $Force }
    else {
      $a2 = Get-AgyCloudUsage
      if ($a2.Ok) { Send-OfficialSnapshot -W 'agy' -Windows (Merge-CachedWindows 'agy' $a2.Windows) -Src 'Antigravity cloud quota' -Cfg $Cfg -Auth $Auth -Force $Force }
      else { Write-Log "agy official: local: $($a.Reason) / cloud: $($a2.Reason)" }
    }
  } catch { Write-Log "agy official error: $($_.Exception.Message)" }
  return $claudeOk
}

# ---------- commands ----------

if ($Diagnose) {
  Write-Host '--- Claude (Aside) ---'
  $cp = Get-ClaudeCredentialPath
  Write-Host ('login file: ' + $(if ($cp) { $cp } else { 'NOT FOUND' }))
  $c = Get-ClaudeOfficialUsage
  if ($c.Ok) { Write-Host ('OK ' + (Format-Windows $c.Windows)) } else { Write-Host ('FAIL ' + $c.Reason) }
  Write-Host '--- AGY (Antigravity language server) ---'
  $srvs = @(Get-AgyLanguageServers)
  Write-Host ('servers: ' + $srvs.Count)
  foreach ($s in $srvs) {
    Write-Host ("pid=$($s.ProcessId) name=$($s.Name) csrf=" + $(if ($s.Csrf) { "yes(len=$($s.Csrf.Length))" } else { 'NO' }) + ' ports=' + ($s.Ports -join ','))
    Write-Host ('flags: ' + ($s.Flags -join ' '))
  }
  $LocalDiag.Clear()
  $a = Get-AgyOfficialUsage
  foreach ($d in $LocalDiag) { Write-Host ('try: ' + $d) }
  if ($a.Ok) { Write-Host ('OK ' + (Format-Windows $a.Windows)) } else { Write-Host ('FAIL ' + $a.Reason) }
  Write-Host '--- AGY (cloud quota with Antigravity saved sign-in) ---'
  $LocalDiag.Clear()
  $sv = Get-AgySavedToken
  if ($sv.Token) { Write-Host ("saved sign-in: found in $($sv.Source), expires=" + $(if ($sv.ExpiresUtc) { $sv.ExpiresUtc.ToString('o') } else { 'unknown' })) } else { Write-Host ('saved sign-in: ' + $sv.Reason) }
  $sv = $null
  $a2 = Get-AgyCloudUsage
  foreach ($d in $LocalDiag) { Write-Host ('try: ' + $d) }
  if ($a2.How) { Write-Host ('token: ' + $a2.How) }
  if ($a2.Extra) { Write-Host ('buckets: ' + $a2.Extra) }
  if ($a2.Ok) { Write-Host ('OK ' + (Format-Windows $a2.Windows)) } else { Write-Host ('FAIL ' + $a2.Reason) }
  exit 0
}

if ($Status) {
  $running = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*ceo-hub-usage-reporter.ps1*' -and $_.ProcessId -ne $PID }
  Write-Host ('Reporter running: ' + [bool]$running)
  Write-Host ('Auto start: ' + [bool]($StartupVbs -and (Test-Path $StartupVbs)))
  Write-Host ('Claude log dirs: ' + ((Get-ClaudeLogDirs (Load-Config)) -join '; '))
  if (Test-Path $LogFile) { Get-Content $LogFile -Tail 15 }
  exit 0
}

if ($Uninstall) {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*ceo-hub-usage-reporter.ps1*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  if ($StartupVbs -and (Test-Path $StartupVbs)) { Remove-Item $StartupVbs -Force }
  Write-Host "Reporter stopped and auto start removed. (Token, config and log stay in $BaseDir)"
  exit 0
}

$cfg = Load-Config

if ($Worker) {
  # One-shot manual / hook report
  $body = @{ worker = $Worker; by = 'usage-reporter' }
  if ($Clear) { $body.clear = $true }
  if ($Limited) { $body.limited = $true }
  if ($ResetAt) { $body.resetAt = $ResetAt }
  if ($RemainingPercent -ge 0) { $body.remainingPercent = $RemainingPercent }
  if ($Note) { $body.note = $Note }
  if ((-not $Clear) -and (-not $Limited) -and (-not $ResetAt) -and ($RemainingPercent -lt 0)) { $body.limited = $false }
  $auth = Get-HubAuth $true
  $res = Send-UsageSnapshot -Auth $auth -BaseUrl $cfg.hubBaseUrl -Body $body
  if ($res.Ok) { Write-Log "manual $Worker snapshot sent (HTTP $($res.Status), auth=$($auth.Source))"; exit 0 }
  Write-Log "manual $Worker snapshot failed (HTTP $($res.Status)): $($res.Error)"
  exit 1
}

if ($Install) {
  if ($PSCommandPath -ne $Target) { Copy-Item $PSCommandPath $Target -Force }
  $auth = Get-HubAuth $true
  Write-Host "Auth: $($auth.Source)"
  if (-not (Test-Path $ConfigFile)) {
    @{ hubBaseUrl = $cfg.hubBaseUrl; claudeTokenBudget5h = 0; claudeLogDirs = @(); asideTaskLogDir = $AsideTaskDir } | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
  }
  $DryRun = $true
  Invoke-ReportCycle -Cfg $cfg -Auth $auth -Force $true
  $DryRun = $false
  if (-not $StartupVbs) { throw 'Windows Startup folder not found; cannot register auto start.' }
  $vbs = 'Set WshShell = CreateObject("WScript.Shell")' + "`r`n" + 'WshShell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + $Target + '""", 0, False' + "`r`n"
  Set-Content -Path $StartupVbs -Value $vbs -Encoding ASCII
  Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$StartupVbs`""
  Write-Host "Installed. Reports every $IntervalMinutes min in background and at every Windows login."
  Write-Host "Log: $LogFile  /  Config: $ConfigFile"
  exit 0
}

if ($Once -or $DryRun) {
  $auth = $null
  if (-not $DryRun) { $auth = Get-HubAuth $false }
  Invoke-ReportCycle -Cfg $cfg -Auth $auth -Force $true
  exit 0
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\CeoHubUsageReporterMutex')
if (-not $mutex.WaitOne(0)) { Write-Log 'Reporter is already running. Exiting.'; exit 0 }
try {
  Write-Log "Reporter started (every $IntervalMinutes min, heartbeat $HeartbeatMinutes min)"
  while ($true) {
    try {
      $cfg = Load-Config
      $auth = Get-HubAuth $false
      Invoke-ReportCycle -Cfg $cfg -Auth $auth -Force $false
    } catch {
      Write-Log "Report cycle error: $($_.Exception.Message)"
    }
    Start-Sleep -Seconds ([Math]::Max(60, $IntervalMinutes * 60))
  }
} finally {
  try { $mutex.ReleaseMutex() } catch { }
  $mutex.Dispose()
}
