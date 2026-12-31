#Requires -Version 5.1
param([switch]$CheckOnly, [string]$Address, [ValidateRange(1024,65535)][int]$Port,
      [switch]$SkipFirewall)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Set-Location -LiteralPath $PSScriptRoot
. "$PSScriptRoot\HostTools.ps1"
. "$PSScriptRoot\StateDirectory.ps1"

function Get-LanAdapters {
    $adapters=@(Get-NetAdapter -IncludeHidden | Where-Object { $_.Status -eq 'Up' })
    $profiles=@(Get-NetConnectionProfile -ErrorAction SilentlyContinue)
    $interfaces=@(Get-NetIPInterface -AddressFamily IPv4 -ConnectionState Connected)
    $routes=@(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue)
    foreach ($ip in Get-NetIPAddress -AddressFamily IPv4 -AddressState Preferred) {
        $index=$ip.InterfaceIndex
        $nic=$adapters | Where-Object { $_.ifIndex -eq $index } | Select-Object -First 1
        $iface=$interfaces | Where-Object { $_.InterfaceIndex -eq $index } | Select-Object -First 1
        if (!$nic -or !$iface -or $ip.SkipAsSource) { continue }
        $profile=$profiles | Where-Object { $_.InterfaceIndex -eq $index } | Select-Object -First 1
        $route=$routes | Where-Object { $_.InterfaceIndex -eq $index } | Sort-Object RouteMetric | Select-Object -First 1
        [ordered]@{ ip=$ip.IPAddress; prefix=[int]$ip.PrefixLength; index=[int]$index
            physical=[bool]$nic.HardwareInterface; gateway=[bool]$route
            metric=([int]$route.RouteMetric+[int]$iface.InterfaceMetric); profile=[string]$profile.NetworkCategory }
    }
}

function Get-SetupPlan([string]$Mode) {
    $json = $options | ConvertTo-Json -Depth 6 -Compress
    $out = $json | & $node "$PSScriptRoot\setup.mjs" $Mode
    if ($LASTEXITCODE -ne 0 -or !$out) { throw '无法生成配置，请检查上面的提示。' }
    return $out | ConvertFrom-Json
}

function Test-CodexLogin([string]$Exe) {
    # Windows PowerShell wraps CLI stderr as ErrorRecords, including a successful login message.
    $ErrorActionPreference='Continue'
    $status=(& $Exe login status 2>&1 | Out-String)
    return ($LASTEXITCODE -eq 0 -and $status -match 'ChatGPT')
}

