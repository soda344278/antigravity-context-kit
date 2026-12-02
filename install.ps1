[CmdletBinding()]
param(
    [string]$InstallDirectory = (Join-Path $HOME '.gemini/config/plugins/antigravity-context-kit')
)

$ErrorActionPreference = 'Stop'
$installPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDirectory)

if ($PSScriptRoot -ne $installPath) {
    New-Item -ItemType Directory -Path $installPath -Force | Out-Null
    $entries = @(
        'assets', 'scripts', 'sidecars', 'skills', 'src',
        'plugin.json', 'hooks.json', 'mcp_config.json', 'pricing-catalog.json',
        'LICENSE', 'README.md', 'install.ps1', 'install.sh'
    )
    foreach ($entry in $entries) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry) -Destination $installPath -Recurse -Force
    }
}

Write-Output "Installed Antigravity Context Kit at $installPath"
