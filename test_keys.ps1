# Temporary grants are revoked in finally. -Live sends one short model request.
# -Cache sends two synthetic low-effort requests and verifies the host counters.
param([switch]$Live,[switch]$Cache)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\client\Connection.ps1"
$issuer = Read-ProtectedToken (Join-Path $env:LOCALAPPDATA 'PersonalCodexServer\issuer.dpapi')
$admin = [PersonalCodex.Connection]::new($endpoint.url,$endpoint.pin,$issuer)
$grants = @()
try {
    $models = ($admin.Request('/admin/models',$null) | ConvertFrom-Json).data
    $spec = $models | Where-Object { $_.model -ne 'gpt-6.3-astra' } | Select-Object -First 1
    if ($Cache) { $spec = $models | Where-Object { $_.model -eq 'gpt-5.6-luna' } | Select-Object -First 1 }
    if (!$spec) { throw 'No alternate model available.' }
    $model = $spec.model
    $issue = @{model=$model} | ConvertTo-Json -Compress
    $invitation = ($admin.Request('/admin/invitations','{}') | ConvertFrom-Json).code
    if (!$invitation) { throw 'Invitation creation failed.' }
    $remote = [PersonalCodex.Connection]::new($endpoint.url,$endpoint.pin,$invitation)
    $a = $remote.Request('/admin/keys',$issue) | ConvertFrom-Json
    if (!$a.api_key) { throw 'Issuance failed.' }
    $grants += $a.id
    $secondTry = $remote.Request('/admin/models',$null) | ConvertFrom-Json
    if ($secondTry.error.code -ne 'invalid_api_key') { throw 'Invitation was not consumed.' }
    $b = $admin.Request('/admin/keys',$issue) | ConvertFrom-Json
    if (!$b.api_key) { throw 'Host issuance failed.' }
    $grants += $b.id
    if ($a.api_key -ceq $b.api_key) { throw 'Duplicate keys.' }
    $registry = $admin.Request('/admin/keys',$null) | ConvertFrom-Json
    if ($registry.PSObject.Properties['primary']) { throw 'Unexpected privileged inference key.' }
    $summary = $admin.Request('/admin/health',$null) | ConvertFrom-Json
    if ($summary.status -ne 'ok' -or $summary.keyCount -ne $registry.data.Count) { throw 'Admin status mismatch.' }
    foreach ($issued in @($a,$b)) {
        $row = $registry.data | Where-Object { $_.id -ceq $issued.id }
        $want = $issued.api_key.Substring(0,13) + '****' + $issued.api_key.Substring($issued.api_key.Length - 4)
        if ($row.preview -cne $want -or $row.model -ne $model -or $row.api_key -or $row.hash) {
            throw 'Unexpected key metadata.'
        }
    }
    Write-Host 'OK: masked previews and model assignments'
    $client = [PersonalCodex.Connection]::new($endpoint.url,$endpoint.pin,$a.api_key)
    $list = $client.Request('/v1/models',$null) | ConvertFrom-Json
    if ($list.data.Count -ne 1 -or $list.data[0].id -ne $model) { throw 'Model binding failed.' }
    $invalid = $client.Request('/v1/responses','{"model":"gpt-6.3-astra","input":"test"}') | ConvertFrom-Json
    if ($invalid.error.code -ne 'model_not_found') { throw 'Unexpected response for a mismatched model.' }
    Write-Host "OK: $model keys, one-use invitation, model list and mismatch rejection"
    if ($Cache) {
        $changed=$admin.Request('/admin/keys/'+$a.id,'{"effort":"low"}') | ConvertFrom-Json
        if ($changed.effort -ne 'low') { throw 'Temporary key effort did not change.' }
        $prefix = ('Fixed sample for the local cache test. No action needed. ' * 160)
        $data = @{input=($prefix+'Reply with only TURTLE55.');store=$true;prompt_cache_key='synthetic-session'}
        $one = $client.Request('/v1/responses',($data | ConvertTo-Json -Compress)) | ConvertFrom-Json
        if (!$one.usage -or $one.reasoning.effort -ne 'low' -or !$one.id) {throw 'First test turn failed'}
        $data.previous_response_id=$one.id
        $data.input='Repeat your last answer only.'
        $two = $client.Request('/v1/responses',($data | ConvertTo-Json -Compress)) | ConvertFrom-Json
        if (!$two.usage -or $two.output[0].content[0].text -notmatch 'TURTLE55') {throw 'Continuation failed'}
        $report = $admin.Request('/admin/usage',$null) | ConvertFrom-Json
        $stats = ($report.data | Where-Object {$_.id -ceq $a.id}).total
        $tokens = $one.usage.input_tokens + $two.usage.input_tokens
        $hits = $one.usage.input_tokens_details.cached_tokens + $two.usage.input_tokens_details.cached_tokens
        if (!$report.saved -or $stats.requests -ne 2 -or $stats.reused -ne 1 -or $stats.inputTokens -ne $tokens -or
            $stats.cachedInputTokens -ne $hits -or $stats.totalTokens -ne ($one.usage.total_tokens+$two.usage.total_tokens) -or
            [math]::Abs($stats.hitRate - $hits/[double]$tokens) -gt 0.000001) { throw 'Usage mismatch.' }
        Write-Host "OK: $model, first input $($one.usage.input_tokens), second input $($two.usage.input_tokens), second cached $($two.usage.input_tokens_details.cached_tokens)"
        Write-Host ("OK: {0} input, {1} cached, {2:N2}% weighted hits, {3} reused" -f $tokens,$hits,(100*$stats.hitRate),$stats.reused)
    }
    if ($Live) {
        $query = @{input='Reply only with KEY_OK';store=$false} | ConvertTo-Json -Compress
        $reply = $client.Request('/v1/responses',$query) | ConvertFrom-Json
        if ($reply.error) { throw $reply.error.message }
        if ($reply.model -ne $model -or $reply.status -ne 'completed') { throw 'Unexpected inference result.' }
        Write-Host "OK: real inference via $($reply.model) $($reply.output[0].content[0].text)"
    }
} finally {
    foreach ($grant in $grants) {
        $removed = $admin.Send("/admin/keys/$grant",'DELETE',$null) | ConvertFrom-Json
        if (!$removed.deleted) { Write-Warning "Check grant $grant manually." }
    }
    if ($client) {
        $after = $client.Request('/v1/models',$null) | ConvertFrom-Json
        if ($after.error.code -ne 'invalid_api_key') { throw 'A revoked key is still usable.' }
        Write-Host 'OK: test keys revoked'
    }
}
