# Reporter tests. No Pester (CONTRIBUTING.md): a script of our own.
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test-reporter.ps1 [-Filter <text>] [-Keep]
#
# Each test launches reporter.ps1 the way Claude Code does: one powershell.exe per event, with the
# JSON on stdin. Writes to a temporary folder (PROJECTS_MONITOR_ROOT), never to the real one.

param(
    [string]$Filter = '',
    [switch]$Keep
)

$ErrorActionPreference = 'Stop'
$Reporter = Join-Path $PSScriptRoot 'reporter.ps1'
$Fixtures = Join-Path (Split-Path -Parent $PSScriptRoot) 'test\fixtures'
$Root = Join-Path ([IO.Path]::GetTempPath()) ('projects-monitor-test-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$Sessions = Join-Path $Root 'sessions'
$Utf8 = New-Object Text.UTF8Encoding($false)
$FixtureSid = '00000000-0000-4000-8000-000000000001'
$ProjectDir = 'C:\Users\user\Projects\demo ñ'
$T0 = [DateTime]::UtcNow
$script:Failures = @()
$script:Passed = 0

function T([double]$seconds) { $T0.AddSeconds($seconds).ToString('o') }
function New-Sid { [guid]::NewGuid().ToString() }

function Get-Fixture([string]$name, [string]$sid, [hashtable]$set) {
    $text = [IO.File]::ReadAllText((Join-Path $Fixtures "$name.json"), $Utf8).Replace($FixtureSid, $sid)
    if (-not $set) { return $text }
    $obj = $text | ConvertFrom-Json
    foreach ($k in $set.Keys) { $obj | Add-Member -NotePropertyName $k -NotePropertyValue $set[$k] -Force }
    return $obj | ConvertTo-Json -Depth 10
}

function Start-Reporter([string]$json, [hashtable]$envVars, [string]$reporterPath = $Reporter) {
    $psi = New-Object Diagnostics.ProcessStartInfo 'powershell.exe'
    $psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$reporterPath`""
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    # The tests may run inside Claude Code: the inherited environment is cleaned.
    foreach ($k in @($psi.EnvironmentVariables.Keys)) {
        if ($k -match '^(CLAUDE_|PROJECTS_MONITOR_|TERM_PROGRAM$)') { $psi.EnvironmentVariables.Remove($k) }
    }
    $vars = @{
        PROJECTS_MONITOR_ROOT  = $Root
        PROJECTS_MONITOR_DEBUG = '1'
        CLAUDE_PROJECT_DIR     = $ProjectDir
        CLAUDE_PID             = [string]$PID
        PROJECTS_MONITOR_WINDOW = 'window-test'
        TERM_PROGRAM           = 'vscode'
    }
    if ($envVars) { foreach ($k in $envVars.Keys) { $vars[$k] = $envVars[$k] } }
    foreach ($k in $vars.Keys) {
        if ($null -ne $vars[$k]) { $psi.EnvironmentVariables[$k] = [string]$vars[$k] }
    }

    $p = [Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEndAsync()
    $err = $p.StandardError.ReadToEndAsync()
    $bytes = $Utf8.GetBytes($json)
    $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $p.StandardInput.Close()
    return @{ Process = $p; Out = $out; Err = $err }
}

function Wait-Reporter($r) {
    if (-not $r.Process.WaitForExit(30000)) { $r.Process.Kill(); throw 'reporter timeout (30 s)' }
    $r.Process.WaitForExit()
    $stdout = $r.Out.Result
    $stderr = $r.Err.Result
    if ($r.Process.ExitCode -ne 0) { throw "exit code $($r.Process.ExitCode)" }
    if ($stdout.Length -gt 0) { throw "reporter wrote to stdout: '$stdout'" }
    if ($stderr.Trim().Length -gt 0) { throw "reporter wrote to stderr: '$stderr'" }
}

# Sends a fixture. $time sets the event time; without $time the process time is used.
function Send([string]$fixture, [string]$sid, [string]$time, [hashtable]$envVars, [hashtable]$set) {
    $vars = @{}
    if ($envVars) { foreach ($k in $envVars.Keys) { $vars[$k] = $envVars[$k] } }
    if ($time) { $vars.PROJECTS_MONITOR_EVENT_TIME = $time }
    Wait-Reporter (Start-Reporter (Get-Fixture $fixture $sid $set) $vars)
}

function Get-SessionText([string]$sid) {
    $path = Join-Path $Sessions "$sid.json"
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    return [IO.File]::ReadAllText($path, $Utf8)
}

function Get-Session([string]$sid) {
    $text = Get-SessionText $sid
    if ($null -eq $text) { return $null }
    return $text | ConvertFrom-Json
}

$History = Join-Path $Root 'time\claude'

function Get-HistoryPath([string]$sid) { Join-Path $History "$sid.jsonl" }

# Lines of the session's history (D43), already parsed. Empty if there is no file.
function Get-History([string]$sid) {
    $path = Get-HistoryPath $sid
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return @() }
    $text = [IO.File]::ReadAllText($path, $Utf8)
    return @($text.Split("`n") | Where-Object { $_ } | ForEach-Object { $_ | ConvertFrom-Json })
}

function Get-HistoryStates([string]$sid) { (@(Get-History $sid) | ForEach-Object { $_.state }) -join ',' }

function Assert-Equal($actual, $expected, [string]$what) {
    if ("$actual" -cne "$expected") { throw "${what}: expected '$expected', got '$actual'" }
}

function Assert-True($cond, [string]$what) {
    if (-not $cond) { throw $what }
}

function Test([string]$name, [scriptblock]$body) {
    if ($Filter -and $name -notlike "*$Filter*") { return }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        & $body
        $script:Passed++
        Write-Host ('  PASS  {0}  ({1:N1} s)' -f $name, $sw.Elapsed.TotalSeconds) -ForegroundColor Green
    } catch {
        $script:Failures += "${name}: $($_.Exception.Message)"
        Write-Host ('  FAIL  {0}  {1}' -f $name, $_.Exception.Message) -ForegroundColor Red
    }
}

