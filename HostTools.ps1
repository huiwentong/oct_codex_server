function Find-CodexExecutable {
    $cmd = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    $candidate = Get-ChildItem -Path "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (!$candidate) { throw 'Codex CLI not found. Install Codex and sign in with ChatGPT.' }
    return $candidate.FullName
}

function Get-ServerProcess([string]$ready) {
    # The server removes this file during a normal stop, including between polls.
    try {
        $file = Get-Item -LiteralPath $ready -ErrorAction Stop
        $written = $file.LastWriteTime
        $record = Get-Content -Raw -LiteralPath $ready -ErrorAction Stop | ConvertFrom-Json
    } catch {
        if (!(Test-Path -LiteralPath $ready)) { return }
        throw
    }
    $running = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if ($running -and $running.ProcessName -eq 'node' -and $running.StartTime -le $written) { return $record }
}

function Invoke-ServerFirewall($Plan) {
    $json=$Plan | ConvertTo-Json -Compress -Depth 4
    $payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    & "$PSScriptRoot\Firewall.ps1" -Payload $payload
}
