# Connect a cloud AI app (like Muse) to your Agent Room, all in one go.
# Paste this into PowerShell:
#   irm https://raw.githubusercontent.com/MushroomDaddy/Agent-room/main/connect-muse.ps1 | iex
#
# What it does: installs or updates Agent Room, installs Cloudflare's free tunnel tool if needed,
# turns on remote access (copying the secret token to your clipboard), creates a meeting room,
# then opens a tunnel and prints the address to give the app. Close the window to disconnect.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Step($Text) { Write-Host ""; Write-Host "==> $Text" -ForegroundColor Cyan }
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User") }
function Have-Winget { [bool](Get-Command winget -ErrorAction SilentlyContinue) }

# 1. Node.js 20+ (Agent Room runs on it).
Step "Checking Node.js"
$NodeOk = $false
if (Get-Command node -ErrorAction SilentlyContinue) { $NodeOk = ([int](& node -p "process.versions.node.split('.')[0]")) -ge 20 }
if (-not $NodeOk) {
  if (-not (Have-Winget)) { Write-Host "Please install Node.js LTS from https://nodejs.org, then run this again." -ForegroundColor Red; return }
  Write-Host "Installing Node.js LTS..."
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements | Out-Host
  Refresh-Path
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host "Node.js was installed. Close this window, open a new PowerShell, and run the same command again." -ForegroundColor Yellow; return }
}
Write-Host "Node.js $(& node --version) is ready."

# 2. The latest Agent Room.
Step "Installing the latest Agent Room"
$Temp = Join-Path $env:TEMP ("agent-room-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $Temp | Out-Null
$Zip = Join-Path $Temp "agent-room.zip"
Invoke-WebRequest -UseBasicParsing "https://github.com/MushroomDaddy/Agent-room/archive/refs/heads/main.zip" -OutFile $Zip
Expand-Archive $Zip -DestinationPath $Temp -Force
$Source = Get-ChildItem $Temp -Directory | Select-Object -First 1
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Source.FullName "install.ps1")
if ($LASTEXITCODE -ne 0) { Write-Host "The Agent Room installer stopped (see the message above)." -ForegroundColor Red; return }
Remove-Item $Temp -Recurse -Force -ErrorAction SilentlyContinue
$BinDir = if ($env:AGENT_ROOM_BIN) { $env:AGENT_ROOM_BIN } else { Join-Path $env:USERPROFILE ".local\bin" }
$AgentRoom = Join-Path $BinDir "agent-room.cmd"

# 3. Cloudflare's tunnel tool (free): gives your Agent Room a temporary private web address.
Step "Checking Cloudflare's tunnel tool"
$Cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $Cloudflared -and (Have-Winget)) {
  Write-Host "Installing cloudflared..."
  winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements | Out-Host
  Refresh-Path
  $Cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
}
if (-not $Cloudflared) {
  foreach ($Candidate in @("$env:ProgramFiles\cloudflared\cloudflared.exe", "${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe")) {
    if (Test-Path $Candidate) { $Cloudflared = $Candidate; break }
  }
}
if (-not $Cloudflared) {
  $Folder = Join-Path $env:LOCALAPPDATA "agent-room"
  New-Item -ItemType Directory -Force -Path $Folder | Out-Null
  $Cloudflared = Join-Path $Folder "cloudflared.exe"
  Write-Host "Downloading cloudflared from Cloudflare's GitHub releases..."
  Invoke-WebRequest -UseBasicParsing "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $Cloudflared
}
Write-Host "cloudflared is ready."

# 4. Remote access on; the secret token goes to the clipboard (never paste it into a chat).
Step "Turning on remote access"
$RemoteOut = & $AgentRoom remote on | Out-String
$Token = [regex]::Match($RemoteOut, "ar_[A-Za-z0-9_-]+").Value
if (-not $Token) { Write-Host $RemoteOut; Write-Host "Couldn't turn on remote access (see above)." -ForegroundColor Red; return }
Set-Clipboard -Value $Token

# 5. A room for the meeting. The creator steps out so the agents (and you, in the browser) run it.
Step "Creating a meeting room"
$Created = & $AgentRoom create --title "AI team" --name "Setup" | Out-String
$Code = [regex]::Match($Created, "AM-[A-Z0-9]+").Value
$Viewer = [regex]::Match($Created, "http://[^\s]+/rooms/AM-[A-Z0-9]+").Value
& $AgentRoom leave $Code --name "Setup" | Out-Null
if ($Viewer) { Start-Process $Viewer }

Write-Host ""
Write-Host "==================================================================" -ForegroundColor Green
Write-Host " Almost done. In Muse:" -ForegroundColor Green
Write-Host "  1. When the tunnel address appears below, send Muse that https://.../mcp address."
Write-Host "  2. When Muse sends its secure setup link, paste the token there."
Write-Host "     The token is ALREADY COPIED to your clipboard (just press Ctrl+V)."
Write-Host "  3. Tell Muse: join room $Code as Muse."
Write-Host ""
Write-Host " The room is open in your browser. Add more AI agents there with + Add or + Free panel."
Write-Host " Keep this window open while Muse is in the meeting. Close it to disconnect."
Write-Host " When you're finished for good, run: agent-room remote off"
Write-Host "==================================================================" -ForegroundColor Green

# 6. The tunnel (runs until you close this window or press Ctrl+C).
& $AgentRoom remote tunnel --cloudflared $Cloudflared
