# State files are encrypted for the Windows account that runs the server.
function Get-StateDirectorySecurity([string]$Path) {
    $item=Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "服务数据目录必须是本机普通目录，不能是文件或链接。路径 $Path"
    }
    if ($PSVersionTable.PSEdition -eq 'Desktop') { return [IO.Directory]::GetAccessControl($Path) }
    return [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]::new($Path))
}

function Get-StateDirectoryAction([string]$Path, [Security.Principal.SecurityIdentifier]$UserSid) {
    if (!(Test-Path -LiteralPath $Path)) { return 'Create' }
    $security=Get-StateDirectorySecurity $Path
    $owner=$security.GetOwner([Security.Principal.SecurityIdentifier])
    if ($owner.Value -eq $UserSid.Value) { return 'Secure' }
    # Some Windows tokens create objects owned by BUILTIN\Administrators.
    # Only repair an empty directory left by a failed first installation.
    if ($owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid) -and
        [IO.Directory]::GetFileSystemEntries($Path).Length -eq 0) {
        return 'RepairEmpty'
    }
    try { $name=$owner.Translate([Security.Principal.NTAccount]).Value } catch { $name=$owner.Value }
    $current=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    throw "服务数据目录属于 $name，当前账号是 $current。请用原安装账号启动。未更改目录，请勿删除密钥或证书。路径 $Path"
}

function Initialize-StateDirectory([string]$Path) {
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $action=Get-StateDirectoryAction $Path $sid
    $acl=[Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    if ($action -eq 'Create') {
        # Supply owner and DACL at creation, before writing any credential.
        $acl.SetOwner($sid)
        if ($PSVersionTable.PSEdition -eq 'Desktop') {
            [void][IO.Directory]::CreateDirectory($Path,$acl)
        } else {
            [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Path),$acl)
        }
    } else {
        if ($action -eq 'RepairEmpty') { $acl.SetOwner($sid) }
        try {
            if ($PSVersionTable.PSEdition -eq 'Desktop') {
                [IO.Directory]::SetAccessControl($Path,$acl)
            } else {
                [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($Path),$acl)
            }
        } catch {
            if ($action -eq 'RepairEmpty') {
                throw "Windows 未允许修复管理员组所有的空目录。请确认目录仍为空（含隐藏文件），将它改名保留后，使用日常登录账号重新双击 Install.cmd。路径 $Path"
            }
            throw
        }
    }
    $actual=Get-StateDirectorySecurity $Path
    $rules=@($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if ($actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or
        !$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne 'FullControl' -or
        $rules[0].InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' -or
        $rules[0].PropagationFlags -ne 'None') {
        throw "未能核实服务数据目录只允许当前账号访问。已停止生成凭据。路径 $Path"
    }
}
