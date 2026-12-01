#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODEX_ROOT="${CODEX_HOME:-$HOME/.codex}"
CLAUDE_ROOT="${CLAUDE_HOME:-$HOME/.claude}"
BIN_DIR="${AGENT_ROOM_BIN:-$HOME/.local/bin}"
CODEX_SKILL="$CODEX_ROOT/skills/agent-room"
CLAUDE_SKILL="$CLAUDE_ROOT/skills/agent-room"
STAMP="$(date +%Y%m%d-%H%M%S)"

if ! command -v bun >/dev/null 2>&1 && ! command -v node >/dev/null 2>&1; then
  echo "Agent Room requires Bun or Node.js 20+." >&2
  exit 1
fi

if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
  if [ "$NODE_MAJOR" -lt 20 ] && ! command -v bun >/dev/null 2>&1; then
    echo "Agent Room requires Bun or Node.js 20+. Found Node.js $(node --version)." >&2
    exit 1
  fi
fi

mkdir -p "$CODEX_ROOT/skills" "$CLAUDE_ROOT/skills" "$BIN_DIR"

# 1. Canonical install (also the Codex skill).
SOURCE_REAL="$(cd "$SOURCE_DIR" && pwd -P)"
DEST_REAL=""
if [ -d "$CODEX_SKILL" ]; then
  DEST_REAL="$(cd "$CODEX_SKILL" && pwd -P)"
fi

if [ "$SOURCE_REAL" != "$DEST_REAL" ]; then
  if [ -e "$CODEX_SKILL" ] || [ -L "$CODEX_SKILL" ]; then
    mv "$CODEX_SKILL" "$CODEX_SKILL.backup-$STAMP"
    echo "Backed up existing Codex skill to $CODEX_SKILL.backup-$STAMP"
  fi
  mkdir -p "$CODEX_SKILL/agents" "$CODEX_SKILL/scripts"
  cp "$SOURCE_DIR/SKILL.md" "$CODEX_SKILL/SKILL.md"
  cp "$SOURCE_DIR/agents/openai.yaml" "$CODEX_SKILL/agents/openai.yaml"
  cp "$SOURCE_DIR/scripts/agent_room.mjs" "$CODEX_SKILL/scripts/agent_room.mjs"
  chmod +x "$CODEX_SKILL/scripts/agent_room.mjs"
fi

# 2. Claude Code skill: a link to the same installation.
if [ -e "$CLAUDE_SKILL" ] || [ -L "$CLAUDE_SKILL" ]; then
  CURRENT_TARGET="$(readlink "$CLAUDE_SKILL" 2>/dev/null || true)"
  if [ "$CURRENT_TARGET" != "$CODEX_SKILL" ]; then
    mv "$CLAUDE_SKILL" "$CLAUDE_SKILL.backup-$STAMP"
    echo "Backed up existing Claude skill to $CLAUDE_SKILL.backup-$STAMP"
  else
    rm "$CLAUDE_SKILL"
  fi
fi
ln -s "$CODEX_SKILL" "$CLAUDE_SKILL"

# 3. Universal `agent-room` command for every other terminal agent
#    (Gemini CLI, Cursor, OpenCode, Aider, Copilot CLI, ...) and for you.
cat > "$BIN_DIR/agent-room" <<EOF
#!/usr/bin/env sh
RUNTIME="\$(command -v bun || command -v node)"
if [ -z "\$RUNTIME" ]; then echo "Agent Room requires Bun or Node.js 20+." >&2; exit 1; fi
exec "\$RUNTIME" "$CODEX_SKILL/scripts/agent_room.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/agent-room"

# 4. Make sure a running server picks up the new version.
"$BIN_DIR/agent-room" start >/dev/null 2>&1 || true

echo
echo "Agent Room $("$BIN_DIR/agent-room" version) installed."
echo "Codex skill:  $CODEX_SKILL"
echo "Claude skill: $CLAUDE_SKILL -> $CODEX_SKILL"
echo "Command:      $BIN_DIR/agent-room   (any agent can run: agent-room guide)"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo
    echo "NOTE: $BIN_DIR is not on your PATH. Add this to your shell profile (~/.zshrc or ~/.bashrc):"
    echo "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac
echo
echo "Restart Codex and Claude Code to refresh their skill lists."
