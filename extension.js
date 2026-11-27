const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = os.homedir();
const HOOK_NAME = 'claude-sessions-panel.sh';

// Claude's config folder, as the Claude extension sees it: its `claudeCode.environmentVariables`
// setting first, then this process's environment, then the default ~/.claude.
function configDir() {
  const vars = vscode.workspace.getConfiguration('claudeCode').get('environmentVariables') || [];
  const v = vars.find((e) => e?.name === 'CLAUDE_CONFIG_DIR')?.value || process.env.CLAUDE_CONFIG_DIR;
  return v ? v.replace(/^~(?=$|\/)/, HOME) : path.join(HOME, '.claude');
}
// Flags written by the hook while a session waits on a prompt (see hook.sh).
const attnDir = () => path.join(configDir(), 'session-attention');
const CHUNK = 8 * 1024 * 1024;

// Per-session transcript scan state; we only read bytes appended since the last poll.
const scans = new Map(); // id -> { offset, rest, customTitle, aiTitle, lastText, prs: Map<url, pr> }

function scanTranscript(file, id) {
  let s = scans.get(id);
  if (!s) scans.set(id, (s = { offset: 0, rest: '', customTitle: '', aiTitle: '', prs: new Map() }));
  const size = fs.statSync(file).size;
  if (size < s.offset) Object.assign(s, { offset: 0, rest: '', prs: new Map() }); // rewritten
  if (size === s.offset) return s;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(CHUNK, size - s.offset));
    while (s.offset < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - s.offset), s.offset);
      if (n <= 0) break;
      s.offset += n;
      const lines = (s.rest + buf.toString('utf8', 0, n)).split('\n');
      s.rest = lines.pop();
      for (const line of lines) {
        // Cheap substring checks before JSON.parse: most lines are messages.
        const isText = line.startsWith('{"parentUuid"') && line.includes('"type":"assistant"') && line.includes('"type":"text"');
        if (line.startsWith('{"type":"api-request",')) {
          // Last model call and its cache TTL: the prompt cache lives until lastApi + ttl.
          try {
            const r = JSON.parse(line);
            s.lastApi = Date.parse(r.timestamp) || s.lastApi;
            const msgTtls = [].concat(typeof r.cacheControl === 'string' ? JSON.parse(r.cacheControl) : r.cacheControl || []).filter((c) => c.path?.[0] === 'messages').map((c) => c.value?.ttl);
            s.ttl = msgTtls.includes('1h') ? 3600e3 : 300e3;
          } catch {}
          continue;
        }
        if (!isText && !line.includes('"type":"pr-link"') && !line.includes('"type":"custom-title"') && !line.includes('"type":"ai-title"')) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        if (r.type === 'custom-title' && r.customTitle) s.customTitle = r.customTitle;
        else if (r.type === 'ai-title' && r.aiTitle) s.aiTitle = r.aiTitle;
        else if (r.type === 'assistant' && !r.isSidechain && Array.isArray(r.message?.content)) {
          const t = r.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
          if (t.trim()) s.lastText = t;
        } else if (r.type === 'pr-link' && r.prNumber) s.prs.set(r.prUrl || r.prNumber, { n: r.prNumber, repo: r.prRepository || '', ts: Date.parse(r.timestamp) || 0, url: r.prUrl });
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return s;
}

// VS Code keeps one state.vscdb per profile; find the profile this folder is associated with.
function stateDb(cwd) {
  const user = path.join(HOME, 'Library/Application Support/Code/User');
  let profile;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(user, 'globalStorage/storage.json'), 'utf8'));
    profile = st.profileAssociations?.workspaces?.[vscode.Uri.file(cwd).toString()];
  } catch {}
  const base = profile && profile !== '__default__profile__' ? path.join(user, 'profiles', profile) : user;
  return path.join(base, 'globalStorage/state.vscdb');
}