Write-Host "Reporter: $Reporter"
Write-Host "Root:     $Root"
Write-Host ''

# ---------------------------------------------------------------------------------------------

Test 'SessionStart registers an idle session with project and host' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1)
    $s = Get-Session $sid
    Assert-Equal $s.version 1 'version'
    Assert-Equal $s.sessionId $sid 'sessionId'
    Assert-Equal $s.state 'idle' 'state'
    Assert-Equal $s.reason 'startup' 'reason'
    Assert-Equal $s.projectDir $ProjectDir 'projectDir'
    Assert-Equal $s.projectName 'demo ñ' 'projectName'
    Assert-Equal $s.cwd $ProjectDir 'cwd'
    Assert-Equal $s.model 'claude-opus-5-5' 'model'
    Assert-Equal $s.createdAt (T 1) 'createdAt'
    Assert-Equal $s.updatedAt (T 1) 'updatedAt'
    Assert-Equal $s.backgroundTasks 0 'backgroundTasks'
    Assert-Equal $s.lastEvent 'SessionStart' 'lastEvent'
    Assert-Equal $s.host.windowId 'window-test' 'host.windowId'
    Assert-Equal $s.host.termProgram 'vscode' 'host.termProgram'
    Assert-Equal $s.host.claudePid $PID 'host.claudePid'
    $expectedStart = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o')
    Assert-Equal $s.host.claudeStartedAt $expectedStart 'host.claudeStartedAt (CLAUDE_PID, no $pid)'
    $expectedParent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
    Assert-Equal $s.host.parentPid $expectedParent 'host.parentPid'
}

Test 'Window id: CLAUDE_MONITOR_WINDOW is a fallback for PROJECTS_MONITOR_WINDOW (D56)' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1) @{ PROJECTS_MONITOR_WINDOW = $null; CLAUDE_MONITOR_WINDOW = 'window-old' }
    Assert-Equal (Get-Session $sid).host.windowId 'window-old' 'old variable alone'
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1) @{ CLAUDE_MONITOR_WINDOW = 'window-old' }
    Assert-Equal (Get-Session $sid).host.windowId 'window-test' 'new variable wins'
}

