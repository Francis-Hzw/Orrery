param([Parameter(Mandatory = $true)][string]$NativeDirectory)
$ErrorActionPreference = 'Stop'
$config = Get-Content -LiteralPath (Join-Path $NativeDirectory 'tauri.conf.json') -Raw | ConvertFrom-Json
if ($config.bundle.windows.webviewInstallMode.type -ne 'skip') { throw 'WebView2 install mode must be skip' }
$version = $config.version
$bundle = Join-Path $NativeDirectory 'target/release/bundle'
$msi = Join-Path $bundle "msi/Orrery_$($version)_x64_en-US.msi"
$nsis = Join-Path $bundle "nsis/Orrery_$($version)_x64-setup.exe"
foreach ($file in @($msi, $nsis)) {
    if ((Get-Item -LiteralPath $file).Length -eq 0) { throw "Empty installer: $file" }
}
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.OpenDatabase($msi, 0)
function Read-Column([string]$query) {
    $view = $database.OpenView($query)
    $view.Execute()
    try { while ($record = $view.Fetch()) { $record.StringData(1) } } finally { $view.Close() }
}
$names = @(Read-Column 'SELECT FileName FROM File') | ForEach-Object { ($_ -split '[|]')[-1] }
# MSI stores short|long names. Neither the File nor Binary table may carry an installer.
foreach ($required in @('orrery-desktop.exe', 'orrery-harness.exe', 'server.mjs')) {
    if (-not ($names | Where-Object { ($_ -split '[|]')[-1] -eq $required })) { throw "MSI missing $required" }
}
$binaryNames = @(Read-Column 'SELECT Name FROM Binary')
if (@($names + $binaryNames | Where-Object { $_ -match '(?i)webview.*(setup|installer)|install-webview' }).Count) {
    throw 'WebView2 installer present in MSI'
}
# This is the source compiled by makensis for this exact build. Empty mode and paths
# remove the conditional download/embed sections; filename string scans cannot prove this.
$nsiPath = Join-Path $NativeDirectory 'target/release/nsis/x64/installer.nsi'
$nsi = Get-Content -LiteralPath $nsiPath -Raw
foreach ($define in @('INSTALLWEBVIEW2MODE', 'WEBVIEW2BOOTSTRAPPERPATH', 'WEBVIEW2INSTALLERPATH')) {
    if ($nsi -notmatch ('(?m)^!define ' + $define + ' ""\s*$')) { throw "NSIS $define is not empty" }
}
foreach ($name in @('harness\orrery-harness.exe', 'harness\server.mjs')) {
    if (-not $nsi.Contains('/oname=' + $name)) { throw "NSIS missing $name" }
}
Write-Output 'MSI File/Binary tables and compiled NSIS inputs verified: no WebView2 installer.'