// The Claude extension's globalState (same VS Code profile): `hiddenSessionIds` = archived,
// `sessionUnread:<folder>` = turns you have not looked at yet. Newer builds also write
// <project>/<id>/archived.json ({archived, at}), which wins when present.
function claudeState(cwd) {
  try {
    const out = execFileSync('sqlite3', ['-readonly', stateDb(cwd), "select value from ItemTable where key='Anthropic.claude-code'"], { encoding: 'utf8', timeout: 2000 });
    const st = JSON.parse(out || '{}');
    return { hidden: new Set(st.hiddenSessionIds || []), unread: new Set(st['sessionUnread:' + cwd] || []) };
  } catch {
    return { hidden: new Set(), unread: new Set() };
  }
}

function isArchived(projDir, id, hidden) {
  try {
    return !!JSON.parse(fs.readFileSync(path.join(projDir, id, 'archived.json'), 'utf8')).archived;
  } catch {
    return hidden.has(id);
  }
}

function liveSessions(config) {
  const live = new Map();
  const dir = path.join(config, 'sessions');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      process.kill(r.pid, 0); // throws if the process is gone (stale registry file)
      live.set(r.sessionId, r);
    } catch {}
  }
  return live;
}

// Live session pids that have a shell child: a running Bash call, background watcher or Monitor.
function pidsWithShellChild() {
  const out = new Set();
  try {
    for (const l of execFileSync('ps', ['-A', '-o', 'ppid=,comm='], { encoding: 'utf8', timeout: 2000 }).split('\n')) {
      const m = l.trim().match(/^(\d+)\s+(.*)$/);
      if (m && /(^|\/)-?(zsh|bash|sh)$/.test(m[2])) out.add(Number(m[1]));
    }
  } catch {}
  return out;
}

// Last paragraph of the final reply contains a question mark: Claude is asking you something.
const asksQuestion = (t) => !!t && t.trim().split(/\n\s*\n/).pop().includes('?');

function collect(cwd, order = []) {
  const config = configDir();
  const attn = path.join(config, 'session-attention');
  const projDir = path.join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  const { hidden, unread } = claudeState(cwd);
  const live = liveSessions(config);
  const shells = pidsWithShellChild();
  const out = [];
  for (const f of fs.readdirSync(projDir).filter((f) => f.endsWith('.jsonl'))) {
    const id = f.slice(0, -6);
    if (isArchived(projDir, id, hidden)) continue;
    const file = path.join(projDir, f);
    const s = scanTranscript(file, id);
    const reg = live.get(id);
    let status = 'inert';
    const blocked = fs.existsSync(path.join(attn, id)); // blocked on a prompt (hooks)
    if (blocked) status = 'attention';
    else if (reg && (reg.status === 'busy' || shells.has(reg.pid))) status = 'running';
    else if (unread.has(id) || asksQuestion(s.lastText)) status = 'attention';
    // Red only while the prompt cache is warm; once it expires, replying costs a full re-read anyway.
    const cacheLeft = s.lastApi ? s.lastApi + (s.ttl || 300e3) - Date.now() : 0;
    // A blocked session with a cold cache still needs you, so it keeps a faint red border.
    if (status === 'attention' && cacheLeft <= 0) status = blocked ? 'stale' : 'inert';
    out.push({
      id,
      title: s.customTitle || s.aiTitle || reg?.name || id.slice(0, 8),
      last: fs.statSync(file).mtimeMs,
      status,
      live: !!reg,
      cacheLeft: Math.max(cacheLeft, 0),
      prs: [...s.prs.values()].sort((a, b) => b.ts - a.ts),
    });
  }
  // PRs from the repo most sessions link to show as "#n"; others get a "repo#n" label.
  const counts = {};
  for (const s of out) for (const p of s.prs) counts[p.repo] = (counts[p.repo] || 0) + 1;
  const home = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  for (const s of out) for (const p of s.prs) p.label = (p.repo === home ? '' : p.repo.split('/').pop()) + '#' + p.n;
  // Cards you have dragged keep their saved position; new ones go first, by status then recency.
  const rank = { attention: 0, running: 1, stale: 2, inert: 3 };
  const pos = new Map(order.map((id, i) => [id, i]));
  const key = (x) => (pos.has(x.id) ? [1, pos.get(x.id), 0] : [0, rank[x.status], -x.last]);
  return out.sort((a, b) => { const ka = key(a), kb = key(b); return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2]; });
}