Test 'Full turn: prompt, permission, tools, stop, end' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1)
    Send 'UserPromptSubmit' $sid (T 2)
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'after prompt'
    Assert-Equal $s.promptId '11111111-1111-4111-8111-111111111111' 'promptId'
    Assert-Equal $s.permissionMode 'default' 'permissionMode'
    Assert-True (-not ((Get-SessionText $sid) -match 'user text')) 'prompt text must not be stored'

    Send 'PreToolUse.Bash' $sid (T 3)
    Assert-Equal (Get-Session $sid).updatedAt (T 2) 'PreToolUse(Bash) must be ignored'

    Send 'PermissionRequest.Bash' $sid (T 4)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_permission' 'after PermissionRequest'
    Assert-Equal $s.tool 'Bash' 'tool'
    Assert-Equal $s.reason 'Bash' 'reason'
    Assert-Equal $s.message 'Claude needs your permission to use Bash: Run tests' 'message'

    Send 'Notification.permission_prompt' $sid (T 10)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_permission' 'after permission_prompt'
    Assert-Equal $s.reason 'Bash' 'reason kept after notification'
    Assert-Equal $s.message 'Claude needs your permission to use Bash: Run tests' 'message kept after notification'
    Assert-Equal $s.updatedAt (T 4) 'permission_prompt echo must not write (same dedupe key)'

    Send 'PostToolBatch' $sid (T 12)
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'after PostToolBatch'
    Assert-Equal $s.tool '' 'tool cleared'
    Assert-Equal $s.message '' 'message cleared'

    Send 'Stop' $sid (T 15)
    $s = Get-Session $sid
    Assert-Equal $s.state 'idle' 'after Stop'
    Assert-Equal $s.lastAssistantMessage 'Done: the tests pass. Next up: the café menu? 🚀' 'lastAssistantMessage (UTF-8)'
    Assert-Equal $s.backgroundTasks 0 'backgroundTasks'

    $hostBefore = $s.host | ConvertTo-Json -Compress
    Send 'SessionEnd' $sid (T 20) @{ CLAUDE_PID = '999999' }
    $s = Get-Session $sid
    Assert-Equal $s.state 'ended' 'after SessionEnd'
    Assert-Equal $s.reason 'other' 'SessionEnd reason'
    Assert-Equal ($s.host | ConvertTo-Json -Compress) $hostBefore 'SessionEnd must not touch host'
    Assert-Equal $s.createdAt (T 1) 'createdAt preserved'
}

Test 'Sequence with real process start times (no override)' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid
    Send 'UserPromptSubmit' $sid
    Send 'Stop' $sid
    $s = Get-Session $sid
    Assert-Equal $s.state 'idle' 'state'
    Assert-True ([DateTime]::Parse($s.updatedAt).ToUniversalTime() -gt [DateTime]::Parse($s.createdAt).ToUniversalTime()) 'updatedAt > createdAt'
    Assert-True ($s.updatedAt -match '\.\d{7}Z$') "updatedAt with 7 decimals in UTC: $($s.updatedAt)"
}

Test 'permission_prompt without a prior PermissionRequest still marks needs_permission' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Send 'Notification.permission_prompt' $sid (T 7)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_permission' 'state'
    Assert-Equal $s.reason 'permission_prompt' 'reason'
    Assert-Equal $s.updatedAt (T 7) 'written'
}

Test 'AskUserQuestion: needs_answer, and permission_prompt does not degrade it' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Send 'PreToolUse.AskUserQuestion' $sid (T 2)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_answer' 'after PreToolUse'
    Assert-Equal $s.message 'Which database should we use — Postgres or SQLite?' 'message = question'
    Send 'PermissionRequest.AskUserQuestion' $sid (T 2.03)
    Assert-Equal (Get-Session $sid).state 'needs_answer' 'after PermissionRequest(AskUserQuestion)'
    Send 'Notification.permission_prompt.ask' $sid (T 8)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_answer' 'after permission_prompt'
    Assert-Equal $s.message 'Which database should we use — Postgres or SQLite?' 'message kept'
    Assert-Equal $s.updatedAt (T 2.03) 'permission_prompt echo must not write'
    Send 'PostToolBatch' $sid (T 30)
    Assert-Equal (Get-Session $sid).state 'working' 'answered'
}

Test 'ExitPlanMode permission maps to needs_answer' {
    $sid = New-Sid
    Send 'PermissionRequest.ExitPlanMode' $sid (T 1)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_answer' 'state'
    Assert-Equal $s.tool 'ExitPlanMode' 'tool'
    Assert-Equal $s.permissionMode 'plan' 'permissionMode'
}

Test 'idle_prompt does not degrade needs_permission, but sets idle otherwise' {
    $sid = New-Sid
    Send 'PermissionRequest.Bash' $sid (T 1)
    Send 'Notification.idle_prompt' $sid (T 70)
    Assert-Equal (Get-Session $sid).state 'needs_permission' 'needs_permission kept'
    Send 'PostToolBatch' $sid (T 80)
    Send 'Notification.idle_prompt' $sid (T 90)
    Assert-Equal (Get-Session $sid).state 'idle' 'idle from working'
}

Test 'elicitation_dialog maps to needs_answer' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Send 'Notification.elicitation_dialog' $sid (T 2)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_answer' 'state'
    Assert-Equal $s.message 'MCP server requests input' 'message'
}

Test 'Unlisted notification types and unknown events are ignored' {
    $sid = New-Sid
    Send 'Notification.auth_success' $sid (T 1)
    Assert-True ($null -eq (Get-Session $sid)) 'no file for auth_success'
    Send 'UserPromptSubmit' $sid (T 2)
    Send 'Notification.auth_success' $sid (T 3)
    Send 'Stop' $sid (T 4) $null @{ hook_event_name = 'SubagentStop' }
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'state unchanged'
    Assert-Equal $s.updatedAt (T 2) 'not rewritten'
}

