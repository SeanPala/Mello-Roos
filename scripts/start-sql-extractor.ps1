#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Server,
    [string]$Database = 'California',
    [switch]$SqlAuthentication,
    [switch]$TrustServerCertificate,
    [switch]$CheckOnly,
    [ValidateRange(1024, 65535)][int]$Port = 5080,
    [string]$ProbePath = 'Riverside/Docs/Lake Elsinore Unified School District/CFD 2017-2/CFD 2017-2, RMA.pdf'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$variables = @(
    'MELLOROOS_DEBT_SQL_CONNECTION_STRING',
    'MELLOROOS_DEBT_LOOKUP',
    'MELLOROOS_WEB_REQUIRE_LOGIN',
    'MELLOROOS_WEB_BEHIND_LOCAL_PROXY'
)
$previous = @{}
foreach ($name in $variables) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

function Invoke-Dotnet {
    param([string[]]$Arguments, [string]$FailureMessage)
    & dotnet @Arguments
    if ($LASTEXITCODE -ne 0) { throw $FailureMessage }
}

Push-Location $repoRoot
try {
    $sdk = & dotnet --version
    if ($LASTEXITCODE -ne 0 -or $sdk -notmatch '^10\.') {
        throw 'Install the .NET 10 SDK and reopen PowerShell.'
    }

    if ($SqlAuthentication -and -not $Server) {
        $Server = Read-Host 'SQL Server or named instance from SSMS'
    }
    if (-not $Server -and -not $env:MELLOROOS_DEBT_SQL_CONNECTION_STRING) {
        $Server = Read-Host 'SQL Server or named instance from SSMS'
        if (-not $Server) { throw 'Enter the SQL Server name from SSMS.' }
    }

    if ($Server) {
        $builder = New-Object System.Data.Common.DbConnectionStringBuilder
        $builder['Server'] = $Server
        $builder['Database'] = $Database
        $builder['Encrypt'] = 'Mandatory'
        $builder['TrustServerCertificate'] = $TrustServerCertificate.IsPresent
        $builder['ApplicationIntent'] = 'ReadWrite'
        $builder['Connect Timeout'] = 10
        if ($SqlAuthentication) {
            $credential = Get-Credential -Message 'Enter the SQL Server login'
            if (-not $credential) { throw 'No SQL Server credential was provided.' }
            $builder['User ID'] = $credential.UserName
            $builder['Password'] = $credential.GetNetworkCredential().Password
        } else {
            $builder['Integrated Security'] = $true
        }
        $env:MELLOROOS_DEBT_SQL_CONNECTION_STRING = $builder.ConnectionString
        $builder.Clear()
    }
    if (-not $env:MELLOROOS_DEBT_SQL_CONNECTION_STRING) { throw 'A SQL Server connection string is required.' }

    $env:MELLOROOS_DEBT_LOOKUP = 'sql'
    $env:MELLOROOS_WEB_REQUIRE_LOGIN = 'false'
    $env:MELLOROOS_WEB_BEHIND_LOCAL_PROXY = 'false'

    Invoke-Dotnet -Arguments @('build', 'web/MelloRoos.Web.csproj', '-c', 'Release') -FailureMessage 'The web build failed.'
    Invoke-Dotnet -Arguments @('web/bin/Release/net10.0/MelloRoos.Web.dll', 'check-debt-documents', $ProbePath) -FailureMessage 'The database check failed.'
    if ($CheckOnly) { return }

    Invoke-Dotnet -Arguments @('src/bin/Release/net10.0/MelloRoos.dll', 'check-deps') -FailureMessage 'PDF dependencies are missing.'
    $url = "http://127.0.0.1:$Port"
    Write-Host "Open $url on this Windows machine. Press Ctrl+C here to stop the app."
    Push-Location (Join-Path $repoRoot 'web')
    try {
        Invoke-Dotnet -Arguments @('bin/Release/net10.0/MelloRoos.Web.dll', '--urls', $url) -FailureMessage 'The local web app stopped with an error.'
    } finally {
        Pop-Location
    }
} finally {
    Pop-Location
    foreach ($name in $variables) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
