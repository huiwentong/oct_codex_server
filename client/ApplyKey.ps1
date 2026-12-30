$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\Connection.ps1"
$issuerFile = Join-Path $env:LOCALAPPDATA 'PersonalCodexServer\issuer.dpapi'
$localOwner = Test-Path -LiteralPath $issuerFile
if ($localOwner) {
    $token = Read-ProtectedToken $issuerFile
} else {
    Write-Host '请在服务主机打开 ApplyKey.cmd，输入 C 获取一次性申请码。' -ForegroundColor Cyan
    $secret = Read-Host '输入申请码（不回显）' -AsSecureString
    $token = [Net.NetworkCredential]::new('', $secret).Password.Trim()
    if (!$token) { return }
}
$api = [PersonalCodex.Connection]::new($endpoint.url,$endpoint.pin,$token)
$token = $null

function Invoke-KeyService([string]$Method, [string]$Path, [string]$Json='') {
    $result = $api.Send($Path,$Method,$Json) | ConvertFrom-Json
    if ($result.error) {
        if ($result.error.code -eq 'invalid_api_key') { throw '凭据无效、申请码已被使用或已过期。请重新获取申请码。' }
        throw $result.error.message
    }
    return $result
}

function Get-KeyPreview($Item) {
    if ($Item.preview -cmatch '^sk-local-[A-Za-z0-9_-]{4}\*{4}[A-Za-z0-9_-]{4}$') {
        return $Item.preview
    }
    return 'sk-local-**** (待识别)'
}

function Update-KeyPreview {
    $secure = Read-Host '输入本服务签发的旧密钥进行验证（不回显，回车取消）' -AsSecureString
    try {
        if (!$secure.Length) { return }
        $key = [Net.NetworkCredential]::new('', $secure).Password.Trim()
        if ($key -cnotmatch '^sk-local-(?:[A-Za-z0-9_-]{43}|[0-9a-f]{64})$') {
            Write-Warning '请输入本服务签发的模型密钥。'
            return
        }
        $client = [PersonalCodex.Connection]::new($endpoint.url,$endpoint.pin,$key)
        $result = $client.Request('/v1/models',$null) | ConvertFrom-Json
        if ($result.error) { Write-Warning '密钥无效或已删除。'; return }
        Write-Host "已识别，关联模型为 $($result.data[0].id)。" -ForegroundColor Green
    } finally {
        $client = $null
        $key = $null
        if ($secure) { $secure.Dispose() }
    }
}

function Show-ActiveKeys {
    while ($true) {
        $registry = Invoke-KeyService GET '/admin/keys'
        $items = @($registry.data)
        Write-Host ''
        Write-Host "管理现有密钥    已签发 $($items.Count) 把有效密钥" -ForegroundColor Cyan
        $hasLegacy = $false
        for ($i=0; $i -lt $items.Count; $i++) {
            $item = $items[$i]
            $when = [DateTimeOffset]::FromUnixTimeSeconds($item.created).LocalDateTime.ToString('yyyy-MM-dd HH:mm:ss')
            if (!$item.preview) { $hasLegacy = $true }
            Write-Host ''
            Write-Host ('  [{0}]  {1}    模型  {2}' -f ($i+1),(Get-KeyPreview $item),$item.model) -ForegroundColor White
            Write-Host ('       ID  {0}    签发于  {1}' -f $item.id,$when)
        }
        Write-Host ''
        if (!$items.Count) { Write-Host '暂无可删除的密钥。'; return }
        if ($hasLegacy) {
            Write-Host '旧密钥下次使用后自动补全首尾字符。输入 V 可立即验证旧密钥。' -ForegroundColor Yellow
        }
        $choice = Read-Host '输入序号选择删除，R 刷新，回车返回'
        if (!$choice -or $choice -eq 'Q') { return }
        if ($choice -eq 'R') { continue }
        if ($hasLegacy -and $choice -eq 'V') { Update-KeyPreview; continue }
        $n = 0
        if (![int]::TryParse($choice,[ref]$n) -or $n -lt 1 -or $n -gt $items.Count) {
            Write-Warning '无效序号，请重新选择。'
            continue
        }
        $entry = $items[$n-1]
        Write-Host "即将删除  $(Get-KeyPreview $entry)    $($entry.model)    $($entry.id)" -ForegroundColor Yellow
        Write-Host '删除后该密钥立即失效，正在执行的推理将终止，相关缓存也会清除。' -ForegroundColor Yellow
        if ((Read-Host '输入 REVOKE 确认删除，其他输入取消') -cne 'REVOKE') {
            Write-Host '已取消删除。'
            continue
        }
        # Always delete by the immutable ID from the displayed snapshot.
        if ($entry.id -cnotmatch '^key_[A-Za-z0-9_-]{16}$') { throw '密钥编号无效，已停止删除。' }
        $removed = Invoke-KeyService DELETE ("/admin/keys/" + $entry.id)
        if (!$removed.deleted -or $removed.id -cne $entry.id) { throw '未确认删除结果，请刷新密钥列表。' }
        Write-Host "已删除 $($entry.id)，其他密钥不受影响。" -ForegroundColor Green
    }
}

