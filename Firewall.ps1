# This is the only step that needs administrator rights. No account credentials
# or DPAPI operations are passed to the elevated process.
param([string]$Payload)
$ErrorActionPreference='Stop'

function Set-ServerFirewallRule($Plan) {
    $name='PersonalCodex-HTTPS-OwnerOnly'
    $rule=Get-NetFirewallRule -Name $name -PolicyStore PersistentStore -ErrorAction SilentlyContinue
    if (($Plan.remove -is [bool] -and $Plan.remove) -or !$Plan.remote.Count) {
        if ($rule) { Remove-NetFirewallRule -Name $name -PolicyStore PersistentStore -ErrorAction Stop }
        return
    }
    if (![IO.Path]::IsPathRooted($Plan.program) -or [IO.Path]::GetFileName($Plan.program) -ne 'node.exe' -or
        !(Test-Path -LiteralPath $Plan.program -PathType Leaf) -or $Plan.address -notmatch '^\d+(\.\d+){3}$' -or
        ![Net.IPAddress]::TryParse($Plan.address,[ref]$null) -or $Plan.port -lt 1024 -or $Plan.port -gt 65535) {
        throw 'Invalid server endpoint.'
    }
    foreach ($ip in $Plan.remote) {
        if ($ip -notmatch '^\d+(\.\d+){3}(/([1-9]|[12][0-9]|3[0-2]))?$' -or
            ![Net.IPAddress]::TryParse(($ip -split '/')[0],[ref]$null)) { throw 'Invalid remote address.' }
    }
    if (!$Plan.firewallProfiles.Count) { throw 'Missing firewall profile.' }
    foreach ($profileName in $Plan.firewallProfiles) {
        if ($profileName -notin @('Domain','Private','Public')) { throw 'Invalid firewall profile.' }
    }
    $parameters=@{
        Name=$name; PolicyStore='PersistentStore'; Enabled='True'; Direction='Inbound'; Action='Allow'
        Profile=([string[]]$Plan.firewallProfiles); Program=$Plan.program; Protocol='TCP'
        LocalAddress=$Plan.address; LocalPort=[int]$Plan.port; RemoteAddress=([string[]]$Plan.remote)
        EdgeTraversalPolicy='Block'; ErrorAction='Stop'
    }
    if ($rule) {
        Set-NetFirewallRule @parameters -NewDisplayName 'Personal Codex (HTTPS)' | Out-Null
    } else {
        New-NetFirewallRule @parameters -DisplayName 'Personal Codex (HTTPS)' | Out-Null
    }
}

if ($Payload) {
    $plan=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Payload)) | ConvertFrom-Json
    $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Set-ServerFirewallRule $plan
    } else {
        $exe="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        $arg='-NoProfile -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -Payload '+$Payload
        $p=Start-Process -FilePath $exe -Verb RunAs -ArgumentList $arg -WindowStyle Hidden -Wait -PassThru
        if ($p.ExitCode -ne 0) { throw 'Firewall update failed. Check administrator rights and local firewall policy.' }
    }
}
