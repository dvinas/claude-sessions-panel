# Claude Sessions

A VS Code panel that shows a card for each open (not archived) Claude Code session in the current folder.

Requirements: macOS, and the Claude Code VS Code extension.

![The Claude Sessions panel](docs/panel.png)

The panel next to the terminal:

![The panel beside the terminal](docs/panel-with-terminal.png)

## Install

1. Get `claude-sessions-panel-1.0.0.vsix` from the [releases](https://github.com/dvinas/claude-sessions-panel/releases), or build it: run `npx @vscode/vsce package` in this folder.
   In VS Code, run **Extensions: Install from VSIX…** and select the file.
2. Run **Claude Sessions: Install Attention Hooks**. This step makes red borders work for sessions that wait on a prompt.
3. Restart your Claude sessions, or reload the window, so that they load the hooks.
   A reload stops background jobs that sessions are running. Wait until no card is green.
4. Open the panel (Cmd-J) and select the **Claude Sessions** tab.

To put the panel next to the terminal, run **View: Move View**, select **Sessions**, then select **Terminal**.

## What a card shows

- The session title.
- The time since the session last changed.
- A clock with the minutes until the session's prompt cache expires. A reply after expiry costs more.
- The PR numbers that the session created or linked, newest first. Click a number to open the PR.

Click a card to open that chat. Drag cards to change their order.

| Border | Meaning |
|---|---|
| Green | Claude is working, or the session runs a shell command, such as tests or a watcher. |
| Red | The session needs you, and its prompt cache is still warm. It waits on a prompt, you have not read its last reply, or its last reply asks a question. |
| Faint red | The session waits on a prompt, but its prompt cache has expired. |
| Grey | Nothing for you to do. |

Clicking a card clears its "waiting on a prompt" mark.

## Files it uses

The panel uses Claude's config folder: `CLAUDE_CONFIG_DIR` from the `claudeCode.environmentVariables` setting or the environment, else `~/.claude`.

| Item | Location |
|---|---|
| Hook script | `<config>/hooks/claude-sessions-panel.sh` |
| Hook entries | `<config>/settings.json`. A backup is kept as `settings.json.bak-claude-sessions-panel`. |
| Waiting marks | `<config>/session-attention/` |

**Claude Sessions: Uninstall Attention Hooks** removes the hook entries, the script and the marks.

## License

MIT. See [LICENSE](LICENSE).
