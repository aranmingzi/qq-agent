<#
  register-gpt-sovits-voices.ps1  --  QQ Agent / GPT-SoVITS voice registry wiring
  ---------------------------------------------------------------------------
  Companion to install-gpt-sovits-singers.ps1. That script puts the weights on
  disk; this one makes QQ Agent actually see them.

  Three modes, escalating:

    -Mode Scan     (default) read-only. Prints every config key that looks like
                   a TTS / SoVITS / voice registry, plus every weight file found
                   under the engine root, and writes nothing.

    -Mode Draft    writes singer-registry.draft.json into the work dir: a ready
                   to paste block keyed by the config path that looked most like
                   a voice list. Still does not touch config.json.

    -Mode Apply    backs up config.json, then appends the three singers into the
                   array at -ConfigPath (default audio.tts.gptSovits.voices).
                   Idempotent: entries are matched by "name" and skipped if
                   already present.

  Usage
    powershell -NoProfile -ExecutionPolicy Bypass -File register-gpt-sovits-voices.ps1
    powershell ... -Mode Draft
    powershell ... -Mode Apply -ConfigPath audio.tts.gptSovits.voices
    powershell ... -Mode Apply -EngineRoot "C:\...\GPT-SoVITS" -WhatIf

  Exit codes  0 ok | 2 nothing to do | 3 config path not found
#>

[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [ValidateSet('Scan', 'Draft', 'Apply')]
    [string]$Mode       = 'Scan',
    [string]$ConfigFile = 'C:\QQAgent\data\config.json',
    [string]$ConfigPath = 'audio.tts.gptSovits.voices',
    [string]$EngineRoot = '',
    [string]$WorkDir    = 'C:\QQAgent\dsh-work\singer-install'
)

$ErrorActionPreference = 'Stop'

function Say([string]$m) { Write-Host ('[' + (Get-Date -Format 'HH:mm:ss') + '] ' + $m) }
function Head([string]$m) { Write-Host ''; Write-Host ('=== ' + $m + ' ===') -ForegroundColor Cyan }

function UnEsc([string]$s) { return [System.Uri]::UnescapeDataString($s) }

function Read-Json([string]$p) {
    $raw = Get-Content -LiteralPath $p -Raw -Encoding UTF8
    return ($raw | ConvertFrom-Json)
}

function Find-Paths($Node, [string]$Prefix, $Acc, [int]$Depth) {
    if ($null -eq $Node -or $Depth -gt 8) { return }
    if ($Node -is [System.Management.Automation.PSCustomObject]) {
        foreach ($p in $Node.PSObject.Properties) {
            $path = $p.Name
            if ($Prefix -ne '') { $path = $Prefix + '.' + $p.Name }
            $isArray = ($p.Value -is [System.Collections.IEnumerable]) -and ($p.Value -isnot [string]) -and ($null -ne $p.Value)
            $ty = 'null'
            if ($null -ne $p.Value) { $ty = $p.Value.GetType().Name }
            $count = ''
            if ($isArray) { $count = '@' + @($p.Value).Count }
            if ($p.Name -match '(?i)tts|sovits|gpt|voice|singer|speaker|train|engine|audio') {
                $val = [string]$p.Value
                $val = $val -replace '\s+', ' '
                if ($val.Length -gt 160) { $val = $val.Substring(0, 160) + '...' }
                [void]$Acc.Add([pscustomobject]@{ Path = $path; Type = ($ty + $count); Value = $val })
            }
            Find-Paths $p.Value $path $Acc ($Depth + 1)
        }
    } elseif (($Node -is [System.Collections.IEnumerable]) -and ($Node -isnot [string])) {
        $i = 0
        foreach ($it in $Node) { Find-Paths $it ($Prefix + '[' + $i + ']') $Acc ($Depth + 1); $i++ }
    }
}

