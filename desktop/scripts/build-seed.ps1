# Build desktop/seed: what the Windows installer carries so Crewly runs on a
# PC with nothing installed.
#
#   node.zip    Node.js 22 (win-x64), checksum verified against nodejs.org
#   git.zip     Git for Windows, portable edition (gives Git Bash)
#   jq.exe      jq
#   crewly.zip  an npm prefix with Crewly installed from the given tarball
#   manifest.json  the version of each
#
# Usage (from the repository root, on Windows, with 7z and gh on PATH):
#   pwsh desktop/scripts/build-seed.ps1 -Tarball crewly-1.2.3.tgz
param(
    [Parameter(Mandatory = $true)][string]$Tarball,
    [string]$Out = 'desktop/seed',
    [string]$Work = 'desktop/seed-work'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Assert-LastExit {
    param([string]$What)
    if ($LASTEXITCODE -ne 0) { throw "$What failed with exit code $LASTEXITCODE" }
}

# Number of files and folders in a folder: what `tar -xv` prints one line each for.
function Get-EntryCount {
    param([string]$Folder)
    (Get-ChildItem -LiteralPath $Folder -Recurse -Force | Measure-Object).Count
}

# Delete files nothing reads at run time. The first start writes every file
# of the seed to disk and antivirus scans each one, so fewer files is a
# faster first start.
function Remove-Unneeded {
    param([string]$Root, [string[]]$Folders = @(), [string[]]$Patterns = @())
    $before = Get-EntryCount $Root
    foreach ($f in $Folders) {
        $path = Join-Path $Root $f
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
    if ($Patterns.Count -gt 0) {
        Get-ChildItem -LiteralPath $Root -Recurse -Force -File |
            Where-Object { $name = $_.Name; @($Patterns | Where-Object { $name -like $_ }).Count -gt 0 } |
            Remove-Item -Force
    }
    "  pruned ${Root}: $before -> $(Get-EntryCount $Root) entries"
}

function Compress-Folder {
    param([string]$Folder, [string]$Zip)
    if (Test-Path -LiteralPath $Zip) { Remove-Item -LiteralPath $Zip -Force }
    Push-Location $Folder
    try {
        # Stored, not compressed: the installer compresses everything once, far better than zip does.
        & 7z a -tzip -mx=0 -bso0 -bsp0 $Zip '*'
        Assert-LastExit "7z a $Zip"
    } finally { Pop-Location }
}

$Tarball = (Resolve-Path -LiteralPath $Tarball).Path
New-Item -ItemType Directory -Force -Path $Out, $Work | Out-Null
$Out = (Resolve-Path -LiteralPath $Out).Path
$Work = (Resolve-Path -LiteralPath $Work).Path

# --- Node.js -----------------------------------------------------------------
$nodeVersion = ((Invoke-RestMethod 'https://nodejs.org/dist/index.json') | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1).version
$nodeZipName = "node-$nodeVersion-win-x64.zip"
$nodeZip = Join-Path $Work $nodeZipName
Invoke-WebRequest "https://nodejs.org/dist/$nodeVersion/$nodeZipName" -OutFile $nodeZip
$sums = (Invoke-WebRequest "https://nodejs.org/dist/$nodeVersion/SHASUMS256.txt").Content
$expected = (($sums -split "`n") | Where-Object { $_ -match [regex]::Escape($nodeZipName) } | Select-Object -First 1).Split(' ')[0]
$actual = (Get-FileHash -LiteralPath $nodeZip -Algorithm SHA256).Hash.ToLower()
if ($expected -ne $actual) { throw "Node.js checksum mismatch: expected $expected, got $actual" }
Expand-Archive -LiteralPath $nodeZip -DestinationPath (Join-Path $Work 'node-x') -Force
$nodeDir = Join-Path $Work 'node'
if (Test-Path -LiteralPath $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force }
Move-Item -LiteralPath (Join-Path $Work "node-x/node-$nodeVersion-win-x64") -Destination $nodeDir
# npm's manual (thousands of small HTML and Markdown pages).
Remove-Unneeded $nodeDir -Folders 'node_modules/npm/docs', 'node_modules/npm/man'
$nodeEntries = Get-EntryCount $nodeDir
Compress-Folder $nodeDir (Join-Path $Out 'node.zip')
"node $nodeVersion"

# --- Git for Windows (portable) ----------------------------------------------
$gitRelease = gh api repos/git-for-windows/git/releases/latest | ConvertFrom-Json
$gitAsset = $gitRelease.assets | Where-Object { $_.name -match '^PortableGit-.*-64-bit\.7z\.exe$' } | Select-Object -First 1
if (-not $gitAsset) { throw 'No 64-bit PortableGit asset in the latest Git for Windows release' }
$gitExe = Join-Path $Work $gitAsset.name
Invoke-WebRequest $gitAsset.browser_download_url -OutFile $gitExe
if ($gitAsset.digest -and $gitAsset.digest.StartsWith('sha256:')) {
    $gitHash = (Get-FileHash -LiteralPath $gitExe -Algorithm SHA256).Hash.ToLower()
    if ($gitAsset.digest.Substring(7) -ne $gitHash) { throw 'Git for Windows checksum mismatch' }
}
$gitDir = Join-Path $Work 'git'
if (Test-Path -LiteralPath $gitDir) { Remove-Item -LiteralPath $gitDir -Recurse -Force }
& 7z x $gitExe "-o$gitDir" -y -bso0 -bsp0
Assert-LastExit '7z x PortableGit'
if (-not (Test-Path -LiteralPath (Join-Path $gitDir 'bin/bash.exe'))) { throw 'PortableGit has no bin/bash.exe' }
# Manuals and documentation; Git, Bash and the Unix tools stay whole.
Remove-Unneeded $gitDir -Folders 'mingw64/share/doc', 'usr/share/doc', 'usr/share/man', 'mingw64/share/man', 'usr/share/info', 'mingw64/share/info', 'usr/share/gtk-doc', 'mingw64/share/gtk-doc'
if (-not (Test-Path -LiteralPath (Join-Path $gitDir 'bin/bash.exe'))) { throw 'bin/bash.exe is gone after pruning' }
$gitEntries = Get-EntryCount $gitDir
Compress-Folder $gitDir (Join-Path $Out 'git.zip')
$gitVersion = $gitRelease.tag_name
"git $gitVersion"

# --- jq ----------------------------------------------------------------------
$jqRelease = gh api repos/jqlang/jq/releases/latest | ConvertFrom-Json
$jqAsset = $jqRelease.assets | Where-Object { $_.name -eq 'jq-windows-amd64.exe' } | Select-Object -First 1
if (-not $jqAsset) { throw 'No jq-windows-amd64.exe in the latest jq release' }
Invoke-WebRequest $jqAsset.browser_download_url -OutFile (Join-Path $Out 'jq.exe')
$jqVersion = $jqRelease.tag_name
"jq $jqVersion"

# --- Crewly, installed with the Node.js we ship --------------------------------
$npmPrefix = Join-Path $Work 'npm'
if (Test-Path -LiteralPath $npmPrefix) { Remove-Item -LiteralPath $npmPrefix -Recurse -Force }
New-Item -ItemType Directory -Force -Path $npmPrefix | Out-Null
$env:Path = "$nodeDir;$env:Path"
& (Join-Path $nodeDir 'npm.cmd') install -g --prefix $npmPrefix --no-audit --no-fund $Tarball
Assert-LastExit 'npm install crewly'
$pkgDir = Join-Path $npmPrefix 'node_modules/crewly'
if (-not (Test-Path -LiteralPath (Join-Path $pkgDir 'dist/cli/cli/src/index.js'))) { throw 'The installed Crewly has no CLI entry' }
Push-Location $pkgDir
try {
    & (Join-Path $nodeDir 'node.exe') -e "require('node-pty'); require('better-sqlite3'); console.log('native modules load')"
    Assert-LastExit 'native module check'
} finally { Pop-Location }
$crewlyVersion = (Get-Content -LiteralPath (Join-Path $pkgDir 'package.json') -Raw | ConvertFrom-Json).version
# Source maps and type declarations of Crewly's dependencies (not of Crewly itself): only compilers and debuggers read them.
$depsDir = Join-Path $pkgDir 'node_modules'
if (Test-Path -LiteralPath $depsDir) { Remove-Unneeded $depsDir -Patterns '*.map', '*.d.ts', '*.d.mts', '*.d.cts' }
Push-Location $pkgDir
try {
    & (Join-Path $nodeDir 'node.exe') (Join-Path $pkgDir 'dist/cli/cli/src/index.js') --version
    Assert-LastExit 'crewly --version after pruning'
    & (Join-Path $nodeDir 'node.exe') -e "require('node-pty'); require('better-sqlite3'); console.log('native modules load after pruning')"
    Assert-LastExit 'native module check after pruning'
} finally { Pop-Location }
$crewlyEntries = Get-EntryCount $npmPrefix
Compress-Folder $npmPrefix (Join-Path $Out 'crewly.zip')
"crewly $crewlyVersion"

"entries: node $nodeEntries, git $gitEntries, crewly $crewlyEntries"
@{ node = $nodeVersion; git = $gitVersion; jq = $jqVersion; crewly = $crewlyVersion; entries = @{ node = $nodeEntries; git = $gitEntries; crewly = $crewlyEntries } } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Out 'manifest.json') -Encoding utf8
Get-ChildItem -LiteralPath $Out | ForEach-Object { '{0,-16} {1,8:N1} MB' -f $_.Name, ($_.Length / 1MB) }