function Install-Server {
    Write-Host '个人 Codex 服务  /  环境检查' -ForegroundColor Cyan
    $nodeCmd=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$nodeCmd) { throw '缺少 Node.js。请安装 Node.js 24 或更高版本后重试。' }
    $node=$nodeCmd.Source
    $version=& $node -p 'process.versions.node'
    if ($LASTEXITCODE -ne 0 -or [version]$version -lt [version]'24.0.0') { throw '请安装 Node.js 24 或更高版本。' }
    $codex=Find-CodexExecutable
    if (!(Test-CodexLogin $codex)) { throw '请先打开 Codex 使用 ChatGPT 登录，或执行 codex login，再运行 Install.cmd。' }
    Write-Host "Windows PowerShell $($PSVersionTable.PSVersion)    Node.js $version    Codex 已登录 ChatGPT"
    $commands=@('Get-NetIPAddress','Get-NetIPInterface','Get-NetRoute','Get-NetAdapter','Get-NetConnectionProfile','Compress-Archive')
    if (!$SkipFirewall) { $commands+=@('Get-NetFirewallRule','New-NetFirewallRule','Set-NetFirewallRule','Remove-NetFirewallRule') }
    foreach ($name in $commands) { if (!(Get-Command $name -ErrorAction SilentlyContinue)) { throw "缺少 Windows 命令 $name" } }
    $options=@{adapters=@(Get-LanAdapters);address=$Address;port=$Port;publicConfirmed=$false}
    $preview=Get-SetupPlan '--check'
    $plan=$preview.plan
    $url="https://$($plan.address):$($plan.port)"
    Write-Host "网卡 $($preview.index)    地址 $($plan.address)/$($preview.prefix)    网络类型 $($preview.profile)"
    Write-Host "API 地址  $url/v1" -ForegroundColor Cyan
    if ($plan.remote.Count) {
        Write-Host "允许来源  $($plan.remote -join ', ')"
        Write-Host "防火墙配置文件  $($plan.firewallProfiles -join ', ')"
        if (!$preview.profile -or $preview.profile -notin $plan.firewallProfiles) {
            Write-Warning '当前网络类型未匹配防火墙配置，其他电脑可能无法连接。请检查 firewallProfiles。'
        }
    } else { Write-Host '仅允许本机访问，不开放外部入站规则。' }
    if (!$preview.physical) { Write-Warning '当前是虚拟网卡。请确认地址适合局域网客户端。' }
    if ($preview.fresh) { Write-Host '将新建 settings.json。' }
    elseif ($preview.changed) { Write-Host '将保留旧配置并补齐网段和防火墙字段。' }
    else { Write-Host '沿用现有 settings.json。' }

    $runtime=Join-Path $env:LOCALAPPDATA 'PersonalCodexServer'
    $stateAction=Get-StateDirectoryAction $runtime ([Security.Principal.WindowsIdentity]::GetCurrent().User)
    if ($stateAction -eq 'RepairEmpty') { Write-Host '发现管理员组所有的空数据目录，安装时会尝试设置为当前账号专用。' }
    $ready=Join-Path $runtime 'listening.json'
    $running=Get-ServerProcess $ready
    $listeners=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    foreach ($ep in $listeners) {
        if ($ep.Port -ne $plan.port -or $ep.Address.ToString() -notin @('0.0.0.0','::',$plan.address)) { continue }
        if (!$running -or $running.address -ne $plan.address -or $running.port -ne $plan.port) {
            throw "端口 $($plan.port) 已被占用。首次部署请用 Install.cmd -Port 其他端口，已有配置请修改 settings.json。"
        }
    }
    $identityPath=Join-Path $runtime 'server.json'
    $renew=$false
    if (Test-Path -LiteralPath $identityPath) {
        $identity=Get-Content -Raw -LiteralPath $identityPath | ConvertFrom-Json
        $renew=($identity.url -ne $url -or [DateTimeOffset]::Parse($identity.expires) -le [DateTimeOffset]::UtcNow)
        if ($renew) { Write-Host '地址、端口变化或证书已过期，将重新签发证书。' }
        else { Write-Host '沿用现有 HTTPS 证书。' }
    } else { Write-Host '将为本机地址生成 HTTPS 证书。' }
    if ($CheckOnly) { Write-Host '检查完成，未写入配置或更改服务。' -ForegroundColor Green; return }
    if ($preview.confirmPublic -and !$SkipFirewall) {
        if ((Read-Host '当前网络为公用网络。确认信任上方来源后输入 YES，其他输入退出') -cne 'YES') { throw '已取消。' }
        $options.publicConfirmed=$true
    }
    if ($SkipFirewall) { $options.publicConfirmed=$true }
    $manage=Join-Path $PSScriptRoot 'Manage.ps1'
    if ($running) {
        $newer=$preview.changed -or $renew -or $running.address -ne $plan.address -or $running.port -ne $plan.port
        $lastStart=(Get-Item -LiteralPath $ready).LastWriteTimeUtc
        $changed=Get-ChildItem -LiteralPath $PSScriptRoot -File | Where-Object {
            ($_.Extension -eq '.mjs' -or $_.Name -eq 'settings.json') -and $_.LastWriteTimeUtc -gt $lastStart }
        if ($newer -or $changed) {
            if ($running.address -ne $plan.address -or $running.port -ne $plan.port -or $renew -or $preview.fresh) {
                throw '旧地址的服务仍在运行。请先用 Stop.cmd 停服，再运行 Install.cmd。'
            }
            $status=& $manage -Action Status | ConvertFrom-Json
            if ($status.status -ne 'ok' -or $status.busy -ne $false) { throw '服务正在处理请求，未中断任务。请空闲后重试。' }
            & $manage -Action Stop
        }
    }
    if ($preview.changed) { $null=Get-SetupPlan '--write' }
    if ($renew) { & $manage -Action Renew }
    & $manage -Action Start
    $health=& $manage -Action Status | ConvertFrom-Json
    if ($health.status -ne 'ok') { throw 'HTTPS 服务检查失败。' }
    if ($SkipFirewall) { Write-Warning '已按参数跳过防火墙配置。' }
    else {
        Write-Host '正在同步入站规则。请在 Windows 权限提示中确认。'
        & $manage -Action AllowFirewall
    }
    & "$PSScriptRoot\Package.ps1"
    Write-Host "部署完成    $url/v1" -ForegroundColor Green
    Write-Host "现有密钥 $($health.keyCount) 把。打开 ApplyKey.cmd 申请或管理密钥。"
    Write-Host '其他设备请使用本目录中最新的 Personal-Codex-Client.zip。'
}

try { Install-Server }
catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }
