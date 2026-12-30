$ErrorActionPreference = 'Stop'
# Compatibility helper. Never select or load a credential from the service.
if ($env:CODEX_LAN_API_KEY) { return $env:CODEX_LAN_API_KEY }
if ([Console]::IsInputRedirected) { throw 'Set CODEX_LAN_API_KEY to an API key from ApplyKey.cmd.' }
$secure = Read-Host 'API key from ApplyKey.cmd' -AsSecureString
try {
    if (!$secure.Length) { throw 'API key required.' }
    [Net.NetworkCredential]::new('', $secure).Password.Trim()
} finally { if ($secure) { $secure.Dispose() } }