# ---------------------------------------------------------------------------
Head '1. config scan'
if (-not (Test-Path -LiteralPath $ConfigFile)) {
    Say ('config not found: ' + $ConfigFile)
    Say 'pass -ConfigFile <path> pointing at the live data\config.json'
    exit 3
}
Say ('config: ' + $ConfigFile)
$cfg = Read-Json $ConfigFile
$hits = New-Object System.Collections.Generic.List[object]
Find-Paths $cfg '' $hits 0
Say ($hits.Count.ToString() + ' candidate key(s)')
$shown = 0
foreach ($h in $hits) {
    if ($shown -ge 80) { break }
    Say ('  ' + $h.Path + '  [' + $h.Type + ']  ' + $h.Value)
    $shown++
}

# ---------------------------------------------------------------------------
Head '2. weights on disk'
$engine = $EngineRoot
if ($engine -eq '') {
    foreach ($b in @('C:\QQAgent', (Join-Path $env:LOCALAPPDATA 'Programs\QQAgent'))) {
        if (-not (Test-Path -LiteralPath $b)) { continue }
        $stack = @(Get-Item -LiteralPath $b)
        for ($d = 0; $d -lt 3; $d++) {
            $next = @()
            foreach ($s in $stack) {
                foreach ($k in @(Get-ChildItem -LiteralPath $s.FullName -Directory -Force -ErrorAction SilentlyContinue)) {
                    if ($k.Name -match '(?i)gpt[_\-\s]?sovits' -and (Test-Path -LiteralPath (Join-Path $k.FullName 'webui.py'))) {
                        $engine = $k.FullName
                    }
                    $next += $k
                }
            }
            $stack = $next
            if ($engine -ne '') { break }
        }
        if ($engine -ne '') { break }
    }
}

