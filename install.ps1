# Agent Room installer for Windows (PowerShell 5.1+ or PowerShell 7).
# Run from the repository folder:  powershell -ExecutionPolicy Bypass -File install.ps1
# or double-click install.cmd.
$ErrorActionPreference = "Stop"

$Source = Split-Path -Parent $MyInvocation.MyCommand.Path
$HomeDir = if ($env:AGENT_ROOM_TEST_HOME) { $env:AGENT_ROOM_TEST_HOME } else { $env:USERPROFILE }
$CodexRoot = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HomeDir ".codex" }
$ClaudeRoot = if ($env:CLAUDE_HOME) { $env:CLAUDE_HOME } else { Join-Path $HomeDir ".claude" }
$BinDir = if ($env:AGENT_ROOM_BIN) { $env:AGENT_ROOM_BIN } else { Join-Path $HomeDir ".local\bin" }
$CodexSkill = Join-Path $CodexRoot "skills\agent-room"
$ClaudeSkill = Join-Path $ClaudeRoot "skills\agent-room"
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"

# 1. Runtime check: Bun or Node.js 20+.
$Runtime = $null
$Node = Get-Command node -ErrorAction SilentlyContinue
if ($Node) {
  $Major = [int](& node -p "process.versions.node.split('.')[0]")
  if ($Major -ge 20) { $Runtime = $Node.Source }
}
if (-not $Runtime) {
  $Bun = Get-Command bun -ErrorAction SilentlyContinue
  if ($Bun) { $Runtime = $Bun.Source }
}
if (-not $Runtime) {
  Write-Host "Agent Room needs Node.js 20 or newer. Install it from https://nodejs.org (LTS), then run this installer again." -ForegroundColor Red
  exit 1
}

New-Item -ItemType Directory -Force -Path (Join-Path $CodexRoot "skills"), (Join-Path $ClaudeRoot "skills"), $BinDir | Out-Null

# 2. Canonical install (also the Codex skill). Keep a backup of anything already there.
$SourceFull = (Resolve-Path $Source).Path.TrimEnd('\')
$DestFull = if (Test-Path $CodexSkill) { (Resolve-Path $CodexSkill).Path.TrimEnd('\') } else { "" }
if ($SourceFull -ne $DestFull) {
  if (Test-Path $CodexSkill) {
    Move-Item $CodexSkill "$CodexSkill.backup-$Stamp"
    Write-Host "Backed up existing Codex skill to $CodexSkill.backup-$Stamp"
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $CodexSkill "agents"), (Join-Path $CodexSkill "scripts") | Out-Null
  Copy-Item (Join-Path $Source "SKILL.md") (Join-Path $CodexSkill "SKILL.md") -Force
  Copy-Item (Join-Path $Source "agents\openai.yaml") (Join-Path $CodexSkill "agents\openai.yaml") -Force
  Copy-Item (Join-Path $Source "scripts\agent_room.mjs") (Join-Path $CodexSkill "scripts\agent_room.mjs") -Force
}

# 3. Claude Code skill: a directory junction to the same files (no admin rights needed).
if (Test-Path $ClaudeSkill) {
  $Item = Get-Item $ClaudeSkill -Force
  if ($Item.LinkType -eq "Junction" -or $Item.LinkType -eq "SymbolicLink") {
    $Item.Delete()
  } else {
    Move-Item $ClaudeSkill "$ClaudeSkill.backup-$Stamp"
    Write-Host "Backed up existing Claude skill to $ClaudeSkill.backup-$Stamp"
  }
}
New-Item -ItemType Junction -Path $ClaudeSkill -Target $CodexSkill | Out-Null

# 4. The `agent-room` command, for PowerShell / Command Prompt (.cmd) and Git Bash (no extension).
$Script = Join-Path $CodexSkill "scripts\agent_room.mjs"
$Cmd = "@echo off`r`n`"$Runtime`" `"$Script`" %*`r`n"
[System.IO.File]::WriteAllText((Join-Path $BinDir "agent-room.cmd"), $Cmd, (New-Object System.Text.ASCIIEncoding))
$BashRuntime = ($Runtime -replace '\\', '/')
$BashScript = ($Script -replace '\\', '/')
$Sh = "#!/usr/bin/env sh`nexec `"$BashRuntime`" `"$BashScript`" `"`$@`"`n"
[System.IO.File]::WriteAllText((Join-Path $BinDir "agent-room"), $Sh, (New-Object System.Text.UTF8Encoding($false)))

# 5. Put the command folder on the user's PATH (takes effect in new terminals).
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = @($UserPath -split ";" | Where-Object { $_ -ne "" })
$PathAdded = $false
if ($Parts -notcontains $BinDir -and -not $env:AGENT_ROOM_TEST_HOME) {
  [Environment]::SetEnvironmentVariable("Path", (($Parts + $BinDir) -join ";"), "User")
  $PathAdded = $true
}
$env:Path = "$BinDir;$env:Path"

# 6. Start (or upgrade) the background server so the new version is live.
& (Join-Path $BinDir "agent-room.cmd") start | Out-Null
$Version = & (Join-Path $BinDir "agent-room.cmd") version

Write-Host ""
Write-Host "Agent Room $Version installed." -ForegroundColor Green
Write-Host "Codex skill:  $CodexSkill"
Write-Host "Claude skill: $ClaudeSkill -> $CodexSkill"
Write-Host "Command:      $BinDir\agent-room.cmd  (any agent can run: agent-room guide)"
if ($PathAdded) { Write-Host "Added $BinDir to your PATH. Open a NEW terminal window before using 'agent-room'." -ForegroundColor Yellow }
Write-Host ""
Write-Host "Restart Claude Code, Codex and any other agents so they see the new skill."
