# Offline contract checks. Local function stubs intercept every NetSecurity call.
$ErrorActionPreference='Stop'
. "$PSScriptRoot\Firewall.ps1"
$script:exists=$false
$script:events=@()
function Get-NetFirewallRule([string]$Name,[string]$PolicyStore,[string]$ErrorAction) {
    if ($Name -ne 'PersonalCodex-HTTPS-OwnerOnly' -or $PolicyStore -ne 'PersistentStore') {throw 'Unknown rule'}
    if ($script:exists) {return @{Name=$Name}}
}
function New-NetFirewallRule { $script:events+=@('new'); $script:lastArgs=$args; $script:exists=$true }
function Set-NetFirewallRule { $script:events+=@('set'); $script:lastArgs=$args }
function Remove-NetFirewallRule { $script:events+=@('remove'); $script:exists=$false }
function Assert-Field([string]$Name,[string]$Value) {
    $i=[Array]::IndexOf($script:lastArgs,'-'+$Name+':')
    if ($i -lt 0 -or ($script:lastArgs[$i+1] -join ',') -ne $Value) {throw "Incorrect field $Name"}
}
$plan=@{program=(Get-Command node.exe -CommandType Application|Select-Object -First 1).Source
        address='10.88.2.10';port=9988;remote=@('10.88.2.0/23','172.20.0.10');firewallProfiles=@('Private','Domain')}
Set-ServerFirewallRule $plan
Assert-Field Name 'PersonalCodex-HTTPS-OwnerOnly'
Assert-Field LocalAddress '10.88.2.10'
Assert-Field RemoteAddress '10.88.2.0/23,172.20.0.10'
Assert-Field Profile 'Private,Domain'
Assert-Field LocalPort '9988'
Assert-Field Program $plan.program
Assert-Field Action 'Allow'
Assert-Field Direction 'Inbound'
Assert-Field Protocol 'TCP'
$plan.address='172.18.1.5'
$plan.port=8844
$plan.remote=@('172.18.1.2')
$plan.firewallProfiles=@('Domain')
Set-ServerFirewallRule $plan
Assert-Field LocalAddress '172.18.1.5'
Assert-Field LocalPort '8844'
Assert-Field RemoteAddress '172.18.1.2'
Assert-Field Profile 'Domain'
$plan.remote=@()
Set-ServerFirewallRule $plan
$plan.remote=@('Any')
$rejected=$false
try { Set-ServerFirewallRule $plan } catch { $rejected=$true }
if (!$rejected -or ($script:events -join ',') -ne 'new,set,remove') {throw 'Unexpected firewall operations'}
Write-Output 'OK: simulated firewall create, update, close, wildcard rejection'
