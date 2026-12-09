<#
  install-gpt-sovits-singers.ps1   --  QQ Agent / GPT-SoVITS voice pack installer
  ---------------------------------------------------------------------------
  Installs three GPT-SoVITS v2 voice packs and wires up the training entry:
      Nahida  (Genshin Impact / ZH)
      Sparkle (Honkai Star Rail / ZH)
      Robin   (Honkai Star Rail / ZH)

  Steps
    0  environment probes (PowerShell, curl, 7z, D:\Temp)
    1  download the three zips from ModelScope + sha256 verification
    2  extract, collect every .ckpt / .pth
    3  inventory C:\QQAgent and %LOCALAPPDATA%\Programs\QQAgent top levels
    4  locate the GPT-SoVITS engine root (code markers win over weight counts)
    5  copy GPT weights -> GPT_weights*_v2,  SoVITS weights -> SoVITS_weights*_v2
    6  training entry: marker table + start-training-webui.bat launcher
    7  config scan: find every tts/sovits/train key inside data\config.json
    8  engine probe on 127.0.0.1:9880 (optionally start api_v2.py)
    9  write install-report.json / install-report.md

  Usage
    powershell -NoProfile -ExecutionPolicy Bypass -File install-gpt-sovits-singers.ps1
    powershell ... -DryRun                 plan only
    powershell ... -SkipDownload           reuse zips already in the work dir
    powershell ... -StartEngine            also launch api_v2.py and wait for /docs
    powershell ... -EngineRoot D:\path\to\GPT-SoVITS
    powershell ... -WorkDir D:\other\staging

  Exit codes  0 ok | 2 copy verification failed | 3 download failed | 4 engine root not found
  The file is pure ASCII on purpose: remote names are percent-encoded and decoded
  at runtime, so it parses under Windows PowerShell 5.1 without a BOM.
#>

[CmdletBinding()]
param(
    [string]$WorkDir    = 'C:\QQAgent\dsh-work\singer-install',
    [string]$EngineRoot = '',
    [string]$WeightRoot = '',
    [int]$EnginePort    = 9880,
    [switch]$SkipDownload,
    [switch]$DryRun,
    [switch]$StartEngine
)

$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
function UnEsc([string]$s) { return [System.Uri]::UnescapeDataString($s) }
function Say([string]$m) { Write-Host ('[' + (Get-Date -Format 'HH:mm:ss') + '] ' + $m) }
function Head([string]$m) {
    Write-Host ''
    Write-Host ('=== ' + $m + ' ===') -ForegroundColor Cyan
}

