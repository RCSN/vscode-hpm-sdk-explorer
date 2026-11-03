param([switch]$MultiRoot)
$ErrorActionPreference = 'Stop'
$extensionRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$fixtureRoot = Join-Path $extensionRoot '.debug-workspace'
$profileRoot = Join-Path $extensionRoot '.debug-profile'
$utf8 = [Text.UTF8Encoding]::new($false)
function Write-Fixture([string]$Relative, [string]$Content) {
    $filename = Join-Path $fixtureRoot $Relative
    [IO.Directory]::CreateDirectory((Split-Path $filename)) | Out-Null
    [IO.File]::WriteAllText($filename, $Content, $utf8)
}
Write-Fixture 'cmake/application.cmake' 'set(supported_hpm_build_types "ram|flash_xip")'
Write-Fixture 'samples/hello_world/CMakeLists.txt' 'find_package(hpm-sdk REQUIRED)'
Write-Fixture 'boards/hpm5100evk/hpm5100evk.yaml' "board:`n  soc: HPM5151`n  device: HPM5151xPEx`n  openocd-soc: hpm5100`n  openocd-probe: cmsis_dap`n"
Write-Fixture '.vscode/launch.json' @'
{
  // Keep the user's comments in the backup
  "version": "0.2.0",
  "configurations": [
    { "name": "Original", "type": "cortex-debug", "request": "launch", "servertype": "jlink", "device": "HPM6880xBDx", "interface": "jtag", "executable": "${workspaceFolder}/build/output/demo.elf", "preLaunchTask": "Preserve build task" },
    { "name": "Other", "type": "cppdbg", "request": "launch" }
  ],
  "inputs": [{ "id": "keep-input", "type": "promptString", "description": "Keep me" }],
  "compounds": [{ "name": "Keep compound", "configurations": ["Other"] }]
}
'@
Write-Fixture '.vscode/settings.json' '{"cmake.configureOnOpen":false}'
Write-Fixture 'test-report.json' '{"running":true}'
$profileData = Join-Path $profileRoot 'User/settings.json'
[IO.Directory]::CreateDirectory((Split-Path $profileData)) | Out-Null
[IO.File]::WriteAllText($profileData, '{"security.workspace.trust.enabled":false,"update.mode":"none","extensions.autoCheckUpdates":false,"extensions.autoUpdate":false,"telemetry.telemetryLevel":"off","workbench.startupEditor":"none","cmake.configureOnOpen":false}', $utf8)
$extensionsRoot = Join-Path $profileRoot 'extensions'
[IO.Directory]::CreateDirectory($extensionsRoot) | Out-Null
$workspaceArgument = $fixtureRoot
if ($MultiRoot) {
    $otherRoot = Join-Path $extensionRoot '.debug-other-workspace'
    [IO.Directory]::CreateDirectory((Join-Path $otherRoot '.vscode')) | Out-Null
    [IO.File]::WriteAllText((Join-Path $otherRoot '.vscode/launch.json'), '{"version":"0.2.0","configurations":[{"name":"Untouched","type":"cppdbg","request":"launch"}]}', $utf8)
    $workspaceArgument = Join-Path $extensionRoot '.debug-multi.code-workspace'
    [IO.File]::WriteAllText($workspaceArgument, (@{ folders = @(@{path=$fixtureRoot},@{path=$otherRoot}) } | ConvertTo-Json -Depth 5), $utf8)
}
$codeCommand = (Get-Command code.cmd).Source
$codePath = [IO.Path]::GetFullPath((Join-Path (Split-Path $codeCommand) '../Code.exe'))
$arguments = @('--new-window','--skip-welcome','--skip-release-notes','--disable-workspace-trust', ('--user-data-dir="' + $profileRoot + '"'), ('--extensions-dir="' + $extensionsRoot + '"'), ('--extensionDevelopmentPath="' + $extensionRoot + '"'), ('--extensionTestsPath="' + (Join-Path $extensionRoot 'test/debug-host') + '"'), ('"' + $workspaceArgument + '"'))
$electronNodeMode = $env:ELECTRON_RUN_AS_NODE
try {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    $process = Start-Process -FilePath $codePath -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $profileRoot 'stdout.log') -RedirectStandardError (Join-Path $profileRoot 'stderr.log')
} finally { if ($null -ne $electronNodeMode) { $env:ELECTRON_RUN_AS_NODE = $electronNodeMode } }
if (-not $process.WaitForExit(45000)) { throw 'Debug host test timed out.' }
$report = Get-Content (Join-Path $fixtureRoot 'test-report.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$report | ConvertTo-Json -Depth 6
if (-not $report.passed) { exit 1 }