$found = New-Object System.Collections.Generic.List[object]
if ($engine -ne '') {
    Say ('engine: ' + $engine)
    foreach ($f in @(Get-ChildItem -LiteralPath $engine -Recurse -File -Force -ErrorAction SilentlyContinue)) {
        if ($f.Extension -ne '.ckpt' -and $f.Extension -ne '.pth') { continue }
        $rel = $f.FullName.Substring($engine.Length).TrimStart('\', '/')
        if ($rel -notmatch '(?i)weights') { continue }
        [void]$found.Add([pscustomobject]@{
            kind = $(if ($f.Extension -eq '.ckpt') { 'GPT' } else { 'SoVITS' })
            rel  = $rel
            bytes= $f.Length
            mtime= $f.LastWriteTime.ToString('s')
        })
    }
} else {
    Say 'no engine root with webui.py found; pass -EngineRoot'
}
Say ($found.Count.ToString() + ' weight file(s) under */weights*')
foreach ($f in $found) {
    Say ('  ' + $f.kind.PadRight(7) + [math]::Round($f.bytes / 1MB, 1).ToString().PadLeft(7) + ' MB  ' + $f.rel)
}

# ---------------------------------------------------------------------------
Head '3. mode: ' + $Mode
if ($Mode -eq 'Scan') {
    Say 'read-only; nothing written'
    exit 0
}

$singers = @(
    [pscustomobject]@{ key='nahida';  name=(UnEsc '%E7%BA%B3%E8%A5%BF%E5%A6%B2'); team='Genshin Impact'; lang='zh' },
    [pscustomobject]@{ key='sparkle'; name=(UnEsc '%E8%8A%B1%E7%81%AB');        team='Honkai Star Rail'; lang='zh' },
    [pscustomobject]@{ key='robin';   name=(UnEsc '%E7%9F%A5%E6%9B%B4%E9%B8%9F'); team='Honkai Star Rail'; lang='zh' }
)

foreach ($s in $singers) {
    $gpt = @($found | Where-Object { $_.kind -eq 'GPT' -and $_.rel -like ('*' + $s.name + '*') })
    $sov = @($found | Where-Object { $_.kind -eq 'SoVITS' -and $_.rel -like ('*' + $s.name + '*') })
    $s | Add-Member -NotePropertyName gptPath   -NotePropertyValue $(if ($gpt.Count) { $gpt[0].rel } else { '' }) -Force
    $s | Add-Member -NotePropertyName sovPath   -NotePropertyValue $(if ($sov.Count) { $sov[0].rel } else { '' }) -Force
    $s | Add-Member -NotePropertyName installed -NotePropertyValue ($gpt.Count -gt 0 -and $sov.Count -gt 0) -Force
}

$draft = [pscustomobject]@{
    configPath = $ConfigPath
    engineRoot = $engine
    singers    = @($singers)
}

if (-not (Test-Path -LiteralPath $WorkDir)) { [void](New-Item -ItemType Directory -Path $WorkDir -Force) }
$draftPath = Join-Path $WorkDir 'singer-registry.draft.json'
$draft | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $draftPath -Encoding UTF8
Say ('draft -> ' + $draftPath)

if ($Mode -eq 'Draft') {
    Say 'paste singer-registry.draft.json into the config array, or rerun with -Mode Apply'
    exit 0
}

# ---- Apply ---------------------------------------------------------------
Head '4. apply'
$missing = @($singers | Where-Object { -not $_.installed })
if ($missing.Count -eq @($singers).Count) {
    Say 'no singer weights located on disk; run install-gpt-sovits-singers.ps1 first'
    exit 2
}

# resolve -ConfigPath against the live document
$segments = $ConfigPath -split '\.'
$cursor = $cfg
for ($i = 0; $i -lt $segments.Count - 1; $i++) {
    $seg = $segments[$i]
    if ($null -eq $cursor.PSObject.Properties[$seg]) {
        Say ('path segment missing in config: ' + ($segments[0..$i] -join '.'))
        Say 'nothing changed; use -ConfigPath to point at the real array'
        exit 3
    }
    $cursor = $cursor.PSObject.Properties[$seg].Value
}
$leaf = $segments[$segments.Count - 1]
if ($null -eq $cursor.PSObject.Properties[$leaf]) {
    Say ('leaf missing in config: ' + $ConfigPath)
    Say 'nothing changed; inspect the scan output above for the real key name'
    exit 3
}

$arr = $cursor.PSObject.Properties[$leaf].Value
if (($arr -is [string]) -or ($arr -isnot [System.Collections.IEnumerable])) {
    Say ('target is not an array: ' + $ConfigPath)
    exit 3
}

$list = New-Object System.Collections.Generic.List[object]
foreach ($it in $arr) { [void]$list.Add($it) }
$existing = @()
foreach ($it in $list) {
    if ($null -ne $it.PSObject.Properties['name']) { $existing += [string]$it.name }
}
Say ('existing entries: ' + $existing.Count)

$added = 0
foreach ($s in $singers) {
    if (-not $s.installed) { Say ('skip (weights missing): ' + $s.name); continue }
    if ($existing -contains $s.name) { Say ('skip (already registered): ' + $s.name); continue }
    $entry = [pscustomobject]@{
        name        = $s.name
        engine      = 'gpt-sovits'
        language    = $s.lang
        gptWeight   = $s.gptPath
        sovitsWeight= $s.sovPath
        enabled     = $true
    }
    if ($PSCmdlet.ShouldProcess($ConfigPath, ('add voice ' + $s.name))) {
        [void]$list.Add($entry)
        $added++
    }
}

if ($added -eq 0) {
    Say 'nothing appended'
    exit 0
}

$stamp   = Get-Date -Format 'yyyyMMdd-HHmmss'
$bakPath = $ConfigFile + '.bak-' + $stamp
Copy-Item -LiteralPath $ConfigFile -Destination $bakPath -Force
Say ('backup -> ' + $bakPath)

$cursor.PSObject.Properties[$leaf].Value = @($list)
$cfg | ConvertTo-Json -Depth 40 | Set-Content -LiteralPath $ConfigFile -Encoding UTF8
Say ('appended ' + $added + ' voice(s) to ' + $ConfigPath)
Say 'restart QQ Agent so the new config is loaded'
exit 0