Test 'Stop counts background tasks' {
    $sid = New-Sid
    Send 'Stop.background' $sid (T 1)
    $s = Get-Session $sid
    Assert-Equal $s.state 'idle' 'state'
    Assert-Equal $s.backgroundTasks 2 'backgroundTasks'
    Send 'Stop.background' $sid (T 2) $null @{ background_tasks = @(@{ id = 't1' }) }
    Assert-Equal (Get-Session $sid).backgroundTasks 1 'single background task'
    Send 'Stop' $sid (T 3)
    Assert-Equal (Get-Session $sid).backgroundTasks 0 'no background tasks'
}

Test 'StopFailure maps to error with reason and message' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Send 'StopFailure' $sid (T 2)
    $s = Get-Session $sid
    Assert-Equal $s.state 'error' 'state'
    Assert-Equal $s.reason 'rate_limit' 'reason'
    Assert-Equal $s.message 'Claude usage limit reached. Your limit will reset at 5pm.' 'message'
}

Test 'transcript_path is stored as transcriptPath' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Assert-Equal (Get-Session $sid).transcriptPath "C:\Users\user\.claude\projects\C--Users-user-Projects-demo\$sid.jsonl" 'transcriptPath'
}

Test 'Auto compaction mid-turn: working (compact) and back to working; SessionStart(compact) keeps it' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Send 'PreCompact' $sid (T 2)
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'state during compaction'
    Assert-Equal $s.reason 'compact' 'reason'
    Assert-Equal $s.stateBeforeCompact 'working' 'stateBeforeCompact'
    Send 'SessionStart.compact' $sid (T 3)
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'SessionStart(compact) keeps the state'
    Assert-Equal $s.reason 'compact' 'SessionStart(compact) keeps the reason'
    Send 'PostCompact' $sid (T 4)
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'back to working'
    Assert-Equal $s.reason 'compacted' 'reason after'
    Assert-Equal $s.stateBeforeCompact '' 'stateBeforeCompact cleared'
}

Test 'Idle compaction returns to idle; manual /compact ends idle' {
    $sid = New-Sid
    Send 'Stop' $sid (T 1)
    Send 'PreCompact' $sid (T 2)
    Assert-Equal (Get-Session $sid).state 'working' 'compacting'
    Send 'PostCompact' $sid (T 3)
    Assert-Equal (Get-Session $sid).state 'idle' 'auto from idle'
    Send 'PreCompact' $sid (T 4) $null @{ trigger = 'manual' }
    Send 'PostCompact' $sid (T 5) $null @{ trigger = 'manual' }
    Assert-Equal (Get-Session $sid).state 'idle' 'manual'
}

Test 'PreCompact does not touch needs_*; PostCompact(auto) without PreCompact is ignored' {
    $sid = New-Sid
    Send 'PermissionRequest.Bash' $sid (T 1)
    Send 'PreCompact' $sid (T 2)
    Assert-Equal (Get-Session $sid).state 'needs_permission' 'needs_permission kept'
    Send 'PostCompact' $sid (T 3)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_permission' 'still needs_permission'
    Assert-Equal $s.updatedAt (T 1) 'not rewritten'
}

Test 'SessionStart(compact) registers a new session as idle' {
    $sid = New-Sid
    Send 'SessionStart.compact' $sid (T 1)
    Assert-Equal (Get-Session $sid).state 'idle' 'state'
}

Test 'Quota notifications: fired -> working, stale -> needs_answer, disabled -> error' {
    $sid = New-Sid
    Send 'StopFailure' $sid (T 1)
    Send 'Notification.quota_auto_resume_fired' $sid (T 2)
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'fired'
    Assert-Equal $s.reason 'quota_auto_resume_fired' 'reason'
    Send 'Notification.quota_auto_resume_stale' $sid (T 3)
    $s = Get-Session $sid
    Assert-Equal $s.state 'needs_answer' 'stale'
    Assert-Equal $s.message 'Usage limit reset while your computer was asleep. Press Enter to continue.' 'message'
    Send 'Notification.quota_auto_resume_disabled' $sid (T 4)
    Assert-Equal (Get-Session $sid).state 'error' 'disabled'
}

Test 'Out-of-order: older event is discarded, equal time is applied' {
    $sid = New-Sid
    Send 'Stop' $sid (T 10)
    Send 'PermissionRequest.Bash' $sid (T 9)
    $s = Get-Session $sid
    Assert-Equal $s.state 'idle' 'older PermissionRequest discarded'
    Assert-Equal $s.updatedAt (T 10) 'updatedAt unchanged'
    Send 'PostToolBatch' $sid (T 10)
    Assert-Equal (Get-Session $sid).state 'working' 'equal time applied'
}

