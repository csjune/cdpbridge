#Requires -Version 5.1
<#
.SYNOPSIS
    CdpBridge one-click installer for Windows.
.DESCRIPTION
    Downloads the CdpBridge Windows release binary and Chrome MV3 extension, verifies SHA256
    checksums, registers NativeMessagingHosts in HKCU Registry for installed Chromium
    browsers, and optionally merges the MCP server config.
.EXAMPLE
    irm https://raw.githubusercontent.com/csjune/cdpbridge/main/scripts/install.ps1 | iex
.EXAMPLE
    .\scripts\install.ps1 -Browser all -Mcp
#>
[CmdletBinding()]
param(
    [string]$Version = "latest",
    [string]$Repo = $(if ($env:CDPBRIDGE_REPO) { $env:CDPBRIDGE_REPO } else { "csjune/cdpbridge" }),
    [string]$Browser = "auto",
    [string]$BinDir = $(Join-Path $env:LOCALAPPDATA "CdpBridge\bin"),
    [string]$ExtensionDir = $(Join-Path $env:LOCALAPPDATA "CdpBridge\extension"),
    [string]$ExtensionId = "",
    [switch]$Mcp,
    [string]$McpConfig = "",
    [switch]$NoExtension,
    [switch]$NoSkill,
    [switch]$NoPathUpdate,
    [switch]$FromSource
)

$ErrorActionPreference = "Stop"

function Resolve-ReleaseTag {
    param([string]$RepoName, [string]$RequestedVersion)
    if ($RequestedVersion -ne "latest") {
        if ($RequestedVersion.StartsWith("v")) { return $RequestedVersion }
        return "v$RequestedVersion"
    }
    $apiUrl = "https://api.github.com/repos/$RepoName/releases/latest"
    $headers = @{
        "Accept"     = "application/vnd.github+json"
        "User-Agent" = "cdpbridge-installer"
    }
    $release = Invoke-RestMethod -Uri $apiUrl -Headers $headers
    if (-not $release.tag_name) {
        throw "Failed to resolve latest release tag from $apiUrl"
    }
    return [string]$release.tag_name
}

