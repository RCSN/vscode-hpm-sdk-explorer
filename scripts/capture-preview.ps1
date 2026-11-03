param([string]$BrowserPath = 'C:/Program Files/Google/Chrome/Application/chrome.exe', [string]$Page = 'index.html', [string]$OutputName = 'preview.png')
$ErrorActionPreference = 'Stop'
$extensionRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$previewRoot = Join-Path $extensionRoot '.preview'
if ([System.IO.Path]::GetFileName($Page) -ne $Page -or [System.IO.Path]::GetFileName($OutputName) -ne $OutputName) { throw 'Preview page and output must be filenames.' }
$index = Join-Path $previewRoot $Page
if (-not (Test-Path -LiteralPath $index)) { throw 'Run node scripts/preview.js first.' }
$screenshot = Join-Path $previewRoot $OutputName
$arguments = @(
    '--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    ('--user-data-dir="' + (Join-Path $previewRoot 'browser-profile') + '"'),
    '--window-size=1180,920', '--hide-scrollbars', '--virtual-time-budget=2500',
    ('--screenshot="' + $screenshot + '"'), ([System.Uri]::new($index).AbsoluteUri)
)
$process = Start-Process -FilePath $BrowserPath -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $previewRoot 'browser.stdout.log') -RedirectStandardError (Join-Path $previewRoot 'browser.stderr.log')
if (-not $process.WaitForExit(30000)) { throw 'Preview screenshot timed out. Inspect browser.stderr.log.' }
if (-not (Test-Path -LiteralPath $screenshot)) { Get-Content -LiteralPath (Join-Path $previewRoot 'browser.stderr.log') -Tail 30; throw 'Screenshot was not created.' }
Write-Output $screenshot
