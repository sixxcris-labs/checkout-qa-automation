# Kills any process LISTENING on the three dev ports.
# Safe: only targets 4000, 4001, 5173 — Docker ports (5432, 6379) are never touched.

$ports = @(4000, 4001, 5173)

foreach ($port in $ports) {
    $matches = netstat -ano | Select-String "TCP\s+\S+:$port\s+\S+\s+LISTENING"
    if (-not $matches) {
        Write-Host "Port $port is free."
        continue
    }
    foreach ($line in $matches) {
        $parts = $line.ToString().Trim() -split '\s+'
        $pid = $parts[-1]
        if ($pid -match '^\d+$' -and [int]$pid -gt 0) {
            Write-Host "Killing PID $pid on port $port..."
            taskkill /PID $pid /F 2>$null
        }
    }
}

Write-Host "Dev port cleanup complete."