class Provider {
  constructor(state) { this.state = state; }
  resolveWebviewView(view) {
    view.webview.options = { enableScripts: true };
    view.webview.html = HTML;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const push = () => {
      if (!view.visible || !cwd) return;
      try {
        view.webview.postMessage({ sessions: collect(cwd, this.state.get('order:' + cwd, [])), now: Date.now() });
      } catch (e) {
        view.webview.postMessage({ error: String(e.message || e) });
      }
    };
    const timer = setInterval(push, 2000);
    view.onDidChangeVisibility(push);
    view.onDidDispose(() => clearInterval(timer));
    view.webview.onDidReceiveMessage((m) => {
      if (m.open) {
        fs.rmSync(path.join(attnDir(), m.open), { force: true }); // clicking a card counts as "seen"
        vscode.commands.executeCommand('claude-vscode.editor.open', m.open);
        push();
      } else if (m.url) vscode.env.openExternal(vscode.Uri.parse(m.url));
      else if (m.order) this.state.update('order:' + cwd, m.order).then(push);
    });
    push();
  }
}

// Hook events: which ones flag a session as blocked on you, and which clear the flag.
const HOOK_EVENTS = [
  ['PermissionRequest', null, 'set'],
  ['Elicitation', null, 'set'],
  ['Notification', 'permission_prompt', 'set'],
  ['PreToolUse', 'AskUserQuestion|ExitPlanMode', 'set'],
  ['UserPromptSubmit', null, 'clear'],
  ['PostToolUse', null, 'clear'],
  ['ElicitationResult', null, 'clear'],
  ['SessionEnd', null, 'clear'],
];

// Remove every hook entry that runs this panel's script, dropping matcher groups left empty.
function withoutOurHooks(settings) {
  for (const [ev, groups] of Object.entries(settings.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command || '').includes('claude-sessions-panel')) }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length) settings.hooks[ev] = kept;
    else delete settings.hooks[ev];
  }
  return settings;
}

async function editSettings(install, extPath) {
  const config = configDir();
  const file = path.join(config, 'settings.json');
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      vscode.window.showErrorMessage(`Claude Sessions: could not read ${file}: ${e.message}. Nothing changed.`);
      return;
    }
  }
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-claude-sessions-panel');
  withoutOurHooks(settings);
  const script = path.join(config, 'hooks', HOOK_NAME);
  if (install) {
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.copyFileSync(path.join(extPath, 'hook.sh'), script);
    fs.chmodSync(script, 0o755);
    settings.hooks = settings.hooks || {};
    for (const [ev, matcher, action] of HOOK_EVENTS) {
      const group = { hooks: [{ type: 'command', command: `sh "${script}" ${action}`, timeout: 5 }] };
      if (matcher) group.matcher = matcher;
      (settings.hooks[ev] = settings.hooks[ev] || []).push(group);
    }
  } else {
    fs.rmSync(script, { force: true });
    fs.rmSync(path.join(config, 'session-attention'), { recursive: true, force: true });
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n'); // writes through a symlink
  vscode.window.showInformationMessage(
    `Claude Sessions: hooks ${install ? 'installed in' : 'removed from'} ${file}. Sessions started before this pick it up when restarted.`);
}

exports.activate = (ctx) => {
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider('claudeSessions.view', new Provider(ctx.globalState)),
    vscode.commands.registerCommand('claudeSessions.installHooks', () => editSettings(true, ctx.extensionPath)),
    vscode.commands.registerCommand('claudeSessions.uninstallHooks', () => editSettings(false, ctx.extensionPath)),
  );
};

