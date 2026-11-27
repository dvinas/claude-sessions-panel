#!/bin/sh
# Claude Sessions panel hook. Installed by the "Claude Sessions: Install Attention Hooks" command.
# Usage: claude-sessions-panel.sh set|clear   (Claude Code passes the hook event JSON on stdin)
# "set" marks the session as waiting on a prompt; "clear" removes the mark.
id=$(sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9-]*\)".*/\1/p' | head -n 1)
[ -n "$id" ] || exit 0
dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/session-attention"
case "$1" in
  set) mkdir -p "$dir" && : > "$dir/$id" ;;
  clear) rm -f "$dir/$id" ;;
esac
exit 0
