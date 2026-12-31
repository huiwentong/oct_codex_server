# No admin rights required. Use real permissions for fresh installs and inject
# owner SIDs only for read-only policy checks on disposable test data.
$ErrorActionPreference='Stop'
. "$PSScriptRoot\StateDirectory.ps1"
$dir=Join-Path ([IO.Path]::GetTempPath()) ('codex-owner-'+[guid]::NewGuid().ToString('N'))
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$file=Join-Path $dir 'sample.dat'

function Test-OwnerPolicy([string]$OwnerSid,[string]$Expected) {
    $simulated=[Security.AccessControl.DirectorySecurity]::new()
    $simulated.SetOwner([Security.Principal.SecurityIdentifier]::new($OwnerSid))
    function Get-StateDirectorySecurity($Path) {return $simulated}
    try {
        $result=Get-StateDirectoryAction $dir $sid
    } catch {
        if (!$_.Exception.Message.Contains($dir)) {throw}
        $result='Refuse'
    }
    if ($result -ne $Expected) {throw "Expected $Expected, got $result"}
}

try {
    if ((Get-StateDirectoryAction $dir $sid) -ne 'Create') {throw 'Expected new directory'}
    Initialize-StateDirectory $dir
    if ((Get-StateDirectoryAction $dir $sid) -ne 'Secure') {throw 'Expected current owner'}
    Test-OwnerPolicy 'S-1-5-32-544' 'RepairEmpty'
    Test-OwnerPolicy 'S-1-5-19' 'Refuse'
    [IO.File]::WriteAllText($file,'unchanged')
    [IO.File]::SetAttributes($file,[IO.FileAttributes]::Hidden)
    Test-OwnerPolicy 'S-1-5-32-544' 'Refuse'
    Test-OwnerPolicy 'S-1-5-19' 'Refuse'
    Initialize-StateDirectory $dir
    if ([IO.File]::ReadAllText($file) -ne 'unchanged') {throw 'Existing data changed'}
    Write-Output "PowerShell $($PSVersionTable.PSVersion) OK: private ACL, empty admin folder, foreign owner, hidden files and reuse"
} finally {
    if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
    if ([IO.Directory]::Exists($dir)) { [IO.Directory]::Delete($dir,$false) }
}