const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 8px; background: transparent; color: var(--vscode-foreground);
         font: 12px var(--vscode-font-family); height: 100vh; box-sizing: border-box; }
  #row { display: flex; gap: 8px; height: 100%; overflow-x: auto; overflow-y: hidden; align-items: stretch; }
  .card { flex: 0 0 132px; box-sizing: border-box; padding: 8px; border-radius: 8px; cursor: pointer;
          border: 2px solid #484f58; background: var(--vscode-editor-background);
          display: flex; flex-direction: column; gap: 6px; overflow: hidden; min-height: 96px; }
  .card:hover { filter: brightness(1.25); }
  .card.running { border-color: #3fb950; }
  .card.attention { border-color: #f85149; }
  .card.inert { opacity: .75; }
  .card.stale { border-color: #6e3a3d; opacity: .75; }
  .clock { width: 11px; height: 11px; vertical-align: -1px; margin: 0 2px 0 6px; }
  .card.dragging { opacity: .35; }
  .title { flex-shrink: 0; font-weight: 600; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 4;
           -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
  .age { flex-shrink: 0; color: var(--vscode-descriptionForeground); }
  .prs { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 2px; overflow: hidden; }
  .pr { color: var(--vscode-textLink-foreground); text-decoration: none; width: fit-content; }
  .pr:hover { text-decoration: underline; }
  .msg { color: var(--vscode-descriptionForeground); }
</style></head><body><div id="row"></div><script>
  const vscode = acquireVsCodeApi();
  const row = document.getElementById('row');
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
  const CLOCK = '<svg class="clock" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><title>Prompt cache time left</title><circle cx="8" cy="8" r="6.3"/><path d="M8 4.2V8h3"/></svg>';
  const ago = (ms) => { const m = Math.floor(ms / 60000);
    return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.floor(m / 60) + 'h' : Math.floor(m / 1440) + 'd'; };
  row.addEventListener('click', (e) => {
    const pr = e.target.closest('.pr');
    if (pr) { e.preventDefault(); vscode.postMessage({ url: pr.dataset.url }); return; }
    const card = e.target.closest('.card');
    if (card) vscode.postMessage({ open: card.dataset.id });
  });
  // Drag to reorder: move the card live under the pointer, save the order on drop.
  let dragged = null;
  row.addEventListener('dragstart', (e) => {
    dragged = e.target.closest('.card');
    if (!dragged) return;
    dragged.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  row.addEventListener('dragover', (e) => {
    if (!dragged) return;
    e.preventDefault();
    const over = e.target.closest('.card');
    if (!over || over === dragged) return;
    const r = over.getBoundingClientRect();
    row.insertBefore(dragged, e.clientX < r.left + r.width / 2 ? over : over.nextSibling);
  });
  row.addEventListener('dragend', () => {
    if (!dragged) return;
    dragged.classList.remove('dragging');
    dragged = null;
    vscode.postMessage({ order: [...row.querySelectorAll('.card')].map((c) => c.dataset.id) });
  });
  window.addEventListener('message', ({ data }) => {
    if (dragged) return; // don't re-render mid-drag
    if (data.error) { row.innerHTML = '<div class="msg">' + esc(data.error) + '</div>'; return; }
    if (!data.sessions.length) { row.innerHTML = '<div class="msg">No open sessions.</div>'; return; }
    row.innerHTML = data.sessions.map((s) =>
      '<div class="card ' + s.status + '" draggable="true" data-id="' + s.id + '" title="' + esc(s.title) + (s.live ? '' : ' (not running)') + '">' +
        '<div class="title">' + esc(s.title) + '</div>' +
        '<div class="age">' + ago(data.now - s.last) + (s.cacheLeft > 0 ? CLOCK + Math.ceil(s.cacheLeft / 60000) + 'm' : '') + '</div>' +
        '<div class="prs">' + s.prs.map((p) => '<a class="pr" href="#" data-url="' + esc(p.url) + '">' + esc(p.label) + '</a>').join('') + '</div>' +
      '</div>').join('');
  });
</script></body></html>`;