function Test-Sha256FromFile {
    param([string]$SumsPath, [string]$FilePath)
    if (-not (Test-Path $SumsPath)) { return }
    $fileName = Split-Path -Leaf $FilePath
    $expected = $null
    foreach ($line in Get-Content -Path $SumsPath) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            if ($Matches[2] -eq $fileName) {
                $expected = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $expected) {
        Write-Warning "Checksum entry not found for $fileName; skipping verification"
        return
    }
    $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
        throw "SHA256 mismatch for $fileName (expected $expected, got $actual)"
    }
    Write-Host "Verified SHA256 for $fileName"
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("cdpbridge-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

try {
    $bridgeExe = ""
    $skillPath = ""

    if ($FromSource) {
        if (-not (Test-Path "bridge\Cargo.toml")) {
            throw "-FromSource must be run from the CdpBridge repository root"
        }
        Write-Host "Building CdpBridge bridge from source..."
        Push-Location "bridge"
        try {
            & cargo build --release --locked
            if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
        } finally {
            Pop-Location
        }
        $bridgeExe = (Resolve-Path "bridge\target\release\cdpbridge.exe").Path
        if (-not $NoSkill -and (Test-Path "skill\cdpbridge\SKILL.md")) {
            $skillPath = (Resolve-Path "skill\cdpbridge\SKILL.md").Path
        }
        if (-not $NoExtension -and (Test-Path "extension")) {
            $ExtensionDir = (Resolve-Path "extension").Path
            Write-Host "Using local unpacked extension directory: $ExtensionDir"
        }
    } else {
        $tag = Resolve-ReleaseTag -RepoName $Repo -RequestedVersion $Version
        $baseUrl = "https://github.com/$Repo/releases/download/$tag"
        $archiveName = "cdpbridge-$tag-windows-x86_64.zip"
        $archivePath = Join-Path $tmpDir $archiveName
        $sumsPath = Join-Path $tmpDir "SHA256SUMS.txt"

        Write-Host "Downloading CdpBridge $tag (windows-x86_64) from $Repo..."
        Invoke-WebRequest -Uri "$baseUrl/$archiveName" -OutFile $archivePath -UseBasicParsing
        try {
            Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumsPath -UseBasicParsing
            Test-Sha256FromFile -SumsPath $sumsPath -FilePath $archivePath
        } catch {
            Write-Warning "Could not download SHA256SUMS.txt; proceeding without checksum verification"
        }

        $bridgeStage = Join-Path $tmpDir "bridge"
        Expand-Archive -Path $archivePath -DestinationPath $bridgeStage -Force
        $bridgeExe = Join-Path $bridgeStage "cdpbridge.exe"
        if (-not (Test-Path $bridgeExe)) {
            throw "cdpbridge.exe not found inside $archiveName"
        }

        $stagedSkill = Join-Path $bridgeStage "SKILL.md"
        if (-not $NoSkill -and (Test-Path $stagedSkill)) {
            $skillPath = $stagedSkill
        }

        if (-not $NoExtension) {
            $extZipName = "cdpbridge-extension-$tag.zip"
            $extZipPath = Join-Path $tmpDir $extZipName
            try {
                Invoke-WebRequest -Uri "$baseUrl/$extZipName" -OutFile $extZipPath -UseBasicParsing
                Test-Sha256FromFile -SumsPath $sumsPath -FilePath $extZipPath
                if (Test-Path $ExtensionDir) {
                    Remove-Item -Path $ExtensionDir -Recurse -Force
                }
                New-Item -ItemType Directory -Force -Path $ExtensionDir | Out-Null
                Expand-Archive -Path $extZipPath -DestinationPath $ExtensionDir -Force
                Write-Host "Extracted Chrome MV3 extension to: $ExtensionDir"
            } catch {
                Write-Warning "Could not download $extZipName; load extension/ manually from the repository"
            }
        }
    }

    $installArgs = @("install", "--browser", $Browser, "--bin-dir", $BinDir)
    if ($ExtensionId) {
        $installArgs += @("--extension-id", $ExtensionId)
    }
    if ($Mcp) {
        $installArgs += "--mcp"
    }
    if ($McpConfig) {
        $installArgs += @("--mcp-config", $McpConfig)
    }
    if ($skillPath) {
        $installArgs += @("--skill", $skillPath)
    }

    & $bridgeExe @installArgs
    if ($LASTEXITCODE -ne 0) {
        throw "cdpbridge install failed with exit code $LASTEXITCODE"
    }

    $installedExe = Join-Path $BinDir "cdpbridge.exe"

    if (-not $NoPathUpdate) {
        $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
        $entries = @()
        if ($userPath) {
            $entries = $userPath.Split(";") | Where-Object { $_ -ne "" }
        }
        $alreadyInPath = $entries | Where-Object { $_.TrimEnd("\") -ieq $BinDir.TrimEnd("\") }
        if (-not $alreadyInPath) {
            $newPath = ($entries + $BinDir) -join ";"
            [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
            $env:Path = "$BinDir;$env:Path"
            Write-Host "Added $BinDir to User PATH (restart open terminals to pick it up)"
        }
    }

    Write-Host ""
    & $installedExe status --bin-dir $BinDir

    Write-Host ""
    Write-Host "=== Next Steps ==="
    if (-not $NoExtension) {
        Write-Host "1. Open chrome://extensions in your Chromium browser"
        Write-Host "2. Enable 'Developer mode'"
        Write-Host "3. Click 'Load unpacked' and select: $ExtensionDir"
    }
    $escapedExe = $installedExe.Replace("\", "\\")
    Write-Host "4. Add CdpBridge to your MCP client:"
    Write-Host "   {`"mcpServers`": {`"cdpbridge`": {`"command`": `"$escapedExe`", `"args`": [`"mcp`"]}}}"
} finally {
    if (Test-Path $tmpDir) {
        Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
