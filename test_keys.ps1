# Local integration test. Temporary grants are always revoked. -Live sends one short model request.
param([switch]$Live)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\client\Connection.ps1"
$issuer = Read-ProtectedToken (Join-Path $env:LOCALAPPDATA 'PersonalCodexServer\issuer.dpapi')
$admin = [PersonalCodex.Connection]::new($endpoint.url,$endpoint.pin,$issuer)
$grants = @()
try {
    $models = ($admin.Request('/admin/models',$null) | ConvertFrom-Json).data
    $spec = $models | Where-Object { $_.model -ne 'gpt-6.3-astra' } | Select-Object -First 1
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
