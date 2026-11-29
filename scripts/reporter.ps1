# Projects Monitor reporter.
# Contract: docs/architecture.md, sections 3.3, 4 and 5.
#
# - One process per hook event. Reads the event JSON from stdin (UTF-8).
# - Writes %USERPROFILE%\.claude\projects-monitor\sessions\<session_id>.json
#   with a per-session lock + tmp + File.Replace.
# - If the state changes, appends a line to time\claude\<session_id>.jsonl (D43).
# - Never writes to stdout and always exits with 0.
#
# Environment variables:
#   CLAUDE_PROJECT_DIR, CLAUDE_PID, PROJECTS_MONITOR_WINDOW, TERM_PROGRAM  (set by Claude / the extension)
#   CLAUDE_MONITOR_WINDOW             old name of PROJECTS_MONITOR_WINDOW (fallback, D56)
#   PROJECTS_MONITOR_DEBUG=1          errors and discards to logs\reporter.log
#   PROJECTS_MONITOR_ROOT             alternative root folder (tests)
#   PROJECTS_MONITOR_EVENT_TIME       ISO 8601 event time instead of the process time (tests)

$ErrorActionPreference = 'Stop'

$script:Utf8 = New-Object Text.UTF8Encoding($false)
$script:Root = if ($env:PROJECTS_MONITOR_ROOT) { $env:PROJECTS_MONITOR_ROOT } else { Join-Path $env:USERPROFILE '.claude\projects-monitor' }
$script:Debug = $env:PROJECTS_MONITOR_DEBUG -eq '1'

$AskTools = @('AskUserQuestion', 'ExitPlanMode')
$QuotaTypes = @('quota_auto_resume_fired', 'quota_auto_resume_stale', 'quota_auto_resume_disabled')
$NotificationTypes = @('permission_prompt', 'idle_prompt', 'elicitation_dialog', 'agent_needs_input') + $QuotaTypes
$MessageMax = 300
$AssistantMax = 500

# Canonical key order (architecture.md 4.2). Unknown keys are appended at the end.
$SchemaKeys = @('version', 'sessionId', 'projectDir', 'projectName', 'cwd', 'sessionTitle', 'model',
    'permissionMode', 'state', 'reason', 'tool', 'message', 'lastAssistantMessage', 'lastEvent',
    'promptId', 'transcriptPath', 'createdAt', 'updatedAt', 'backgroundTasks', 'stateBeforeCompact', 'host')
$HostKeys = @('termProgram', 'windowId', 'claudePid', 'claudeStartedAt', 'parentPid')

function Write-DebugLog([string]$text) {
    if (-not $script:Debug) { return }
    try {
        $dir = Join-Path $script:Root 'logs'
        [void][IO.Directory]::CreateDirectory($dir)
        $line = '{0} [{1}] {2}{3}' -f [DateTime]::UtcNow.ToString('o'), $PID, $text, [Environment]::NewLine
        [IO.File]::AppendAllText((Join-Path $dir 'reporter.log'), $line, $script:Utf8)
    } catch { }
}

function Get-Prop($obj, [string]$name) {
    if ($null -eq $obj) { return $null }
    $p = $obj.PSObject.Properties[$name]
    if ($p) { return $p.Value }
    return $null
}

function Limit-Text($value, [int]$max) {
    if ($null -eq $value) { return $null }
    $s = ([string]$value).Trim()
    if ($s.Length -eq 0) { return $null }
    if ($s.Length -le $max) { return $s }
    $cut = $max - 1
    if ([char]::IsHighSurrogate($s[$cut - 1])) { $cut-- }   # do not split an emoji
    return $s.Substring(0, $cut) + [char]0x2026
}