function Show-NewKey($Item) {
    Write-Host ''
    Write-Host '申请成功，密钥已生效' -ForegroundColor Green
    Write-Host "Base URL  $($endpoint.url)/v1"
    Write-Host "Model     $($Item.model)"
    Write-Host "Key ID    $($Item.id)"
    Write-Host '请立即复制保存下方 API Key，仅显示本次。' -ForegroundColor Yellow
    Write-Host $Item.api_key -ForegroundColor Cyan
    Write-Host '密钥仅供本人使用，调用消耗服务主机的 ChatGPT 额度。'
    $action = Read-Host '输入 T 使用新密钥聊天，或按回车继续'
    if ($action -eq 'T') {
        $old = $env:CODEX_LAN_API_KEY
        try {
            $env:CODEX_LAN_API_KEY = $Item.api_key
            & "$PSScriptRoot\Ask.ps1" -Interactive
        } finally { $env:CODEX_LAN_API_KEY = $old }
    }
}

try {
    $catalog = $null
    while ($true) {
        if (!$catalog) {
            Write-Host '正在读取 Codex 模型列表…' -ForegroundColor DarkCyan
            try { $catalog = Invoke-KeyService GET '/admin/models' }
            catch {
                if (!$localOwner) { throw }
                Write-Warning '暂时无法读取模型列表，仍可尝试管理现有密钥。输入 R 重试。'
                $catalog = [pscustomobject]@{owner=$true;data=@()}
            }
        }
        $models = @($catalog.data)
        Write-Host ''
        Write-Host 'Codex  /  申请与管理 API Key' -ForegroundColor Cyan
        Write-Host $endpoint.url
        if ($catalog.owner) { Write-Host '  K   管理现有密钥（查看首尾、关联模型、选择删除）' -ForegroundColor Yellow }
        Write-Host '每次申请生成独立密钥，已有密钥继续有效。'
        for ($i=0; $i -lt $models.Count; $i++) {
            Write-Host ('  {0,2}    {1,-22} 默认推理  {2}' -f ($i+1),$models[$i].model,$models[$i].effort)
        }
        if ($catalog.owner) { Write-Host '  C   生成其他设备的一次性申请码' -ForegroundColor Yellow }
        Write-Host '  R   刷新模型列表                  Q   退出'
        $choice = Read-Host '输入模型序号申请，或输入菜单字母'
        if ($null -eq $choice -or $choice -eq 'Q') { break }
        if ($choice -eq 'R') { $catalog=$null; continue }
        if ($catalog.owner -and $choice -eq 'K') { Show-ActiveKeys; continue }
        if ($catalog.owner -and $choice -eq 'C') {
            $ticket = Invoke-KeyService POST '/admin/invitations' '{}'
            Write-Host '在本人另一台设备打开 ApplyKey.cmd，使用以下申请码。十分钟内有效，只能申请一把密钥。' -ForegroundColor Yellow
            Write-Host $ticket.code -ForegroundColor Cyan
            $ticket=$null
            continue
        }
        $n=0
        if (![int]::TryParse($choice,[ref]$n) -or $n -lt 1 -or $n -gt $models.Count) { Write-Warning '无效序号'; continue }
        $selected = $models[$n-1].model
        $body = @{model=$selected} | ConvertTo-Json -Compress
        $issued = Invoke-KeyService POST '/admin/keys' $body
        Show-NewKey $issued
        $issued = $null
        if (!$catalog.owner) { break }
    }
} finally { $api = $null }
