param([string]$Prompt,[switch]$Health,[switch]$Models,[switch]$Interactive,[switch]$Responses)
$ErrorActionPreference = 'Stop'

. "$PSScriptRoot\Connection.ps1"
$key = $env:CODEX_LAN_API_KEY
if (!$key -and $Interactive) {
    $secure = Read-Host 'Local API key' -AsSecureString
    try { $key = [Net.NetworkCredential]::new('',$secure).Password.Trim() }
    finally { if ($secure) { $secure.Dispose() } }
}
if (!$key) { throw 'Set CODEX_LAN_API_KEY to your personal local API key.' }
$api = [PersonalCodex.Connection]::new($endpoint.url,$endpoint.pin,$key)
$key = $null
try {
    if ($Health) { $api.Request('/healthz',$null); return }
    if ($Models) { $api.Request('/v1/models',$null); return }
    $catalog = $api.Request('/v1/models',$null) | ConvertFrom-Json
    if ($catalog.error) { throw $catalog.error.message }
    $model = $catalog.data[0].id
    if (!$model) { throw 'No model available for this API key.' }
    $history = @()
    if ($Interactive) {
        Write-Host "Personal Codex    $($endpoint.url)" -ForegroundColor Cyan
        Write-Host "$model  |  /new = clear context    /exit = quit"
    }
    do {
        if ($Interactive) {
            $Prompt = Read-Host 'You'
            if ($Prompt -eq '/exit') { break }
            if ($Prompt -eq '/new') { $history = @(); continue }
        }
        if ([string]::IsNullOrWhiteSpace($Prompt)) {
            if ($Interactive) { continue }
            throw 'Use -Prompt "..." or -Interactive.'
        }
        $message = @{role='user';content=$Prompt}
        $body = @{model=$model; stream=$false; store=$false}
        if ($Responses) {
            $body.input = $history + @($message)
            $path = '/v1/responses'
        } else {
            $body.messages = $history + @($message)
            $path = '/v1/chat/completions'
        }
        $json = $body | ConvertTo-Json -Compress -Depth 5
        $response = $api.Request($path, $json) | ConvertFrom-Json
        if ($response.error) {
            if (!$Interactive) { throw $response.error.message }
            Write-Warning $response.error.message
            continue
        }
        $reply = if ($Responses) { $response.output[0].content[0].text } else { $response.choices[0].message.content }
        $reply
        $history += @($message, @{role='assistant';content=$reply})
        while ($history.Count -gt 20 -or ($history.Count -gt 0 -and ($history | ConvertTo-Json -Compress).Length -gt 22000)) {
            if ($history.Count -le 2) { $history=@(); break }
            $history = @($history[2..($history.Count-1)])
        }
    } while ($Interactive)
} finally { $api = $null }
