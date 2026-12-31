param([ValidateSet('Start','Serve','Stop','Status','Renew','AllowFirewall','RemoveFirewall')]
      [string]$Action='Start')
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
. "$PSScriptRoot\HostTools.ps1"
$state = Join-Path $env:LOCALAPPDATA 'PersonalCodexServer'
$ready = Join-Path $state 'listening.json'
$stopFile = Join-Path $state 'stop'
$issuerFile = Join-Path $state 'issuer.dpapi'
$profileFile = Join-Path $PSScriptRoot 'client\endpoint.json'
$pemFile = Join-Path $PSScriptRoot 'client\server.pem'
$identityFile = Join-Path $state 'server.json'
$logFile = Join-Path $state 'startup.log'
$winps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"

function New-ServerIdentity {
    $key = [System.Security.Cryptography.RSACng]::new(3072)
    try {
        $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
            "CN=$address", $key, [Security.Cryptography.HashAlgorithmName]::SHA256,
            [Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $oids = [Security.Cryptography.OidCollection]::new()
        [void]$oids.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
        $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($oids,$true))
        $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
        $alt = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
        $alt.AddIpAddress([Net.IPAddress]::Parse($address))
        $req.CertificateExtensions.Add($alt.Build())
        $server = $req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddDays(365))
        $private = $server.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'')
        $protected = [Security.Cryptography.ProtectedData]::Protect($private,$null,'CurrentUser')
        [ordered]@{
            url=$url
            pfx=[Convert]::ToBase64String($protected)
            expires=$server.NotAfter.ToUniversalTime().ToString('o')
        } | ConvertTo-Json | Set-Content -Encoding ASCII -LiteralPath $identityFile
    } finally {
        if ($server) { $server.Dispose() }
        $key.Dispose()
    }
}

function New-IssuerCredential {
    $entropy = [byte[]]::new(32)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($entropy) } finally { $rng.Dispose() }
    $value = 'issuer-' + [BitConverter]::ToString($entropy).Replace('-','').ToLowerInvariant()
    $cipher = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::ASCII.GetBytes($value),$null,'CurrentUser')
    [IO.File]::WriteAllBytes($issuerFile,$cipher)
}

function Get-KeyMigration {
    $source = Join-Path $state 'access.dpapi'
    if (!(Test-Path -LiteralPath $source) -or (Test-Path -LiteralPath "$source.retired")) { return }
    $item = Get-Item -LiteralPath $source
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe credential path.' }
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($source),$null,'CurrentUser')
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        if ($bytes.Length -ne 73 -or [Text.Encoding]::ASCII.GetString($bytes,0,9) -cne 'sk-local-') {
            throw 'Unexpected previous credential format.'
        }
        return @{
            hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()
            preview = [Text.Encoding]::ASCII.GetString($bytes,0,13) + '****' + [Text.Encoding]::ASCII.GetString($bytes,($bytes.Length-4),4)
            created = ([DateTimeOffset]$item.LastWriteTimeUtc).ToUnixTimeSeconds()
        }
    } finally { [Array]::Clear($bytes,0,$bytes.Length); $sha.Dispose() }
}

function Get-HostServiceStatus {
    . "$PSScriptRoot\client\Connection.ps1"
    $admin = [PersonalCodex.Connection]::new($url,$endpoint.pin,(Read-ProtectedToken $issuerFile))
    $status = $admin.Request('/admin/health',$null) | ConvertFrom-Json
    if ($status.status -ne 'ok') { throw 'Service health check failed.' }
    $status | ConvertTo-Json -Compress
}

function Get-ProtectedKeyHash([string]$path) {
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path),$null,'CurrentUser')
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [Convert]::ToBase64String($sha.ComputeHash($bytes)) }
    finally { [Array]::Clear($bytes,0,$bytes.Length); $sha.Dispose() }
}

