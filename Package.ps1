$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot 'client'
$files = @('ApplyKey.cmd','ApplyKey.ps1','Connection.ps1','Ask.ps1','Chat.cmd','endpoint.json','server.pem','example.py','response.json','chat.json','使用说明.txt')
$paths = foreach ($file in $files) { Join-Path $root $file }
Compress-Archive -LiteralPath $paths -DestinationPath (Join-Path $PSScriptRoot 'Personal-Codex-Client.zip') -Force