Test 'Out-of-order with sub-millisecond precision' {
    $sid = New-Sid
    $a = $T0.AddSeconds(5).AddTicks(1).ToString('o')
    $b = $T0.AddSeconds(5).AddTicks(2).ToString('o')
    Send 'Stop' $sid $b
    Send 'PermissionRequest.Bash' $sid $a
    Assert-Equal (Get-Session $sid).state 'idle' '1 tick older is discarded'
}

Test 'resume recomputes host when the Claude process changes' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1)
    $other = Start-Process powershell.exe -ArgumentList '-NoProfile', '-Command', 'Start-Sleep 30' -WindowStyle Hidden -PassThru
    try {
        Send 'SessionStart.resume' $sid (T 2) @{ CLAUDE_PID = [string]$other.Id }
        $s = Get-Session $sid
        Assert-Equal $s.reason 'resume' 'reason'
        Assert-Equal $s.host.claudePid $other.Id 'claudePid recomputed'
        Assert-Equal $s.host.claudeStartedAt $other.StartTime.ToUniversalTime().ToString('o') 'claudeStartedAt recomputed'
        Assert-Equal $s.model 'claude-opus-5-5' 'model kept when resume omits it'
        Assert-Equal $s.createdAt (T 1) 'createdAt kept'
        Send 'UserPromptSubmit' $sid (T 3) @{ CLAUDE_PID = [string]$PID }
        Assert-Equal (Get-Session $sid).host.claudePid $PID 'claudePid changes on a non-SessionStart event too'
    } finally {
        Stop-Process -Id $other.Id -Force -ErrorAction SilentlyContinue
    }
}

Test 'Without CLAUDE_PID, the reporter parent is used' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1) @{ CLAUDE_PID = $null }
    Assert-Equal (Get-Session $sid).host.claudePid $PID 'claudePid = parent of reporter (this script)'
}

Test 'Without CLAUDE_PROJECT_DIR, cwd is the project' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1) @{ CLAUDE_PROJECT_DIR = $null } @{ cwd = 'D:\work\other-project\' }
    $s = Get-Session $sid
    Assert-Equal $s.projectDir 'D:\work\other-project' 'projectDir without trailing slash'
    Assert-Equal $s.projectName 'other-project' 'projectName'
}

Test 'Text is truncated without breaking emojis' {
    $sid = New-Sid
    $long = ('a' * 498) + '🦤🦤🦤'
    Send 'Stop' $sid (T 1) $null @{ last_assistant_message = $long }
    $msg = (Get-Session $sid).lastAssistantMessage
    Assert-True ($msg.Length -le 500) "length $($msg.Length) <= 500"
    Assert-True ($msg.EndsWith([string][char]0x2026)) 'ends with ellipsis'
    Assert-True (-not [char]::IsHighSurrogate($msg[$msg.Length - 2])) 'no dangling surrogate'
    Send 'PermissionRequest.Bash' $sid (T 2) $null @{ tool_input = @{ command = ('x' * 1000) } }
    Assert-True ((Get-Session $sid).message.Length -le 300) 'message <= 300'
}

Test 'UTF-8 round trip and no BOM' {
    $sid = New-Sid
    $text = 'Accents áéíóú ñÑ ¿¡ emoji 🦤🚀 中文 "quotes" \ backslash'
    Send 'Stop' $sid (T 1) $null @{ last_assistant_message = $text }
    Assert-Equal (Get-Session $sid).lastAssistantMessage $text 'text'
    $bytes = [IO.File]::ReadAllBytes((Join-Path $Sessions "$sid.json"))
    Assert-True (-not ($bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)) 'no BOM'
}

Test 'Unknown fields are preserved, including nested ones' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1)
    $path = Join-Path $Sessions "$sid.json"
    $obj = Get-Session $sid
    $obj | Add-Member -NotePropertyName 'future' -NotePropertyValue ([pscustomobject]@{ a = [pscustomobject]@{ b = [pscustomobject]@{ c = 1 } } })
    $obj.host | Add-Member -NotePropertyName 'extra' -NotePropertyValue 'x'
    [IO.File]::WriteAllText($path, ($obj | ConvertTo-Json -Depth 10), $Utf8)
    Send 'UserPromptSubmit' $sid (T 2)
    $s = Get-Session $sid
    Assert-Equal $s.future.a.b.c 1 'nested unknown field'
    Assert-Equal $s.host.extra 'x' 'unknown host field'
    Assert-Equal $s.state 'working' 'state'
}