function Get-ChildDirs([string]$Path, [int]$Depth) {
    # Breadth-first, never descends through junctions / symlinks (a QQ Agent
    # install root points engines\ at the dev tree, so following them would walk
    # the whole model farm) and never into obvious build junk.
    $acc = New-Object System.Collections.Generic.List[object]
    if (-not (Test-Path -LiteralPath $Path)) { return , $acc }
    $skip = '^(node_modules|\.git|dist-installer|dsh-work|\.cache|__pycache__|Temp|temp)$'
    $frontier = @(Get-Item -LiteralPath $Path)
    for ($i = 0; $i -lt $Depth; $i++) {
        $next = @()
        foreach ($f in $frontier) {
            foreach ($k in @(Get-ChildItem -LiteralPath $f.FullName -Directory -Force -ErrorAction SilentlyContinue)) {
                if ($k.Name -match $skip) { continue }
                $isLink = [bool]($k.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
                [void]$acc.Add([pscustomobject]@{ Item = $k; IsLink = $isLink })
                if (-not $isLink) { $next += $k }
            }
        }
        $frontier = $next
        if ($frontier.Count -eq 0) { break }
    }
    return , $acc
}

function Count-Weights([string]$Dir) {
    if (-not (Test-Path -LiteralPath $Dir)) { return 0 }
    $n = 0
    foreach ($f in @(Get-ChildItem -LiteralPath $Dir -File -Force -ErrorAction SilentlyContinue)) {
        if ($f.Extension -eq '.ckpt' -or $f.Extension -eq '.pth') { $n++ }
    }
    return $n
}

function Get-WeightDirs([string]$Root) {
    $gpt = New-Object System.Collections.Generic.List[string]
    $sov = New-Object System.Collections.Generic.List[string]
    foreach ($d in (Get-ChildDirs $Root 2)) {
        $name = $d.Item.Name
        if ($name -match '(?i)^GPT[_\-\s]?weights')    { [void]$gpt.Add($d.Item.FullName) }
        if ($name -match '(?i)^SoVITS[_\-\s]?weights') { [void]$sov.Add($d.Item.FullName) }
    }
    return [pscustomobject]@{ Gpt = $gpt; Sov = $sov }
}

function Get-CodeMarkerCount([string]$Root) {
    $n = 0
    foreach ($m in @('webui.py', 'api_v2.py', 'api.py', 'inference_webui.py', 'GPT_SoVITS')) {
        if (Test-Path -LiteralPath (Join-Path $Root $m)) { $n++ }
    }
    return $n
}

function Walk-Json($Node, [string]$Prefix, $Acc, [int]$Depth) {
    if ($null -eq $Node -or $Depth -gt 7) { return }
    if ($Node -is [System.Management.Automation.PSCustomObject]) {
        foreach ($p in $Node.PSObject.Properties) {
            $path = $p.Name
            if ($Prefix -ne '') { $path = $Prefix + '.' + $p.Name }
            if ($p.Name -match '(?i)tts|sovits|gpt|train|voice|singer|engine|audio|speaker') {
                $val = [string]$p.Value
                $val = $val -replace '\s+', ' '
                if ($val.Length -gt 180) { $val = $val.Substring(0, 180) + '...' }
                $ty = 'null'
                if ($null -ne $p.Value) { $ty = $p.Value.GetType().Name }
                [void]$Acc.Add([pscustomobject]@{ Path = $path; Type = $ty; Value = $val })
            }
            Walk-Json $p.Value $path $Acc ($Depth + 1)
        }
    } elseif (($Node -is [System.Collections.IEnumerable]) -and ($Node -isnot [string])) {
        $i = 0
        foreach ($it in $Node) { Walk-Json $it ($Prefix + '[' + $i + ']') $Acc ($Depth + 1); $i++ }
    }
}

$Notes = New-Object System.Collections.Generic.List[string]
function Note([string]$m) { [void]$Notes.Add($m); Say ('NOTE ' + $m) }

# ---------------------------------------------------------------------------
# 0. environment
# ---------------------------------------------------------------------------
Head '0. environment'
Say ('PowerShell ' + $PSVersionTable.PSVersion.ToString())
Say ('WorkDir    ' + $WorkDir)
Say ('EnginePort ' + $EnginePort)

if (-not (Test-Path -LiteralPath 'D:\Temp')) {
    try {
        [void](New-Item -ItemType Directory -Path 'D:\Temp' -Force)
        Say 'created D:\Temp (unblocks the DSH file executor mkdtemp failure)'
    } catch {
        Note ('D:\Temp is missing and could not be created: ' + $_.Exception.Message)
    }
} else {
    Say 'D:\Temp    present'
}

$CurlExe = $null
$c = Get-Command curl.exe -ErrorAction SilentlyContinue
if ($c) { $CurlExe = $c.Source; Say ('curl       ' + $CurlExe) } else { Say 'curl       not found, using Invoke-WebRequest' }

$SevenZip = $null
foreach ($z in @('C:\Program Files\7-Zip\7z.exe', 'C:\Program Files (x86)\7-Zip\7z.exe')) {
    if (Test-Path -LiteralPath $z) { $SevenZip = $z; break }
}
if ($SevenZip) { Say ('7z         ' + $SevenZip) } else { Say '7z         not found, using Expand-Archive' }

$PythonExe = (Get-Command python -ErrorAction SilentlyContinue)
if ($PythonExe) { Say ('python     ' + $PythonExe.Source) } else { Say 'python     not on PATH' }

if (-not $DryRun) {
    [void](New-Item -ItemType Directory -Path $WorkDir -Force)
    [void](New-Item -ItemType Directory -Path (Join-Path $WorkDir 'zips') -Force)
    [void](New-Item -ItemType Directory -Path (Join-Path $WorkDir 'extract') -Force)
}

# ---------------------------------------------------------------------------
# 1. download
# ---------------------------------------------------------------------------
Head '1. download + sha256 verify'

$Base = 'https://modelscope.cn/models/aihobbyist/GPT-SoVITS_Model_Collection/resolve/master/'

$Pkgs = @(
    @{ Key='nahida';  Label=(UnEsc '%E7%BA%B3%E8%A5%BF%E5%A6%B2');
       Remote='%E5%8E%9F%E7%A5%9E%2F%E4%B8%AD%E6%96%87%2F%E7%BA%B3%E8%A5%BF%E5%A6%B2_ZH.zip';
       Size=213492531; Sha='77c7f678858d74d53dc940152b17acd59d6f356112100570200ee70a9a3bb16a' },
    @{ Key='sparkle'; Label=(UnEsc '%E8%8A%B1%E7%81%AB');
       Remote='%E6%98%9F%E7%A9%B9%E9%93%81%E9%81%93%2F%E4%B8%AD%E6%96%87%2F%E8%8A%B1%E7%81%AB.zip';
       Size=305250362; Sha='562fee3ace0ca391011348a834889e7c37d721302c4ca35af921e58ccce8b0df' },
    @{ Key='robin';   Label=(UnEsc '%E7%9F%A5%E6%9B%B4%E9%B8%9F');
       Remote='%E6%98%9F%E7%A9%B9%E9%93%81%E9%81%93%2F%E4%B8%AD%E6%96%87%2F%E7%9F%A5%E6%9B%B4%E9%B8%9F.zip';
       Size=305623678; Sha='640b274a78e732ec76b52d2e20c9e0036182e9f9a3cbed810ceafd4dcb263ef0' }
)

$PkgReport = New-Object System.Collections.Generic.List[object]
$Verified  = New-Object System.Collections.Generic.List[object]
$DownloadFailed = 0

foreach ($p in $Pkgs) {
    $url     = $Base + $p.Remote
    $zipPath = Join-Path (Join-Path $WorkDir 'zips') ($p.Label + '.zip')
    $row = [pscustomobject]@{
        key=$p.Key; label=$p.Label; url=$url; zip=$zipPath
        expectedSize=$p.Size; expectedSha256=$p.Sha
        actualSize=0; actualSha256=''; ok=$false
    }
    Say ('[' + $p.Key + '] ' + $p.Label + '  ' + [math]::Round($p.Size / 1MB, 1) + ' MB')

    if ($DryRun) {
        Say '   dry-run: skipped'
        [void]$PkgReport.Add($row)
        continue
    }

    $need = $true
    if (Test-Path -LiteralPath $zipPath) {
        if ($SkipDownload) {
            $need = $false
            Say '   -SkipDownload: reusing local zip'
        } else {
            $haveSha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
            if ($haveSha -eq $p.Sha) { $need = $false; Say '   already complete, sha256 matches' }
        }
    }

    if ($need) {
        $ok = $false
        for ($try = 1; $try -le 3; $try++) {
            try {
                if ($CurlExe) {
                    $argv = @('-L', '--fail', '--retry', '2', '--retry-delay', '2', '--connect-timeout', '20')
                    if (Test-Path -LiteralPath $zipPath) { $argv += @('-C', '-') }
                    $argv += @('-o', $zipPath, $url)
                    & $CurlExe @argv
                    if ($LASTEXITCODE -ne 0) { throw ('curl exit ' + $LASTEXITCODE) }
                } else {
                    Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing
                }
                $ok = $true
                break
            } catch {
                Say ('   attempt ' + $try + ' failed: ' + $_.Exception.Message)
                Start-Sleep -Seconds 3
            }
        }
        if (-not $ok) {
            Say '   DOWNLOAD FAILED'
            $DownloadFailed++
            [void]$PkgReport.Add($row)
            continue
        }
    }

    $row.actualSize   = (Get-Item -LiteralPath $zipPath).Length
    $row.actualSha256 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
    $row.ok = ($row.actualSize -eq $p.Size) -and ($row.actualSha256 -eq $p.Sha)
    if ($row.ok) {
        Say ('   ok  ' + $row.actualSize + ' bytes  sha256 match')
        [void]$Verified.Add([pscustomobject]@{ Pkg = $p; Zip = $zipPath })
    } else {
        Say ('   MISMATCH  got ' + $row.actualSize + ' bytes  ' + $row.actualSha256)
        Note ('verify failed: ' + $p.Label)
    }
    [void]$PkgReport.Add($row)
}

# ---------------------------------------------------------------------------
# 2. extract
# ---------------------------------------------------------------------------
Head '2. extract'
$ModelFiles = New-Object System.Collections.Generic.List[object]

foreach ($v in $Verified) {
    $dest = Join-Path (Join-Path $WorkDir 'extract') $v.Pkg.Label
    if ($DryRun) { Say ('   dry-run: would extract to ' + $dest); continue }
    if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
    [void](New-Item -ItemType Directory -Path $dest -Force)

    if ($SevenZip) {
        & $SevenZip x -y ('-o' + $dest) $v.Zip | Out-Null
        if ($LASTEXITCODE -ne 0) { throw ('7z failed on ' + $v.Zip) }
    } else {
        try {
            Expand-Archive -LiteralPath $v.Zip -DestinationPath $dest -Force
        } catch {
            Note ('extract failed: ' + $_.Exception.Message)
            continue
        }
    }

    $n = 0
    foreach ($f in @(Get-ChildItem -LiteralPath $dest -Recurse -File -Force -ErrorAction SilentlyContinue)) {
        if ($f.Extension -ne '.ckpt' -and $f.Extension -ne '.pth') { continue }
        $kind = 'SoVITS'
        if ($f.Extension -eq '.ckpt') { $kind = 'GPT' }
        [void]$ModelFiles.Add([pscustomobject]@{
            Singer = $v.Pkg.Label; Key = $v.Pkg.Key; Kind = $kind
            Name = $f.Name; Source = $f.FullName; Bytes = $f.Length
        })
        $n++
    }
    Say ('   ' + $v.Pkg.Label + ': ' + $n + ' weight file(s)')

    if ($n -eq 0) {
        $names = @(Get-ChildItem -LiteralPath $dest -Recurse -File -Force -ErrorAction SilentlyContinue |
                   Select-Object -First 12 -ExpandProperty Name)
        Say ('   no .ckpt/.pth found; sample contents: ' + ($names -join ', '))
        Note ('no weight files inside ' + $v.Pkg.Label)
    }
}

# ---------------------------------------------------------------------------
# 3. inventory
# ---------------------------------------------------------------------------
Head '3. inventory'
$Inventory = New-Object System.Collections.Generic.List[object]
$Bases = @('C:\QQAgent', (Join-Path $env:LOCALAPPDATA 'Programs\QQAgent'))
foreach ($b in $Bases) {
    if (-not (Test-Path -LiteralPath $b)) { Say ('   (absent) ' + $b); continue }
    Say ('   ' + $b)
    foreach ($d in @(Get-ChildItem -LiteralPath $b -Directory -Force -ErrorAction SilentlyContinue)) {
        $kind = 'dir'
        if ($d.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { $kind = 'junction' }
        [void]$Inventory.Add([pscustomobject]@{ Base = $b; Name = $d.Name; Kind = $kind; Full = $d.FullName })
        if ($d.Name -match '(?i)engine|sovits|tts|voice|singer|model') {
            Say ('     ' + $d.Name.PadRight(28) + ' ' + $kind)
        }
    }
}
Say ('   ' + $Inventory.Count + ' top-level dir(s) recorded')

# ---------------------------------------------------------------------------
# 4. locate engine root
# ---------------------------------------------------------------------------
Head '4. locate GPT-SoVITS engine root'
$Roots = New-Object System.Collections.Generic.List[string]

if ($EngineRoot -ne '') {
    if (Test-Path -LiteralPath $EngineRoot) {
        [void]$Roots.Add((Get-Item -LiteralPath $EngineRoot).FullName)
        Say ('   explicit: ' + $EngineRoot)
    } else {
        Note ('EngineRoot does not exist: ' + $EngineRoot)
    }
} else {
    $seen = @{}
    foreach ($b in $Bases) {
        if (-not (Test-Path -LiteralPath $b)) { continue }
        $cands = New-Object System.Collections.Generic.List[object]
        [void]$cands.Add([pscustomobject]@{ Item = (Get-Item -LiteralPath $b); IsLink = $false })
        foreach ($s in (Get-ChildDirs $b 2)) { [void]$cands.Add($s) }
        foreach ($d in $cands) {
            $name = $d.Item.Name
            if ($name -notmatch '(?i)gpt[_\-\s]?sovits') { continue }
            $full = $d.Item.FullName
            if ($seen.ContainsKey($full)) { continue }
            $seen[$full] = $true
            [void]$Roots.Add($full)
        }
    }
}

if ($Roots.Count -eq 0) {
    Say '   NO GPT-SoVITS directory name match found'
} else {
    foreach ($r in $Roots) {
        $code = Get-CodeMarkerCount $r
        $wd = Get-WeightDirs $r
        Say ('   root: ' + $r + '  code=' + $code)
        foreach ($d in $wd.Gpt) { Say ('     GPT  ' + $d + '  (' + (Count-Weights $d) + ' w)') }
        foreach ($d in $wd.Sov) { Say ('     Sov  ' + $d + '  (' + (Count-Weights $d) + ' w)') }
    }
}

$Chosen = $null
$GptDir = $null
$SovDir = $null
$WeightHosts = New-Object System.Collections.Generic.List[string]

# Fallback shape: no engine code at all, only a weight farm such as
# C:\QQAgent\gpt-sovits-models\GPT_weights_v2. Collect those containers.
foreach ($b in $Bases) {
    if (-not (Test-Path -LiteralPath $b)) { continue }
    $cands = New-Object System.Collections.Generic.List[object]
    [void]$cands.Add([pscustomobject]@{ Item = (Get-Item -LiteralPath $b); IsLink = $false })
    foreach ($s in (Get-ChildDirs $b 3)) { [void]$cands.Add($s) }
    foreach ($d in $cands) {
        $wd = Get-WeightDirs $d.Item.FullName
        if ($wd.Gpt.Count -gt 0 -or $wd.Sov.Count -gt 0) {
            if (-not $WeightHosts.Contains($d.Item.FullName)) { [void]$WeightHosts.Add($d.Item.FullName) }
        }
    }
}
foreach ($w in $WeightHosts) { Say ('   weight container: ' + $w) }

if ($WeightRoot -ne '') {
    if (Test-Path -LiteralPath $WeightRoot) {
        $explicit = (Get-Item -LiteralPath $WeightRoot).FullName
        Say ('   -WeightRoot override: ' + $explicit)
        if (-not $WeightHosts.Contains($explicit)) { [void]$WeightHosts.Insert(0, $explicit) }
        else { [void]$WeightHosts.Remove($explicit); [void]$WeightHosts.Insert(0, $explicit) }
    } else {
        Note ('WeightRoot does not exist: ' + $WeightRoot)
    }
}

if ($Roots.Count -gt 0) {
    $bestKey = -1
    foreach ($r in $Roots) {
        $code = Get-CodeMarkerCount $r
        $wd = Get-WeightDirs $r
        $w = 0
        foreach ($d in $wd.Gpt) { $w += (Count-Weights $d) }
        foreach ($d in $wd.Sov) { $w += (Count-Weights $d) }
        $key = ($code * 100000) + $w
        if ($key -gt $bestKey) { $bestKey = $key; $Chosen = $r }
    }
    Say ('   chosen engine root: ' + $Chosen)
}

# Resolve the two destination dirs: prefer the chosen engine, else the busiest
# container found under the install roots.
$TargetHost = $Chosen
if (-not $TargetHost -and $WeightHosts.Count -gt 0) {
    $bestScore = -1
    foreach ($w in $WeightHosts) {
        $wd = Get-WeightDirs $w
        $score = 0
        foreach ($d in $wd.Gpt) { $score += (Count-Weights $d) }
        foreach ($d in $wd.Sov) { $score += (Count-Weights $d) }
        if ($score -gt $bestScore) { $bestScore = $score; $TargetHost = $w }
    }
    Say ('   chosen weight container: ' + $TargetHost + '  (no engine code; weights only)')
}

if ($TargetHost) {
    $wd = Get-WeightDirs $TargetHost
    $bestG = -1; $bestS = -1
    foreach ($d in $wd.Gpt) { $n = Count-Weights $d; if ($n -gt $bestG) { $bestG = $n; $GptDir = $d } }
    foreach ($d in $wd.Sov) { $n = Count-Weights $d; if ($n -gt $bestS) { $bestS = $n; $SovDir = $d } }
    if (-not $GptDir) { $GptDir = Join-Path $TargetHost 'GPT_weights_v2' }
    if (-not $SovDir) { $SovDir = Join-Path $TargetHost 'SoVITS_weights_v2' }
    Say ('   GPT weights  -> ' + $GptDir)
    Say ('   SoVITS weight -> ' + $SovDir)
}

# ---------------------------------------------------------------------------
# 5. place weights
# ---------------------------------------------------------------------------
Head '5. place weights'
$CopyReport = New-Object System.Collections.Generic.List[object]

if ($ModelFiles.Count -eq 0) {
    Say '   nothing to place'
}

foreach ($f in $ModelFiles) {
    $target = $SovDir
    if ($f.Kind -eq 'GPT') { $target = $GptDir }
    if (-not $target) {
        Say ('   SKIP ' + $f.Name + ' (no GPT-SoVITS engine root)')
        [void]$CopyReport.Add([pscustomobject]@{ singer=$f.Singer; kind=$f.Kind; name=$f.Name; dest=''; bytes=0; ok=$false })
        continue
    }
    $dst = Join-Path $target $f.Name
    if ($DryRun) {
        Say ('   dry-run: ' + $f.Name + ' -> ' + $target)
        continue
    }
    [void](New-Item -ItemType Directory -Path $target -Force)
    Copy-Item -LiteralPath $f.Source -Destination $dst -Force
    $after = (Get-Item -LiteralPath $dst).Length
    $okCopy = ($after -eq $f.Bytes)
    Say ('   ' + $f.Name + '  [' + $f.Kind + ']  ' + [math]::Round($after / 1MB, 1) + ' MB  ok=' + $okCopy)
    [void]$CopyReport.Add([pscustomobject]@{
        singer=$f.Singer; kind=$f.Kind; name=$f.Name; dest=$dst; bytes=$after; ok=$okCopy
    })
}

# ---------------------------------------------------------------------------
# 6. training entry
# ---------------------------------------------------------------------------
Head '6. training entry'
$Markers = @('webui.py', 'api_v2.py', 'api.py', 'inference_webui.py', 'GPT_SoVITS', 'tools', 'requirements.txt', 'configs')
$FoundMarkers = New-Object System.Collections.Generic.List[string]
$LauncherPath = ''

if ($Chosen) {
    foreach ($m in $Markers) {
        $hit = Test-Path -LiteralPath (Join-Path $Chosen $m)
        if ($hit) { [void]$FoundMarkers.Add($m) }
        $flag = '-'
        if ($hit) { $flag = 'present' }
        Say ('   ' + $m.PadRight(22) + ' ' + $flag)
    }
    if ($DryRun) {
        Say '   dry-run: skip launcher'
    } elseif (Test-Path -LiteralPath (Join-Path $Chosen 'webui.py')) {
        $bat = Join-Path $Chosen 'start-training-webui.bat'
        $lines = @(
            '@echo off',
            'setlocal',
            'cd /d "%~dp0"',
            'set PYTHONUTF8=1',
            'set PYTHONIOENCODING=utf-8',
            'set GRADIO_SERVER_NAME=127.0.0.1',
            'python webui.py %*',
            'if errorlevel 1 pause',
            'endlocal'
        )
        Set-Content -LiteralPath $bat -Value $lines -Encoding ASCII
        $LauncherPath = $bat
        Say ('   launcher -> ' + $bat)
    } else {
        Note 'webui.py absent; training UI launcher not written'
    }
} else {
    Note 'no engine root; training entry left untouched'
}

# ---------------------------------------------------------------------------
# 7. config scan
# ---------------------------------------------------------------------------
Head '7. config scan'
$ConfigScan = New-Object System.Collections.Generic.List[object]
foreach ($cfg in @('C:\QQAgent\data\config.json',
                   (Join-Path $env:LOCALAPPDATA 'Programs\QQAgent\data\config.json'))) {
    if (-not (Test-Path -LiteralPath $cfg)) { continue }
    Say ('   ' + $cfg)
    try {
        $raw  = Get-Content -LiteralPath $cfg -Raw -Encoding UTF8
        $json = $raw | ConvertFrom-Json
        $acc  = New-Object System.Collections.Generic.List[object]
        Walk-Json $json '' $acc 0
        Say ('   ' + $acc.Count + ' matching key(s)')
        $shown = 0
        foreach ($a in $acc) {
            [void]$ConfigScan.Add([pscustomobject]@{ file=$cfg; path=$a.Path; type=$a.Type; value=$a.Value })
            if ($shown -lt 40) { Say ('     ' + $a.Path + ' = ' + $a.Value); $shown++ }
        }
    } catch {
        Note ('config parse failed for ' + $cfg + ': ' + $_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# 8. engine probe
# ---------------------------------------------------------------------------
Head '8. engine probe'
$Probe = [pscustomobject]@{
    port = $EnginePort; url = ('http://127.0.0.1:' + $EnginePort)
    reachable = $false; started = $false; status = 0; body = ''
}

if ($DryRun) {
    Say '   dry-run: skipped'
} else {
    $docsUrl = 'http://127.0.0.1:' + $EnginePort + '/docs'
    $up = $false
    try {
        $r0 = Invoke-WebRequest -Uri $docsUrl -TimeoutSec 3 -UseBasicParsing
        if ($r0.StatusCode -eq 200) { $up = $true }
    } catch { }

    if ($up) {
        $Probe.reachable = $true
        Say ('   engine already listening on ' + $EnginePort)
    } elseif ($StartEngine -and $Chosen -and (Test-Path -LiteralPath (Join-Path $Chosen 'api_v2.py'))) {
        if ($PythonExe) {
            $apiPy = Join-Path $Chosen 'api_v2.py'
            Say ('   starting: python api_v2.py -a 127.0.0.1 -p ' + $EnginePort)
            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName         = $PythonExe.Source
            $psi.Arguments        = 'api_v2.py -a 127.0.0.1 -p ' + $EnginePort
            $psi.WorkingDirectory = $Chosen
            $psi.UseShellExecute  = $false
            $psi.CreateNoWindow   = $true
            try { [void][System.Diagnostics.Process]::Start($psi); $Probe.started = $true }
            catch { Note ('api_v2.py start failed: ' + $_.Exception.Message) }

            for ($i = 0; $i -lt 60; $i++) {
                Start-Sleep -Milliseconds 500
                try {
                    $r1 = Invoke-WebRequest -Uri $docsUrl -TimeoutSec 2 -UseBasicParsing
                    if ($r1.StatusCode -eq 200) { $Probe.reachable = $true; break }
                } catch { }
            }
        } else {
            Note 'python not on PATH; api_v2.py not started'
        }
    }

    if ($Probe.reachable) {
        try {
            $r = Invoke-WebRequest -Uri $docsUrl -TimeoutSec 5 -UseBasicParsing
            $Probe.status = $r.StatusCode
            $body = $r.Content -replace '\s+', ' '
            if ($body.Length -gt 300) { $body = $body.Substring(0, 300) + '...' }
            $Probe.body = $body
            Say ('   /docs -> ' + $Probe.status)
        } catch {
            Say ('   /docs read failed: ' + $_.Exception.Message)
        }
    } else {
        Say '   engine not reachable; start it with start-training-webui.bat then retry'
    }
}

# ---------------------------------------------------------------------------
# 9. report
# ---------------------------------------------------------------------------
Head '9. report'
$Summary = [pscustomobject]@{
    finishedAt   = (Get-Date).ToString('s')
    machine      = $env:COMPUTERNAME
    workDir      = $WorkDir
    dryRun       = [bool]$DryRun
    engineRoot   = $Chosen
    gptWeights   = $GptDir
    sovitsWeights= $SovDir
    launcher     = $LauncherPath
    python       = $(if ($PythonExe) { $PythonExe.Source } else { '' })
    engine       = $Probe
    packages     = @($PkgReport)
    copies       = @($CopyReport)
    inventory    = @($Inventory)
    markers      = @($FoundMarkers)
    config       = @($ConfigScan)
    notes        = @($Notes)
}

if (-not $DryRun) {
    [void](New-Item -ItemType Directory -Path $WorkDir -Force)
    $jsonPath = Join-Path $WorkDir 'install-report.json'
    $Summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8
    Say ('   json -> ' + $jsonPath)

    $md = New-Object System.Collections.Generic.List[string]
    [void]$md.Add('# GPT-SoVITS voice pack install report')
    [void]$md.Add('')
    [void]$md.Add('- finished: ' + $Summary.finishedAt)
    [void]$md.Add('- machine: ' + $Summary.machine)
    [void]$md.Add('- engine root: ' + $Chosen)
    [void]$md.Add('- GPT weights dir: ' + $GptDir)
    [void]$md.Add('- SoVITS weights dir: ' + $SovDir)
    [void]$md.Add('- training launcher: ' + $LauncherPath)
    [void]$md.Add('')
    [void]$md.Add('## packages')
    foreach ($p in $PkgReport) { [void]$md.Add('- ' + $p.label + '  ok=' + $p.ok + '  ' + $p.actualSize + ' bytes') }
    [void]$md.Add('')
    [void]$md.Add('## placed')
    foreach ($c in $CopyReport) {
        [void]$md.Add('- ' + $c.name + ' [' + $c.kind + '] -> ' + $c.dest + '  ok=' + $c.ok)
    }
    [void]$md.Add('')
    [void]$md.Add('## training markers')
    foreach ($m in $Markers) { [void]$md.Add('- ' + $m + ': ' + ($FoundMarkers -contains $m)) }
    [void]$md.Add('')
    [void]$md.Add('## config keys touched by tts/sovits')
    foreach ($k in $ConfigScan) { [void]$md.Add('- ' + $k.path + ' = ' + $k.value) }
    [void]$md.Add('')
    [void]$md.Add('## notes')
    foreach ($n in $Notes) { [void]$md.Add('- ' + $n) }
    $mdPath = Join-Path $WorkDir 'install-report.md'
    Set-Content -LiteralPath $mdPath -Value $md -Encoding UTF8
    Say ('   md   -> ' + $mdPath)
}

Head 'done'
$bad = 0
foreach ($c in $CopyReport) { if (-not $c.ok) { $bad++ } }
Say ('   copies: ' + $CopyReport.Count + '  failed: ' + $bad)
Say ('   downloads: ' + $PkgReport.Count + '  failed: ' + $DownloadFailed)
if ($bad -gt 0)  { exit 2 }
if ($DownloadFailed -gt 0 -and $CopyReport.Count -eq 0) { exit 3 }
if (-not $Chosen) { exit 4 }
exit 0
