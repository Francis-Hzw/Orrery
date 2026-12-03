param(
    [Parameter(Mandatory = $true)][string]$NativeDirectory,
    [Parameter(Mandatory = $true)][string]$Destination,
    [Parameter(Mandatory = $true)][string]$SevenZip
)
$ErrorActionPreference = 'Stop'
$config = Get-Content -LiteralPath (Join-Path $NativeDirectory 'tauri.conf.json') -Raw | ConvertFrom-Json
$version = $config.version
$bundle = Join-Path $NativeDirectory 'target/release/bundle'
foreach ($kind in @('msi', 'nsis', 'zip', 'cab')) {
    $null = New-Item -ItemType Directory -Path (Join-Path $Destination $kind)
}
function Extract([string]$archive, [string]$directory) {
    & $SevenZip x $archive "-o$directory" -y -bso0 -bsp0
    if ($LASTEXITCODE -ne 0) { throw "7-Zip extraction failed: $archive" }
}
Extract (Join-Path $bundle "msi/Orrery_$($version)_x64_en-US.msi") (Join-Path $Destination 'cab')
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.OpenDatabase((Join-Path $bundle "msi/Orrery_$($version)_x64_en-US.msi"), 0)
function Rows([string]$query, [string[]]$columns) {
    $view = $database.OpenView($query)
    $null = $view.Execute()
    try {
        while ($record = $view.Fetch()) {
            $row = @{}
            for ($i = 0; $i -lt $columns.Count; $i++) { $row[$columns[$i]] = $record.StringData($i + 1) }
            [pscustomobject]$row
        }
    } finally { $null = $view.Close() }
}
$directories = @{}
Rows 'SELECT Directory, Directory_Parent, DefaultDir FROM Directory' @('id','parent','name') | ForEach-Object { $directories[$_.id] = $_ }
$components = @{}
Rows 'SELECT Component, Directory_ FROM Component' @('id','directory') | ForEach-Object { $components[$_.id] = $_.directory }
Rows 'SELECT File, FileName, Component_ FROM File' @('id','name','component') | ForEach-Object {
    $entry = $_
    $parts = @((($entry.name -split '[|]')[-1]))
    $id = $components[$entry.component]
    $depth = 0
    while ($id -ne 'INSTALLDIR') {
        if (++$depth -gt 20 -or -not $directories.ContainsKey($id)) { throw "MSI component does not resolve to INSTALLDIR: $($entry.id)" }
        $dir = $directories[$id]
        $name = ($dir.name -split '[|]')[-1]
        if ($name -ne '.') { $parts = @($name) + $parts }
        $id = $dir.parent
    }
    $relative = $parts -join '\'
    $root = [IO.Path]::GetFullPath((Join-Path $Destination 'msi')) + '\'
    $target = [IO.Path]::GetFullPath((Join-Path $root $relative))
    if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe MSI target path' }
    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target)
    Copy-Item -LiteralPath (Join-Path (Join-Path $Destination 'cab') $entry.id) -Destination $target
}
Extract (Join-Path $bundle "nsis/Orrery_$($version)_x64-setup.exe") (Join-Path $Destination 'nsis')
Expand-Archive -LiteralPath (Join-Path $bundle "Orrery_$($version)_windows_x64_portable_no-webview2.zip") -DestinationPath (Join-Path $Destination 'zip')
Write-Output 'Extracted actual MSI, NSIS and ZIP payloads without modifying the installed application.'