function ConvertTo-Utc([string]$iso) {
    if (-not $iso) { return $null }
    try {
        return [DateTime]::Parse($iso, [Globalization.CultureInfo]::InvariantCulture,
            [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    } catch { return $null }
}

function Get-EventTime {
    if ($env:PROJECTS_MONITOR_EVENT_TIME) {
        $t = ConvertTo-Utc $env:PROJECTS_MONITOR_EVENT_TIME
        if ($t) { return $t }
    }
    # Process creation time, not now: PowerShell startup varies (architecture.md 3.3, rule 1).
    return [Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime()
}

function Get-ParentPid([int]$processId) {
    try {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -Property ParentProcessId
        if ($p) { return [int]$p.ParentProcessId }
    } catch { }
    return $null
}

function Resolve-ClaudeHost {
    $claudePid = $null
    if ($env:CLAUDE_PID -match '^\d+$') { $claudePid = [int]$env:CLAUDE_PID }
    else { $claudePid = Get-ParentPid $PID }     # the reporter's direct parent is claude.exe (spike S11)

    $startedAt = $null
    $parentPid = $null
    if ($claudePid) {
        try { $startedAt = (Get-Process -Id $claudePid).StartTime.ToUniversalTime().ToString('o') } catch { }
        $parentPid = Get-ParentPid $claudePid
    }
    return @{ claudePid = $claudePid; claudeStartedAt = $startedAt; parentPid = $parentPid }
}

# Claude's PID: on the first event, on SessionStart (resume changes the process, spike S8) or if it changed.
function Test-NeedsHost([string]$eventName, $storedPid) {
    if ($eventName -eq 'SessionEnd') { return $false }
    if ($eventName -eq 'SessionStart' -or $null -eq $storedPid) { return $true }
    return ($env:CLAUDE_PID -match '^\d+$') -and ([int]$env:CLAUDE_PID -ne $storedPid)
}

function Get-ToolDetail($toolInput) {
    foreach ($k in 'description', 'command', 'file_path', 'notebook_path', 'url', 'pattern', 'query') {
        $v = Get-Prop $toolInput $k
        if ($v -is [string] -and $v.Trim()) { return $v }
    }
    return $null
}

function Get-AskMessage([string]$tool, $toolInput) {
    if ($tool -eq 'AskUserQuestion') {
        $questions = @(Get-Prop $toolInput 'questions')
        if ($questions.Count -gt 0 -and $questions[0]) {
            $q = Get-Prop $questions[0] 'question'
            if ($q) { return $q }
        }
        return 'Claude has a question'
    }
    return 'Plan ready for review'
}

# Returns the change the event makes to the current state, or $null if nothing changes.
function Get-Transition($evt, $existing) {
    $current = [string](Get-Prop $existing 'state')
    $name = Get-Prop $evt 'hook_event_name'
    $tool = Get-Prop $evt 'tool_name'
    switch ($name) {
        'SessionStart' {
            $source = Get-Prop $evt 'source'
            # After compacting, the session stays in whatever it was (an auto-compact can happen in
            # the middle of a turn): the state is handled by PreCompact / PostCompact (architecture.md 2.1).
            if ($source -eq 'compact' -and $current -and $current -ne 'ended') { return @{} }
            return @{ state = 'idle'; reason = $source; tool = $null; message = $null; stateBeforeCompact = $null }
        }
        'PreCompact' {
            if ($current -like 'needs_*') { return $null }
            # The text ("Compacting conversation") is set by the extension from reason.
            $before = if ($current -eq 'idle' -or $current -eq 'working') { $current } else { $null }
            return @{ state = 'working'; reason = 'compact'; tool = $null; message = $null; stateBeforeCompact = $before }
        }
        'PostCompact' {
            $trigger = Get-Prop $evt 'trigger'
            $compacting = (Get-Prop $existing 'reason') -eq 'compact'
            if ($trigger -eq 'manual') { $next = 'idle' }                  # /compact: Claude is left waiting
            elseif ($compacting) {
                $before = Get-Prop $existing 'stateBeforeCompact'
                $next = if ($before -eq 'idle' -or $before -eq 'working') { $before } else { 'working' }
            } else { return $null }                                         # no PreCompact seen: unknown
            return @{ state = $next; reason = 'compacted'; tool = $null; message = $null; stateBeforeCompact = $null }
        }
        'UserPromptSubmit' {
            return @{ state = 'working'; reason = 'prompt'; tool = $null; message = $null }
        }
        'PreToolUse' {
            if ($AskTools -notcontains $tool) { return $null }
            return @{ state = 'needs_answer'; reason = $tool; tool = $tool; message = (Get-AskMessage $tool (Get-Prop $evt 'tool_input')) }
        }
        'PermissionRequest' {
            $toolInput = Get-Prop $evt 'tool_input'
            if ($AskTools -contains $tool) {
                return @{ state = 'needs_answer'; reason = $tool; tool = $tool; message = (Get-AskMessage $tool $toolInput) }
            }
            $msg = "Claude needs your permission to use $tool"
            $detail = Get-ToolDetail $toolInput
            if ($detail) { $msg = "${msg}: $detail" }
            return @{ state = 'needs_permission'; reason = $tool; tool = $tool; message = $msg }
        }
        'Notification' {
            $type = Get-Prop $evt 'notification_type'
            if ($NotificationTypes -notcontains $type) { return $null }
            $msg = Get-Prop $evt 'message'
            switch ($type) {
                'permission_prompt' {
                    # architecture.md 3.3, rule 8: it is the echo ~6 s later of the dialog already reported by
                    # PermissionRequest. Rewriting it would change updatedAt and with it the dedupe
                    # key: the same permission would be notified twice.
                    if ($current -like 'needs_*') { return $null }
                    $t = @{ state = 'needs_permission'; reason = $type; message = $msg }
                    return $t                                                   # keeps the tool if any
                }
                'idle_prompt' {
                    if ($current -like 'needs_*') { return $null }             # architecture.md 3.3, rule 4
                    return @{ state = 'idle'; reason = $type; tool = $null; message = $msg }
                }
                'quota_auto_resume_fired' {                                     # Claude resumes the task on its own
                    return @{ state = 'working'; reason = $type; tool = $null; message = $null }
                }
                'quota_auto_resume_stale' {                                     # waits for the user to confirm
                    return @{ state = 'needs_answer'; reason = $type; tool = $null; message = $msg }
                }
                'quota_auto_resume_disabled' {                                  # stopped waiting: the error stays
                    return @{ state = 'error'; reason = $type; tool = $null; message = $msg }
                }
                default {
                    return @{ state = 'needs_answer'; reason = $type; tool = $null; message = $msg }
                }
            }
        }
        'PostToolBatch' {
            return @{ state = 'working'; reason = 'tools'; tool = $null; message = $null }
        }
        'Stop' {
            $tasks = Get-Prop $evt 'background_tasks'
            $count = if ($null -eq $tasks) { 0 } else { @($tasks).Count }
            $t = @{ state = 'idle'; reason = 'stop'; tool = $null; message = $null; backgroundTasks = $count }
            $last = Get-Prop $evt 'last_assistant_message'
            if ($last) { $t.lastAssistantMessage = $last }
            return $t
        }
        'StopFailure' {
            $err = Get-Prop $evt 'error'
            $msg = Get-Prop $evt 'last_assistant_message'
            if (-not $msg) { $msg = Get-Prop $evt 'error_details' }
            if ($msg -and $msg -isnot [string]) { $msg = $msg | ConvertTo-Json -Depth 3 -Compress }
            return @{ state = 'error'; reason = $(if ($err) { [string]$err } else { 'unknown' }); tool = $null; message = $msg }
        }
        'SessionEnd' {
            return @{ state = 'ended'; reason = (Get-Prop $evt 'reason'); tool = $null; message = $null }
        }
    }
    return $null
}

# Events that change the state regardless of the current state are discarded before the lock.
function Test-Relevant($evt) {
    $name = Get-Prop $evt 'hook_event_name'
    switch ($name) {
        'PreToolUse' { return $AskTools -contains (Get-Prop $evt 'tool_name') }
        'Notification' { return $NotificationTypes -contains (Get-Prop $evt 'notification_type') }
        { $_ -in 'SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PostToolBatch', 'Stop', 'StopFailure', 'SessionEnd', 'PreCompact', 'PostCompact' } { return $true }
    }
    return $false
}

# ConvertFrom-Json messages quote the input (and with it the user's prompt): only the
# exception type goes to the log.
function Get-SafeError($err) {
    $ex = $err.Exception
    while ($ex.InnerException) { $ex = $ex.InnerException }
    return $ex.GetType().Name
}

function Read-Event([string]$raw) {
    try { return $raw | ConvertFrom-Json }
    catch {
        # Huge or malformed payload (e.g. a PostToolBatch with large responses): the identity
        # keys come first, which is enough for the transition of events without their own fields.
        $sid = [regex]::Match($raw, '"session_id"\s*:\s*"([^"]+)"')
        $evn = [regex]::Match($raw, '"hook_event_name"\s*:\s*"([^"]+)"')
        if ($sid.Success -and $evn.Success -and $evn.Groups[1].Value -in 'PostToolBatch', 'UserPromptSubmit', 'SessionEnd') {
            Write-DebugLog "parse fallback for $($evn.Groups[1].Value) ($(Get-SafeError $_), $($raw.Length) chars)"
            return [pscustomobject]@{ session_id = $sid.Groups[1].Value; hook_event_name = $evn.Groups[1].Value }
        }
        Write-DebugLog "unparseable input ($(Get-SafeError $_), $($raw.Length) chars)"
        return $null
    }
}

function Read-Existing([string]$path) {
    if (-not [IO.File]::Exists($path)) { return $null }
    $text = $null
    for ($i = 0; $i -lt 5; $i++) {
        try { $text = [IO.File]::ReadAllText($path, $script:Utf8); break }
        catch [IO.FileNotFoundException] { return $null }               # the extension purged it
        catch [IO.IOException] { Start-Sleep -Milliseconds 20 }
    }
    if ($null -eq $text) { throw "cannot read $path" }
    try {
        $obj = $text | ConvertFrom-Json
        if ($obj -is [pscustomobject]) { return $obj }
        throw 'not an object'
    } catch {
        # architecture.md 3.3, rule 7: rewritten from scratch, keeping only createdAt if readable.
        Write-DebugLog "corrupt session file ${path} ($(Get-SafeError $_))"
        $m = [regex]::Match($text, '"createdAt"\s*:\s*"([^"]+)"')
        $created = if ($m.Success -and (ConvertTo-Utc $m.Groups[1].Value)) { $m.Groups[1].Value } else { $null }
        return [pscustomobject]@{ createdAt = $created; __corrupt = $true }
    }
}

function Write-Atomic([string]$dst, [string]$tmp, [string]$text) {
    [IO.File]::WriteAllText($tmp, $text, $script:Utf8)
    try {
        for ($i = 0; ; $i++) {
            try {
                if ([IO.File]::Exists($dst)) { [IO.File]::Replace($tmp, $dst, [NullString]::Value) }
                else { [IO.File]::Move($tmp, $dst) }
                return
            } catch {
                $ex = $_.Exception
                while ($ex.InnerException) { $ex = $ex.InnerException }
                $retryable = $ex -is [IO.IOException] -or $ex -is [UnauthorizedAccessException]
                if (-not $retryable -or $i -ge 5) { throw }
                Start-Sleep -Milliseconds 20
            }
        }
    } finally {
        if ([IO.File]::Exists($tmp)) { try { [IO.File]::Delete($tmp) } catch { } }
    }
}

# State history for time tracking (D43). Called inside the lock, after
# replacing the session file: that way a session's lines stay in updatedAt order.
# Bounded fields only: never message, lastAssistantMessage or anything from the prompt.
# If it fails, the event goes on: the current state takes priority over the history.
function Add-History($session, [string]$previousState) {
    # A UserPromptSubmit always appends its line, even if the saved state is already working: an Esc
    # fires no hook and leaves the file in working, and without this line the next turn would not
    # open a span after the derived closure (D44): it would be lost entirely.
    if ([string]$session.state -eq $previousState -and $session.lastEvent -ne 'UserPromptSubmit') { return }
    try {
        $dir = Join-Path $script:Root 'time\claude'
        [void][IO.Directory]::CreateDirectory($dir)
        $entry = [ordered]@{
            v          = 1
            at         = $session.updatedAt
            state      = $session.state
            reason     = $(if ($null -eq $session.reason) { $null } else { [string]$session.reason })
            event      = $session.lastEvent
            projectDir = $session.projectDir
            windowId   = $session.host.windowId
        }
        $line = ($entry | ConvertTo-Json -Compress) + "`n"
        $path = Join-Path $dir "$($session.sessionId).jsonl"
        for ($i = 0; ; $i++) {
            try { [IO.File]::AppendAllText($path, $line, $script:Utf8); return }
            catch [IO.IOException] {
                if ($i -ge 3) { throw }
                Start-Sleep -Milliseconds 20                                  # the extension is reading it
            }
        }
    } catch {
        Write-DebugLog "history append failed for $($session.sessionId) ($(Get-SafeError $_))"
    }
}

function Merge-Session($existing, $evt, $transition, [DateTime]$eventTime) {
    $name = Get-Prop $evt 'hook_event_name'
    $now = $eventTime.ToString('o')
    $isNew = $null -eq $existing -or (Get-Prop $existing '__corrupt')

    $s = [ordered]@{}
    foreach ($k in $SchemaKeys) { $s[$k] = $null }
    if ($existing -and -not (Get-Prop $existing '__corrupt')) {
        foreach ($p in $existing.PSObject.Properties) { $s[$p.Name] = $p.Value }
    }

    $s.version = 1
    $s.sessionId = [string](Get-Prop $evt 'session_id')
    if ($isNew) { $s.createdAt = $(if ($existing -and (Get-Prop $existing 'createdAt')) { $existing.createdAt } else { $now }) }
    if ($null -eq $s.backgroundTasks) { $s.backgroundTasks = 0 }

    # Host: previous values and unknown keys are kept.
    $h = [ordered]@{}
    foreach ($k in $HostKeys) { $h[$k] = $null }
    $oldHost = Get-Prop $existing 'host'
    if ($oldHost -is [pscustomobject]) { foreach ($p in $oldHost.PSObject.Properties) { $h[$p.Name] = $p.Value } }

    if ($name -ne 'SessionEnd') {
        # SessionEnd is synchronous and has a bounded budget: it only changes state (architecture.md 5).
        $projectDir = $env:CLAUDE_PROJECT_DIR
        if (-not $projectDir) { $projectDir = Get-Prop $evt 'cwd' }
        if ($projectDir) {
            $projectDir = $projectDir.TrimEnd('\', '/')
            if ($projectDir -match '^[A-Za-z]:$') { $projectDir += '\' }
            $s.projectDir = $projectDir
            $s.projectName = Split-Path -Leaf $projectDir
            if (-not $s.projectName) { $s.projectName = $projectDir }
        }
        foreach ($pair in @(@('cwd', 'cwd'), @('session_title', 'sessionTitle'), @('model', 'model'),
                @('permission_mode', 'permissionMode'), @('prompt_id', 'promptId'), @('transcript_path', 'transcriptPath'))) {
            $v = Get-Prop $evt $pair[0]
            if ($null -ne $v -and "$v" -ne '') { $s[$pair[1]] = [string]$v }
        }

        if ($env:TERM_PROGRAM) { $h.termProgram = $env:TERM_PROGRAM }
        # PROJECTS_MONITOR_WINDOW (D18, D56); CLAUDE_MONITOR_WINDOW stays as a fallback for the
        # terminals opened before the rename.
        $w = if ($env:PROJECTS_MONITOR_WINDOW) { $env:PROJECTS_MONITOR_WINDOW } else { $env:CLAUDE_MONITOR_WINDOW }
        if ($w) { $h.windowId = $w }

        if (Test-NeedsHost $name $h.claudePid) {
            $r = if ($script:HostInfo) { $script:HostInfo } else { Resolve-ClaudeHost }
            $h.claudePid = $r.claudePid
            $h.claudeStartedAt = $r.claudeStartedAt
            $h.parentPid = $r.parentPid
        }
    }

    foreach ($k in $transition.Keys) { $s[$k] = $transition[$k] }
    $s.message = Limit-Text $s.message $MessageMax
    $s.lastAssistantMessage = Limit-Text $s.lastAssistantMessage $AssistantMax
    $s.lastEvent = $name
    $s.updatedAt = $now
    $s.host = $h
    return $s
}

function Invoke-Reporter {
    $reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), $script:Utf8)
    $raw = $reader.ReadToEnd()
    $eventTime = Get-EventTime

    $evt = Read-Event $raw
    if ($null -eq $evt) { return }
    $sid = [string](Get-Prop $evt 'session_id')
    if ($sid -notmatch '^[A-Za-z0-9_-]{1,128}$') { Write-DebugLog "invalid session_id '$sid'"; return }
    if (-not (Test-Relevant $evt)) { return }

    $sessionsDir = Join-Path $script:Root 'sessions'
    [void][IO.Directory]::CreateDirectory($sessionsDir)
    $dst = Join-Path $sessionsDir "$sid.json"
    $tmp = Join-Path $sessionsDir "$sid.$PID.tmp"
    $lockPath = Join-Path $sessionsDir "$sid.lock"

    # Resolving Claude's PID costs from 55 ms to several seconds (CIM, spike S11): it is done before the
    # lock, with an unlocked read as a hint, so concurrent events are not blocked.
    $hint = $null
    try { $hint = Read-Existing $dst } catch { }
    if (Test-NeedsHost (Get-Prop $evt 'hook_event_name') (Get-Prop (Get-Prop $hint 'host') 'claudePid')) {
        $script:HostInfo = Resolve-ClaudeHost
    }

    # architecture.md 3.3, rule 2: exclusive per-session lock, retry every 50 ms up to 2 s.
    $lock = $null
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($null -eq $lock) {
        try { $lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
        catch {
            if ($sw.ElapsedMilliseconds -ge 2000) {
                Write-DebugLog "lock timeout for $sid; dropped $(Get-Prop $evt 'hook_event_name')"
                return
            }
            Start-Sleep -Milliseconds 50
        }
    }
    try {
        $existing = Read-Existing $dst

        # architecture.md 3.3, rule 3: only what is strictly older is discarded.
        $stored = ConvertTo-Utc ([string](Get-Prop $existing 'updatedAt'))
        if ($stored -and $eventTime.Ticks -lt $stored.Ticks) {
            Write-DebugLog "stale event for ${sid}: $(Get-Prop $evt 'hook_event_name') $($eventTime.ToString('o')) < $($stored.ToString('o'))"
            return
        }

        $transition = Get-Transition $evt $existing
        if ($null -eq $transition) { return }

        $session = Merge-Session $existing $evt $transition $eventTime
        $json = $session | ConvertTo-Json -Depth 10
        Write-Atomic $dst $tmp $json
        Add-History $session ([string](Get-Prop $existing 'state'))
    } finally {
        $lock.Dispose()
    }
}

try {
    $null = Invoke-Reporter
} catch {
    Write-DebugLog "error: $(Get-SafeError $_) at line $($_.InvocationInfo.ScriptLineNumber)"
}
exit 0