Test 'Corrupt file is rewritten keeping createdAt' {
    $sid = New-Sid
    [void][IO.Directory]::CreateDirectory($Sessions)
    $created = (T -100)
    [IO.File]::WriteAllText((Join-Path $Sessions "$sid.json"), "{ `"createdAt`": `"$created`", `"state`": `"work", $Utf8)
    Send 'UserPromptSubmit' $sid (T 1)
    $s = Get-Session $sid
    Assert-Equal $s.state 'working' 'state'
    Assert-Equal $s.createdAt $created 'createdAt rescued'
}

Test 'Invalid session_id is rejected (no path traversal)' {
    Send 'UserPromptSubmit' '..\..\evil' (T 1)
    Assert-True (-not (Test-Path (Join-Path $Root 'evil.json'))) 'nothing outside sessions'
    Assert-True (-not (Test-Path (Join-Path ([IO.Path]::GetTempPath()) 'evil.json'))) 'nothing in temp'
}

Test 'Malformed PostToolBatch falls back to identity fields' {
    $sid = New-Sid
    Send 'PermissionRequest.Bash' $sid (T 1)
    $json = (Get-Fixture 'PostToolBatch' $sid).TrimEnd().TrimEnd('}') + ', "tool_calls": [ { "broken'
    Wait-Reporter (Start-Reporter $json @{ PROJECTS_MONITOR_EVENT_TIME = (T 2) })
    Assert-Equal (Get-Session $sid).state 'working' 'working via fallback'
}

Test 'Empty or non-JSON stdin exits cleanly' {
    Wait-Reporter (Start-Reporter '' @{})
    Wait-Reporter (Start-Reporter 'not json at all' @{})
}

Test 'Lock held by another process: event dropped after ~2 s, exit 0' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    $lock = [IO.File]::Open((Join-Path $Sessions "$sid.lock"), 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $sw = [Diagnostics.Stopwatch]::StartNew()
        Send 'Stop' $sid (T 2)
        $sw.Stop()
    } finally { $lock.Dispose() }
    Assert-Equal (Get-Session $sid).state 'working' 'event dropped'
    Assert-True ($sw.ElapsedMilliseconds -ge 2000) "waited $($sw.ElapsedMilliseconds) ms"
}

Test 'Lock released by another process in time: event applied' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    $lock = [IO.File]::Open((Join-Path $Sessions "$sid.lock"), 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $r = Start-Reporter (Get-Fixture 'Stop' $sid) @{ PROJECTS_MONITOR_EVENT_TIME = (T 2) }
        Start-Sleep -Milliseconds 900
    } finally { $lock.Dispose() }
    Wait-Reporter $r
    Assert-Equal (Get-Session $sid).state 'idle' 'event applied after lock release'
}

Test 'Concurrent events: newest wins, file stays valid, no tmp left' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 0)
    $events = @('PermissionRequest.Bash', 'PostToolBatch', 'Stop', 'UserPromptSubmit', 'Notification.elicitation_dialog', 'StopFailure')
    $plan = 1..12 | ForEach-Object { @{ Time = (T $_); Fixture = $events[$_ % $events.Count] } } | Sort-Object { Get-Random }
    $newest = $plan | Sort-Object { $_.Time } | Select-Object -Last 1
    $running = foreach ($e in $plan) { Start-Reporter (Get-Fixture $e.Fixture $sid) @{ PROJECTS_MONITOR_EVENT_TIME = $e.Time } }
    foreach ($r in $running) { Wait-Reporter $r }
    $s = Get-Session $sid
    Assert-Equal $s.updatedAt (T 12) 'updatedAt = newest event'
    $expected = @{ 'PermissionRequest.Bash' = 'needs_permission'; 'PostToolBatch' = 'working'; 'Stop' = 'idle'; 'UserPromptSubmit' = 'working'; 'Notification.elicitation_dialog' = 'needs_answer'; 'StopFailure' = 'error' }
    Assert-Equal $s.state $expected[$newest.Fixture] "state from $($newest.Fixture)"
    Assert-Equal $s.createdAt (T 0) 'createdAt'
    $tmp = @(Get-ChildItem $Sessions -Filter "$sid.*.tmp")
    Assert-Equal $tmp.Count 0 'tmp files left'
}

Test 'Concurrent first events of a new session (host resolved outside the lock)' {
    $sid = New-Sid
    $running = foreach ($i in 1..6) { Start-Reporter (Get-Fixture 'UserPromptSubmit' $sid) @{ PROJECTS_MONITOR_EVENT_TIME = (T $i); CLAUDE_PID = $null } }
    foreach ($r in $running) { Wait-Reporter $r }
    $s = Get-Session $sid
    Assert-Equal $s.updatedAt (T 6) 'no event lost to lock timeout'
    Assert-Equal $s.host.claudePid $PID 'claudePid'
}

# --- State history (D43) ---------------------------------------------------------------------