function Export-PublicEndpoint([byte[]]$pfx) {
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($pfx,'',[Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
    try {
        $pin = [Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($cert.RawData))
        @{url=$url;pin=$pin} | ConvertTo-Json | Set-Content -Encoding ASCII -LiteralPath $profileFile
        @('-----BEGIN CERTIFICATE-----',[Convert]::ToBase64String($cert.RawData,'InsertLineBreaks'),'-----END CERTIFICATE-----') |
            Set-Content -Encoding ASCII -LiteralPath $pemFile
    } finally { $cert.Dispose() }
}

if ($Action -eq 'RemoveFirewall') {
    Invoke-ServerFirewall @{remove=$true}
    return
}
$running = Get-ServerProcess $ready
if ($Action -eq 'Stop') {
    if (!$running) { Write-Host 'Already stopped.'; return }
    Set-Content -LiteralPath $stopFile -Value 'stop' -Encoding ASCII
    for ($i=0; $i -lt 40 -and (Get-ServerProcess $ready); $i++) { Start-Sleep -Milliseconds 250 }
    if (Get-ServerProcess $ready) { throw 'Stop timed out.' }
    Write-Host 'Stopped.'
    return
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if (!(Test-Path -LiteralPath '.\settings.json')) { throw 'Missing settings.json. Run Install.cmd first.' }
$policyJson = & $node "$PSScriptRoot\network.mjs"
if ($LASTEXITCODE -ne 0) { throw 'Invalid network settings. Check settings.json.' }
$settings = $policyJson | ConvertFrom-Json
$address=$settings.address
$port=$settings.port
$url="https://$address"+":$port"
if ($Action -eq 'AllowFirewall') {
    Invoke-ServerFirewall @{program=$node; address=$address; port=$port; remote=$settings.remote; firewallProfiles=$settings.firewallProfiles}
    return
}
if ($Action -eq 'Status') {
    if ($running) { Get-HostServiceStatus } else { Write-Host 'Stopped.' }
    return
}
if ($running) {
    if ($Action -eq 'Renew') { throw 'Stop the server before rotating credentials.' }
    Write-Host "Already running on https://$($running.address):$($running.port)."
    return
}

Add-Type -AssemblyName System.Security
[void][IO.Directory]::CreateDirectory($state)
if ((Get-Item -LiteralPath $state).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe state directory.' }
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$existing = if ($PSVersionTable.PSEdition -eq 'Desktop') {
    [IO.Directory]::GetAccessControl($state)
} else {
    [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]::new($state))
}
if ($existing.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) {
    throw 'The service state directory must belong to the current Windows account.'
}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
if ($PSVersionTable.PSEdition -eq 'Desktop') {
    [IO.Directory]::SetAccessControl($state, $acl)
} else {
    [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($state), $acl)
}
if (!(Test-Path -LiteralPath $issuerFile)) { New-IssuerCredential }
if ($Action -eq 'Renew' -or !(Test-Path -LiteralPath $identityFile)) { New-ServerIdentity }
$identity = Get-Content -LiteralPath $identityFile -Raw | ConvertFrom-Json
if ($identity.url -ne $url -or [DateTimeOffset]::Parse($identity.expires) -le [DateTimeOffset]::UtcNow) {
    throw 'Endpoint changed or certificate expired. Run Renew first.'
}
$pfx = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($identity.pfx),$null,'CurrentUser')
if ($Action -eq 'Serve') {
    $record = @{ executable=Find-CodexExecutable; runtime=$state; pfx=[Convert]::ToBase64String($pfx)
                 migration=Get-KeyMigration; issuerHash=Get-ProtectedKeyHash $issuerFile }
    Remove-Item Env:CODEX_LAN_API_KEY -ErrorAction SilentlyContinue
    Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    ($record | ConvertTo-Json -Compress) | & $node "$PSScriptRoot\server.mjs"
    exit $LASTEXITCODE
}
Export-PublicEndpoint $pfx
if ($Action -eq 'Renew') { Write-Host 'Server certificate replaced. Update your client trust file.'; return }
if (!(Get-NetIPAddress -AddressFamily IPv4 -IPAddress $address -ErrorAction SilentlyContinue)) {
    throw "This machine does not have $address. Check settings.json."
}
if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile }
$arg = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Action Serve'
$child = Start-Process -FilePath $winps -ArgumentList $arg -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardError $logFile
for ($i=0; $i -lt 100; $i++) {
    Start-Sleep -Milliseconds 500
    if (Get-ServerProcess $ready) {
        Write-Host "Started $url"
        Get-HostServiceStatus
        return
    }
    if ($child.HasExited) { break }
}
throw "Failed to start. See $logFile"
