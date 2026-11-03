param([string]$CodePath = '', [string]$CmakeExtensionPath = '', [string]$SdkSourceRoot = '', [string]$ToolchainPath = $env:GNURISCV_TOOLCHAIN_PATH, [switch]$MultiRoot, [switch]$MissingRegistration, [switch]$MissingLanguageRegistration, [switch]$Bootstrap, [string]$ZccPath = '', [switch]$FreshProfile)
$ErrorActionPreference = 'Stop'
$extensionRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$fixtureRoot = Join-Path $extensionRoot '.test-workspace'
$profileRoot = Join-Path $extensionRoot '.test-profile'
if ($FreshProfile) { $profileRoot = Join-Path $profileRoot ('run-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) }
$extensionsRoot = Join-Path $extensionRoot '.test-extensions'
$utf8 = [System.Text.UTF8Encoding]::new($false)
if (-not $CodePath) {
    $codeCommand = (Get-Command code.cmd -ErrorAction Stop).Source
    $CodePath = [System.IO.Path]::GetFullPath((Join-Path (Split-Path $codeCommand) '../Code.exe'))
}
if (-not $CmakeExtensionPath) {
    $extensionsHome = Join-Path $env:USERPROFILE '.vscode/extensions'
    $CmakeExtensionPath = (Get-ChildItem -LiteralPath $extensionsHome -Directory -Filter 'ms-vscode.cmake-tools-*' | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
}
if (-not $CmakeExtensionPath) { throw 'Install CMake Tools before running host tests.' }
$cmakePath = (Get-Command cmake -ErrorAction Stop).Source
$ninjaPath = (Get-Command ninja -ErrorAction Stop).Source
$previousBackup = Join-Path $fixtureRoot '.vscode/hpm-explorer.settings-backup.json'
if (Test-Path -LiteralPath $previousBackup) { Move-Item -LiteralPath $previousBackup -Destination ($previousBackup + '.' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '.before-test') }

function Write-Fixture([string]$RelativePath, [string]$Content) {
    $filename = Join-Path $fixtureRoot $RelativePath
    [System.IO.Directory]::CreateDirectory((Split-Path $filename)) | Out-Null
    [System.IO.File]::WriteAllText($filename, $Content, $utf8)
}

[System.IO.Directory]::CreateDirectory((Join-Path $profileRoot 'User')) | Out-Null
[System.IO.Directory]::CreateDirectory($extensionsRoot) | Out-Null
$extensionLink = Join-Path $extensionsRoot (Split-Path $CmakeExtensionPath -Leaf)
if (-not (Test-Path -LiteralPath $extensionLink)) { New-Item -ItemType Junction -Path $extensionLink -Target $CmakeExtensionPath | Out-Null }
[System.IO.File]::WriteAllText((Join-Path $profileRoot 'User/settings.json'), '{"security.workspace.trust.enabled":false,"update.mode":"none","extensions.autoCheckUpdates":false,"extensions.autoUpdate":false,"telemetry.telemetryLevel":"off","cmake.configureOnOpen":false,"workbench.startupEditor":"none"}', $utf8)

$application = @'
cmake_minimum_required(VERSION 3.20)
find_package(hpm-sdk REQUIRED HINTS "$ENV{HPM_SDK_BASE}")
project(explorer_smoke NONE)
file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/output")
file(WRITE "${CMAKE_BINARY_DIR}/config.json" "{\"source\":\"${CMAKE_CURRENT_SOURCE_DIR}\",\"board\":\"${BOARD}\",\"memory\":\"${HPM_BUILD_TYPE}\",\"type\":\"${CMAKE_BUILD_TYPE}\"}")
add_custom_target(smoke ALL COMMAND "${CMAKE_COMMAND}" -E copy "${CMAKE_BINARY_DIR}/config.json" "${CMAKE_BINARY_DIR}/output/built.json")
file(WRITE "${CMAKE_BINARY_DIR}/check-environment.cmake" [=[
file(WRITE "${ENV_REPORT}" "$ENV{HPM_SDK_BASE}\n$ENV{GNURISCV_TOOLCHAIN_PATH}\n$ENV{EXPLORER_COMMON}\n$ENV{EXPLORER_CONFIGURE}\n")
]=])
execute_process(COMMAND "${CMAKE_COMMAND}" "-DENV_REPORT=${CMAKE_BINARY_DIR}/configure-environment.txt" -P "${CMAKE_BINARY_DIR}/check-environment.cmake" COMMAND_ERROR_IS_FATAL ANY)
add_custom_target(environment_check ALL COMMAND "${CMAKE_COMMAND}" "-DENV_REPORT=${CMAKE_BINARY_DIR}/build-environment.txt" -P "${CMAKE_BINARY_DIR}/check-environment.cmake" VERBATIM)

'@
Write-Fixture 'samples/hello_world/CMakeLists.txt' $application
Write-Fixture 'samples/demo/CMakeLists.txt' $application
Write-Fixture 'samples/cherryrb/CMakeLists.txt' $application
Write-Fixture 'samples/cherryusb/device/audio/audio_v2_headset/CMakeLists.txt' $application
Write-Fixture 'samples/demo/README_zh.rst' "Host test demo`n==============`n"
Write-Fixture 'samples/unsupported/CMakeLists.txt' $application
Write-Fixture 'samples/unsupported/app.yaml' "dependency:`n  - board_sdram`n"
if (-not $SdkSourceRoot) {
    $launch = Get-Content -LiteralPath (Join-Path $extensionRoot '.vscode/launch.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $SdkSourceRoot = $launch.inputs[0].default
}
foreach ($name in @('get_board_info.py','get_app_info.py','check_board_cap.py','check_excluded_targets.py')) {
    Write-Fixture ('scripts/' + $name) (Get-Content -LiteralPath (Join-Path $SdkSourceRoot ('scripts/' + $name)) -Raw -Encoding UTF8)
}
Write-Fixture 'cmake/application.cmake' 'set(supported_hpm_build_types "ram|flash_xip")'
Write-Fixture 'cmake/hpm-sdk-config.cmake' @'
# Match the real SDK: lowercase the normal variable without forcing the cache.
string(TOLOWER "${CMAKE_BUILD_TYPE}" CMAKE_BUILD_TYPE)
'@
Write-Fixture 'boards/hpm5100evk/hpm5100evk.yaml' "board:`n  soc: HPM5151`n  device: HPM5151xPEx`n  openocd-soc: hpm5100`n  openocd-probe: cmsis_dap`n  feature:`n    - board_gpio`n"
Write-Fixture 'boards/hpm6800evk/hpm6800evk.yaml' "board:`n  soc: HPM6880`n  device: HPM6880xBDx`n  openocd-soc: hpm6880`n  openocd-probe: ft2232`n  feature:`n    - board_sdram`n"
Write-Fixture 'boards/hpm5300evk/hpm5300evk.yaml' "board:`n  soc: HPM5361`n  device: HPM5361xCBx`n  openocd-soc: hpm5300`n  openocd-probe: ft2232`n  feature:`n    - board_gpio`n"
foreach ($file in @('probes/cmsis_dap.cfg','probes/ft2232.cfg','probes/nds_aice_micro.cfg','soc/hpm5100.cfg','soc/hpm5300.cfg','soc/hpm6880.cfg','boards/hpm5100evk.cfg','boards/hpm5300evk.cfg','boards/hpm6800evk.cfg')) { Write-Fixture ('boards/openocd/' + $file) '# Isolated test fixture; never connects to hardware.' }
foreach ($soc in @('HPM5100/HPM5151','HPM5300/HPM5361','HPM6800/HPM6880')) {
    Write-Fixture ('soc/' + $soc + '/' + ($soc.Split('/')[-1]) + '_svd.xml') '<device />'
    Write-Fixture ('soc/' + $soc + '/soc_modules.list') "HPMSOC_HAS_HPMSDK_GPIO=y`n"
}
Write-Fixture '.vscode/custom-probe.cfg' '# Custom probe test, never executed.'
Write-Fixture '.vscode/launch.json' '{"version":"0.2.0","configurations":[{"name":"Old JLink","type":"cortex-debug","request":"launch","servertype":"jlink","device":"HPM6880xBDx","interface":"jtag","executable":"${workspaceFolder}/old-demo.elf","preLaunchTask":"Keep task"},{"name":"Other application","type":"cppdbg","request":"launch","program":"other.exe"}],"inputs":[{"id":"keep","type":"promptString","description":"keep"}]}'
Write-Fixture 'soc/HPM5100/HPM5151/soc_modules.list' "HPMSOC_HAS_HPMSDK_GPIO=y`n"
[System.IO.Directory]::CreateDirectory((Join-Path $fixtureRoot 'toolchain/bin')) | Out-Null
$settings = @{
    'cmake.sourceDirectory' = '${workspaceFolder}/samples/hello_world'
    'cmake.buildDirectory' = '${workspaceFolder}/old-output'
    'cmake.configureOnOpen' = $false
    'cmake.configureOnEdit' = $false
    'cmake.automaticReconfigure' = $false
    'cmake.cmakePath' = $cmakePath
    'cmake.generator' = 'Ninja'
    'cmake.configureArgs' = @('-DBOARD=hpm5100evk', '-DHPM_BUILD_TYPE=flash_xip', '-DFEATURE=ON')
    'cmake.configureSettings' = @{ 'KEEP_ME' = 'yes'; 'CMAKE_MAKE_PROGRAM' = $ninjaPath }
    'cmake.environment' = @{ 'GNURISCV_TOOLCHAIN_PATH' = 'stale-toolchain'; 'EXPLORER_COMMON' = 'common-kept' }
    'cmake.configureEnvironment' = @{ 'GNURISCV_TOOLCHAIN_PATH' = (Join-Path $fixtureRoot 'toolchain'); 'EXPLORER_CONFIGURE' = 'configure-only' }
}
Write-Fixture '.vscode/settings.json' ($settings | ConvertTo-Json -Depth 6)

# Only link known tool directories into the isolated fixture. The extension never
# executes firmware or opens a hardware session during this test.
$bundleRoot = Join-Path $fixtureRoot 'sdk_env_fixture'
$actualBundle = Split-Path (Split-Path $ToolchainPath)
$openOcdPath = Join-Path $actualBundle 'tools/openocd/openocd.exe'
if (-not (Test-Path -LiteralPath $openOcdPath)) { throw 'The integration test requires the SDK environment OpenOCD executable.' }
$links = @{
    'tools/cmake' = Split-Path (Split-Path $cmakePath)
    'tools/ninja' = Split-Path $ninjaPath
    'tools/python3' = Split-Path (Get-Command python -ErrorAction Stop).Source
    'tools/openocd' = Split-Path $openOcdPath
    'toolchains/gcc' = $ToolchainPath
}
foreach ($relative in $links.Keys) {
    $link = Join-Path $bundleRoot $relative
    [System.IO.Directory]::CreateDirectory((Split-Path $link)) | Out-Null
    if (Test-Path -LiteralPath $link) {
        $entry = Get-Item -LiteralPath $link -Force
        if ($entry.LinkType -ne 'Junction') { throw 'The fixture tool path must be a junction.' }
        if ([System.IO.Path]::GetFullPath($entry.Target[0]) -ne [System.IO.Path]::GetFullPath($links[$relative])) {
            $absoluteLink = [System.IO.Path]::GetFullPath($link)
            $allowedBase = [System.IO.Path]::GetFullPath($bundleRoot).TrimEnd('\') + '\'
            if (-not $absoluteLink.StartsWith($allowedBase, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Fixture link is outside the isolated bundle.' }
            [System.IO.Directory]::Delete($absoluteLink)
        }
    }
    if (-not (Test-Path -LiteralPath $link)) { New-Item -ItemType Junction -Path $link -Target $links[$relative] | Out-Null }
}
if ($Bootstrap) {
    Write-Fixture '.vscode/settings.json' '{}'
    Write-Fixture 'build/bootstrap-sentinel.txt' 'automatic environment setup must not build or delete outputs'
}


$testEnvironment = @{
    HPM_SDK_BASE = $fixtureRoot; GNURISCV_TOOLCHAIN_PATH = $ToolchainPath
    CMAKE = $cmakePath; NINJA = $ninjaPath; PYTHON3 = (Get-Command python -ErrorAction Stop).Source
    OPENOCD = $openOcdPath; HPM_SDK_TOOLCHAIN_VARIANT = 'gcc'
}
Write-Fixture '.vscode/hpm-explorer-test-tools.json' ($testEnvironment | ConvertTo-Json -Depth 4)


$workspaceArgument = $fixtureRoot
if ($MultiRoot) {
    $otherRoot = Join-Path $extensionRoot '.test-other-workspace'
    [System.IO.Directory]::CreateDirectory((Join-Path $otherRoot '.vscode')) | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $otherRoot 'CMakeLists.txt'), "cmake_minimum_required(VERSION 3.20)`nproject(other_project NONE)`n", $utf8)
    [System.IO.File]::WriteAllText((Join-Path $otherRoot '.vscode/settings.json'), '{"cmake.configureOnOpen":false,"cmake.configureOnEdit":false}', $utf8)
    $workspaceArgument = Join-Path $extensionRoot '.test-multi.code-workspace'
    $workspaceData = @{ folders = @(@{ path = $fixtureRoot; name = 'test-sdk' }, @{ path = $otherRoot; name = 'other-project' }); settings = @{ 'cmake.configureOnOpen' = $false } }
    [System.IO.File]::WriteAllText($workspaceArgument, ($workspaceData | ConvertTo-Json -Depth 5), $utf8)
}

$developmentRoot = $extensionRoot
if ($MissingRegistration -or $MissingLanguageRegistration) {
    $fixtureName = if ($MissingLanguageRegistration) { 'language-registration-fixture' } else { 'registration-fixture' }
    $developmentRoot = Join-Path $extensionRoot ('.test-artifacts/' + $fixtureName)
    [System.IO.Directory]::CreateDirectory($developmentRoot) | Out-Null
    foreach ($directory in @('src','media')) { Copy-Item -LiteralPath (Join-Path $extensionRoot $directory) -Destination $developmentRoot -Recurse -Force }
    $manifest = Get-Content -LiteralPath (Join-Path $extensionRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($file in Get-ChildItem -LiteralPath $extensionRoot -Filter 'package.nls*.json' -File) { Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $developmentRoot $file.Name) -Force }
    if ($MissingLanguageRegistration) { $manifest.contributes.configuration.properties.PSObject.Properties.Remove('hpmExplorer.language') }
    else { $manifest.contributes.configuration.properties.PSObject.Properties.Remove('hpmExplorer.sdkPath') }
    [System.IO.File]::WriteAllText((Join-Path $developmentRoot 'package.json'), ($manifest | ConvertTo-Json -Depth 20), $utf8)
}

$arguments = @(
    '--new-window', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
    '--user-data-dir', ('"' + $profileRoot + '"'),
    '--extensions-dir', ('"' + $extensionsRoot + '"'),
    ('--extensionDevelopmentPath="' + $developmentRoot + '"'),
    ('--extensionTestsPath="' + (Join-Path $extensionRoot 'test/host') + '"'),
    ('"' + $workspaceArgument + '"')
)
$stdout = Join-Path $profileRoot 'host.stdout.log'
$stderr = Join-Path $profileRoot 'host.stderr.log'
$reportFile = Join-Path $fixtureRoot 'test-report.json'
[System.IO.File]::WriteAllText($reportFile, '{"passed":false,"running":true}', $utf8)
$electronNodeMode = $env:ELECTRON_RUN_AS_NODE
$previousRegistrationTest = $env:HPM_EXPLORER_TEST_MISSING_REGISTRATION
$previousLanguageRegistrationTest = $env:HPM_EXPLORER_TEST_MISSING_LANGUAGE_REGISTRATION
$previousBootstrapTest = $env:HPM_EXPLORER_TEST_BOOTSTRAP
$previousZccTest = $env:HPM_EXPLORER_TEST_ZCC_PATH
try {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    $env:HPM_EXPLORER_TEST_MISSING_REGISTRATION = if ($MissingRegistration) { '1' } else { '0' }
    $env:HPM_EXPLORER_TEST_MISSING_LANGUAGE_REGISTRATION = if ($MissingLanguageRegistration) { '1' } else { '0' }
    $env:HPM_EXPLORER_TEST_BOOTSTRAP = if ($Bootstrap) { '1' } else { '0' }
    $env:HPM_EXPLORER_TEST_ZCC_PATH = $ZccPath
    $process = Start-Process -FilePath $CodePath -ArgumentList $arguments -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
} finally {
    $env:HPM_EXPLORER_TEST_MISSING_REGISTRATION = $previousRegistrationTest
    $env:HPM_EXPLORER_TEST_MISSING_LANGUAGE_REGISTRATION = $previousLanguageRegistrationTest
    $env:HPM_EXPLORER_TEST_BOOTSTRAP = $previousBootstrapTest
    $env:HPM_EXPLORER_TEST_ZCC_PATH = $previousZccTest
    if ($null -ne $electronNodeMode) { $env:ELECTRON_RUN_AS_NODE = $electronNodeMode }
}
Write-Output "Extension host PID: $($process.Id). Report: $(Join-Path $fixtureRoot 'test-report.json')"
if (-not $process.WaitForExit(60000)) {
    Write-Output 'Extension host still running. Inspect the isolated profile logs and test report.'
    exit 2
}
$report = Get-Content -LiteralPath $reportFile -Raw -Encoding UTF8 | ConvertFrom-Json
$report | ConvertTo-Json -Depth 6
if (-not $report.passed) { Get-Content -LiteralPath $stderr -Tail 40 -Encoding UTF8; exit 1 }
exit 0