Test 'History: one line per state change, none for events that keep the state' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1)
    Send 'UserPromptSubmit' $sid (T 2)
    Send 'PreToolUse.Bash' $sid (T 3)                    # ignored: does not write the session
    Send 'PermissionRequest.Bash' $sid (T 4)
    Send 'Notification.permission_prompt' $sid (T 10)    # echo over needs_*: does not write
    Send 'PostToolBatch' $sid (T 12)
    Send 'PostToolBatch' $sid (T 13)                     # working -> working
    Send 'Stop' $sid (T 15)
    Send 'Notification.idle_prompt' $sid (T 16)          # idle -> idle (reason changes)
    Send 'SessionEnd' $sid (T 20)
    Assert-Equal (Get-HistoryStates $sid) 'idle,working,needs_permission,working,idle,ended' 'states'

    $h = Get-History $sid
    Assert-Equal (($h | ForEach-Object { $_.at }) -join ',') (((1, 2, 4, 12, 15, 20) | ForEach-Object { T $_ }) -join ',') 'at = updatedAt of each event'
    Assert-Equal (($h | ForEach-Object { $_.event }) -join ',') 'SessionStart,UserPromptSubmit,PermissionRequest,PostToolBatch,Stop,SessionEnd' 'event'
    Assert-Equal (($h | ForEach-Object { $_.reason }) -join ',') 'startup,prompt,Bash,tools,stop,other' 'reason'
    foreach ($l in $h) {
        Assert-Equal $l.v 1 'v'
        Assert-Equal $l.projectDir $ProjectDir 'projectDir'
        Assert-Equal $l.windowId 'window-test' 'windowId'
        $keys = ($l.PSObject.Properties | ForEach-Object { $_.Name }) -join ','
        Assert-Equal $keys 'v,at,state,reason,event,projectDir,windowId' 'keys (no message, no lastAssistantMessage)'
    }
    $text = [IO.File]::ReadAllText((Get-HistoryPath $sid), $Utf8)
    Assert-True (-not ($text -match 'user text')) 'prompt text must not be stored'
    Assert-True (-not ($text -match 'Done: the tests')) 'assistant message must not be stored'
    Assert-True (-not ($text -match 'Run tests')) 'tool detail must not be stored'
}

Test 'History: UserPromptSubmit after an Esc (state still working) adds its line' {
    # Esc fires no hooks: the file stays in working and the next prompt does not change the state.
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Send 'PostToolBatch' $sid (T 2)                      # working -> working: no line
    Send 'UserPromptSubmit' $sid (T 30)                  # new turn after the Esc
    Assert-Equal (Get-HistoryStates $sid) 'working,working' 'states'
    $h = Get-History $sid
    Assert-Equal (($h | ForEach-Object { $_.at }) -join ',') (((1, 30) | ForEach-Object { T $_ }) -join ',') 'at'
    Assert-Equal (($h | ForEach-Object { $_.event }) -join ',') 'UserPromptSubmit,UserPromptSubmit' 'event'
}

Test 'History: discarded out-of-order events add no line' {
    $sid = New-Sid
    Send 'Stop' $sid (T 10)
    Send 'PermissionRequest.Bash' $sid (T 9)
    Send 'UserPromptSubmit' $sid (T 5)
    Assert-Equal (Get-HistoryStates $sid) 'idle' 'only the first event'
    Send 'UserPromptSubmit' $sid (T 11)
    Assert-Equal (Get-HistoryStates $sid) 'idle,working' 'newer event appended'
}

Test 'History: compaction mid-turn keeps working and adds no line' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    Send 'PreCompact' $sid (T 2)
    Send 'SessionStart.compact' $sid (T 3)
    Send 'PostCompact' $sid (T 4)
    Assert-Equal (Get-HistoryStates $sid) 'working' 'states'
}

Test 'History: corrupt session file counts as no previous state' {
    $sid = New-Sid
    [void][IO.Directory]::CreateDirectory($Sessions)
    [IO.File]::WriteAllText((Join-Path $Sessions "$sid.json"), '{ "state": "work', $Utf8)
    Send 'UserPromptSubmit' $sid (T 1)
    Assert-Equal (Get-HistoryStates $sid) 'working' 'line written'
}

Test 'History: UTF-8 without BOM, one JSON object per line' {
    $sid = New-Sid
    Send 'SessionStart.startup' $sid (T 1)
    Send 'UserPromptSubmit' $sid (T 2)
    $bytes = [IO.File]::ReadAllBytes((Get-HistoryPath $sid))
    Assert-True (-not ($bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)) 'no BOM'
    Assert-Equal $bytes[$bytes.Length - 1] 10 'ends with LF'
    $text = [IO.File]::ReadAllText((Get-HistoryPath $sid), $Utf8)
    $lines = @($text.Split("`n") | Where-Object { $_ })
    Assert-Equal $lines.Count 2 'two lines'
    foreach ($l in $lines) { Assert-True ($l.StartsWith('{"v":1,') -and $l.EndsWith('}')) "single-line object: $l" }
    Assert-Equal (Get-History $sid)[0].projectDir $ProjectDir 'projectDir with ñ round-trips'
}

Test 'History: SessionEnd appends its line within the hook budget' {
    $sid = New-Sid
    Send 'UserPromptSubmit' $sid (T 1)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    Send 'SessionEnd' $sid (T 2)
    $sw.Stop()
    Assert-Equal (Get-HistoryStates $sid) 'working,ended' 'states'
    Assert-Equal (Get-History $sid)[1].projectDir $ProjectDir 'projectDir kept from the session file'
    Assert-True ($sw.ElapsedMilliseconds -lt 5000) "SessionEnd took $($sw.ElapsedMilliseconds) ms (timeout: 5 s)"
}

Test 'History: a failed append does not block the session update' {
    $sid = New-Sid
    [void][IO.Directory]::CreateDirectory((Get-HistoryPath $sid))   # a directory instead of the file
    Send 'UserPromptSubmit' $sid (T 1)
    Assert-Equal (Get-Session $sid).state 'working' 'session written'
    $logText = [IO.File]::ReadAllText((Join-Path $Root 'logs\reporter.log'), $Utf8)
    Assert-True ($logText -match "history append failed for $sid") 'failure logged'
}

# ---------------------------------------------------------------------------------------------

Test 'User profile with a space and non-ASCII characters: installed copy, default root from USERPROFILE (D61)' {
    $userHome = Join-Path $Root 'home\José Pérez'
    $pmRoot = Join-Path $userHome '.claude\projects-monitor'
    [void][IO.Directory]::CreateDirectory($pmRoot)
    $copy = Join-Path $pmRoot 'reporter.ps1'
    [IO.File]::WriteAllBytes($copy, [IO.File]::ReadAllBytes($Reporter))
    $sid = New-Sid
    # No PROJECTS_MONITOR_ROOT: the reporter resolves its root from USERPROFILE, as in a real install.
    $vars = @{ USERPROFILE = $userHome; PROJECTS_MONITOR_ROOT = $null; PROJECTS_MONITOR_EVENT_TIME = (T 900) }
    Wait-Reporter (Start-Reporter (Get-Fixture 'SessionStart.startup' $sid) $vars $copy)
    $vars.PROJECTS_MONITOR_EVENT_TIME = (T 901)
    Wait-Reporter (Start-Reporter (Get-Fixture 'UserPromptSubmit' $sid) $vars $copy)
    $file = Join-Path $pmRoot "sessions\$sid.json"
    Assert-True (Test-Path -LiteralPath $file) "session written under $pmRoot"
    $s = [IO.File]::ReadAllText($file, $Utf8) | ConvertFrom-Json
    Assert-Equal $s.state 'working' 'state'
    Assert-Equal $s.projectDir $ProjectDir 'projectDir'
    Assert-True (Test-Path -LiteralPath (Join-Path $pmRoot "time\claude\$sid.jsonl")) 'history written under the same root'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $Sessions "$sid.json"))) 'nothing in the test root'
    $profileLog = Join-Path $pmRoot 'logs\reporter.log'
    if (Test-Path -LiteralPath $profileLog) {
        $errors = @(Get-Content -LiteralPath $profileLog -Encoding UTF8 | Where-Object { $_ -match '\] error: ' })
        Assert-Equal $errors.Count 0 ("unexpected errors:`n" + ($errors -join "`n"))
    }
}

# ---------------------------------------------------------------------------------------------

$log =Join-Path $Root 'logs\reporter.log'
Test 'Debug log has no errors and never contains prompt text' {
    if (-not (Test-Path $log)) { return }
    $lines = @(Get-Content $log -Encoding UTF8)
    $errors = @($lines | Where-Object { $_ -match '\] error: ' })
    Assert-Equal $errors.Count 0 ("unexpected errors:`n" + ($errors -join "`n"))
    Assert-True (-not ($lines -match 'user text')) 'prompt text leaked into the debug log'
    Assert-True (($lines | Where-Object { $_ -notmatch '^\d{4}-\d\d-\d\dT' }).Count -eq 0) 'every log entry is a single line'
}

Write-Host ''
$total = $script:Passed + $script:Failures.Count
if ($script:Failures.Count -eq 0) {
    Write-Host "OK: $script:Passed/$total tests passed" -ForegroundColor Green
} else {
    Write-Host "FAILED: $($script:Failures.Count)/$total" -ForegroundColor Red
    $script:Failures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
}

if ($Keep) { Write-Host "Kept: $Root" }
else { Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue }

exit $script:Failures.Count
