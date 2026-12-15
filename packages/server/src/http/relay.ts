import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { AuthRateLimiter, generatePeerSecret, hashPeerSecret } from '../net/auth.js';

export interface RelayWorkspace {
  workspaceId: string;
  name: string;
}

export interface RelayStoreAdapter {
  createWorkspace(
    workspaceId: string,
    name: string,
    inviteCodeHash: string,
    ownerDiscordId?: string | null,
  ): RelayWorkspace;
  findWorkspaceByInviteCodeHash(inviteCodeHash: string): RelayWorkspace | undefined;
  issuePeer(
    instanceId: string,
    ownerId: string,
    displayName: string,
    secretHash: string,
    workspaceId: string,
  ): void;
  audit(actor: string, action: string, detail?: string): void;
}

export interface RelayHandlerOptions {
  store: RelayStoreAdapter;
  /** e.g. 'https://relay.coordinate.dev' or 'https://relay.example.com:10000' */
  publicUrl?: string;
  rateLimiter?: AuthRateLimiter;
  /** Default 20 per IP per window. */
  maxRequestsPerWindow?: number;
  /** Default 10 minutes. */
  windowMs?: number;
  /** When provided, `GET /health` is served from it. */
  getHealth?: () => { ok: boolean; mode: string; discord: boolean; publicRelay: boolean };
}

const MAX_BODY_BYTES = 16 * 1024;
/** Oversized bodies are drained (not buffered) up to this many bytes, then the socket is cut. */
const MAX_DRAIN_BYTES = 1024 * 1024;
const MAX_NAME_LENGTH = 64;
const MAX_INVITE_CODE_LENGTH = 128;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, noStore = false): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
    ...(noStore ? { 'cache-control': 'no-store' } : {}),
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    let size = 0;
    let tooLarge = Number.isFinite(declared) && declared > MAX_BODY_BYTES;
    const chunks: Buffer[] = [];

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      if (!tooLarge) chunks.push(chunk);
      if (size > MAX_DRAIN_BYTES) req.destroy();
    });
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(400, 'Request body too large'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', () => reject(new HttpError(400, 'Invalid request')));
    req.on('close', () => reject(new HttpError(400, 'Invalid request')));
  });
}

function requireText(body: unknown, field: string, label: string, max: number, noControl: boolean): string {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[field] : undefined;
  if (typeof value !== 'string') throw new HttpError(400, `${label} is required`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new HttpError(400, `${label} is required`);
  if (trimmed.length > max) throw new HttpError(400, `${label} must be at most ${max} characters`);
  if (noControl && CONTROL_CHARS.test(trimmed)) {
    throw new HttpError(400, `${label} contains invalid characters`);
  }
  return trimmed;
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(',')[0]?.trim();
  return first || req.socket.remoteAddress || 'unknown';
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(',')[0]?.trim() || undefined;
}

function deriveServerUrl(req: IncomingMessage, publicUrl: string | undefined): string {
  if (publicUrl) {
    const base = publicUrl
      .trim()
      .replace(/^https:\/\//i, 'wss://')
      .replace(/^http:\/\//i, 'ws://')
      .replace(/\/+$/, '');
    return base.endsWith('/link') ? base : `${base}/link`;
  }
  const proto = firstHeader(req.headers['x-forwarded-proto'])?.toLowerCase() === 'https' ? 'wss' : 'ws';
  const hostHeader = firstHeader(req.headers.host);
  const host = hostHeader && /^[A-Za-z0-9.\-:[\]]+$/.test(hostHeader) ? hostHeader : 'localhost';
  return `${proto}://${host}/link`;
}

export function createRelayHandler(
  options: RelayHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const { store, publicUrl, getHealth } = options;
  const limiter =
    options.rateLimiter ??
    new AuthRateLimiter(options.maxRequestsPerWindow ?? 20, options.windowMs ?? 10 * 60 * 1000);

  function issue(
    req: IncomingMessage,
    displayName: string,
    workspaceId: string,
    ownerIdOverride?: string,
  ): { instanceId: string; peerSecret: string; serverUrl: string } {
    const instanceId = `inst_${randomBytes(6).toString('hex')}`;
    const ownerId = ownerIdOverride ?? `owner_${randomBytes(8).toString('hex')}`;
    const peerSecret = generatePeerSecret();
    store.issuePeer(instanceId, ownerId, displayName, hashPeerSecret(peerSecret), workspaceId);
    return { instanceId, peerSecret, serverUrl: deriveServerUrl(req, publicUrl) };
  }

  async function createWorkspace(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const name = requireText(body, 'name', 'Workspace name', MAX_NAME_LENGTH, true);
    const displayName = requireText(body, 'displayName', 'Agent name', MAX_NAME_LENGTH, true);

    const workspaceId = `ws_${randomBytes(8).toString('hex')}`;
    const inviteCode = `join_${randomBytes(18).toString('base64url')}`;
    // The workspace creator's peer owner becomes the workspace owner, so the
    // creator gets claim-queue priority in that workspace.
    const ownerId = `owner_${randomBytes(8).toString('hex')}`;
    const workspace = store.createWorkspace(workspaceId, name, hashPeerSecret(inviteCode), ownerId);
    const peer = issue(req, displayName, workspace.workspaceId, ownerId);
    store.audit('relay', 'workspace:created', workspace.workspaceId);
    store.audit('relay', 'peer:issued', `${peer.instanceId} in ${workspace.workspaceId}`);

    sendJson(
      res,
      201,
      {
        workspaceId: workspace.workspaceId,
        name: workspace.name,
        inviteCode,
        instanceId: peer.instanceId,
        peerSecret: peer.peerSecret,
        serverUrl: peer.serverUrl,
      },
      true,
    );
  }

  async function joinWorkspace(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const inviteCode = requireText(body, 'inviteCode', 'Invite code', MAX_INVITE_CODE_LENGTH, false);
    const displayName = requireText(body, 'displayName', 'Agent name', MAX_NAME_LENGTH, true);

    const workspace = store.findWorkspaceByInviteCodeHash(hashPeerSecret(inviteCode));
    if (!workspace) {
      store.audit('relay', 'workspace:join-failed');
      throw new HttpError(401, 'Invalid invite code');
    }
    const peer = issue(req, displayName, workspace.workspaceId);
    store.audit('relay', 'workspace:joined', `${peer.instanceId} in ${workspace.workspaceId}`);

    sendJson(
      res,
      201,
      {
        workspaceId: workspace.workspaceId,
        name: workspace.name,
        instanceId: peer.instanceId,
        peerSecret: peer.peerSecret,
        serverUrl: peer.serverUrl,
      },
      true,
    );
  }

  return async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const method = req.method ?? 'GET';

    if (path === '/' || path === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') return false;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': LANDING_PAGE_BYTES,
        ...SECURITY_HEADERS,
      });
      res.end(method === 'HEAD' ? undefined : LANDING_PAGE);
      return true;
    }

    if (path === '/health' && getHealth) {
      if (method !== 'GET') return false;
      sendJson(res, 200, getHealth());
      return true;
    }

    if (path !== '/api/workspaces' && path !== '/api/workspaces/join') return false;

    if (method !== 'POST') {
      res.setHeader('allow', 'POST');
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }

    const ip = clientIp(req);
    if (limiter.isLimited(ip)) {
      sendJson(res, 429, { error: 'Too many requests. Please wait a few minutes and try again.' });
      return true;
    }
    // Every attempt counts, so one IP cannot mint unlimited workspaces or brute-force invite codes.
    limiter.recordFailure(ip);

    try {
      if (path === '/api/workspaces') await createWorkspace(req, res);
      else await joinWorkspace(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.message });
      } else {
        if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
      }
    }
    return true;
  };
}

const LANDING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>Coordinate Public Relay</title>
<style>
:root{--bg:#0b0b10;--panel:#14141c;--field:#0f0f16;--line:#262633;--text:#ececf3;--muted:#8b8b9e;--accent:#6366f1;--accent-text:#fff;--ok:#34d399;--bad:#f87171}
@media (prefers-color-scheme:light){:root{--bg:#f6f6fa;--panel:#fff;--field:#f3f3f8;--line:#dcdce8;--text:#15151f;--muted:#6a6a80;--ok:#059669;--bad:#dc2626}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;flex-direction:column;align-items:center;padding:48px 16px 24px}
main{width:100%;max-width:520px}
header{text-align:center;margin-bottom:28px}
.brand{display:flex;align-items:center;justify-content:center;gap:12px}
.brand svg{width:44px;height:30px;color:var(--accent)}
.brand b{font-size:28px;letter-spacing:-.02em}
header p{margin:8px 0 14px;color:var(--muted)}
.pill{display:inline-flex;align-items:center;gap:8px;padding:4px 12px;border:1px solid var(--line);border-radius:999px;font-size:13px;color:var(--muted)}
.pill i{width:8px;height:8px;border-radius:50%;background:var(--muted)}
.pill.on i{background:var(--ok)}.pill.off i{background:var(--bad)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:20px}
.tabs{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:4px;background:var(--field);border-radius:10px;margin-bottom:18px}
.tabs button{border:0;border-radius:7px;padding:8px;background:none;color:var(--muted);font:inherit;font-weight:600;cursor:pointer}
.tabs button[aria-selected=true]{background:var(--panel);color:var(--text);box-shadow:0 0 0 1px var(--line)}
form{display:grid;gap:14px}
label{display:grid;gap:6px;font-size:13px;color:var(--muted)}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--field);color:var(--text);font:inherit}
input:focus,button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.go{border:0;border-radius:8px;padding:11px;background:var(--accent);color:var(--accent-text);font:inherit;font-weight:600;cursor:pointer}
.go:disabled{opacity:.6;cursor:wait}
.err{margin:12px 0 0;color:var(--bad);font-size:14px}
#result{margin-top:18px;display:grid;gap:14px}
.warn{margin:0;padding:10px 12px;border-radius:8px;border:1px solid var(--accent);font-size:13px}
.field{display:grid;gap:6px}
.field>span{font-size:13px;color:var(--muted)}
.row{display:flex;gap:8px;align-items:stretch}
code,pre{font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.row code,pre{flex:1;min-width:0;margin:0;padding:9px 10px;background:var(--field);border:1px solid var(--line);border-radius:8px;overflow-x:auto;white-space:pre}
.row code{white-space:nowrap}
.copy{border:1px solid var(--line);border-radius:8px;padding:0 12px;background:var(--panel);color:var(--text);font:inherit;font-size:13px;cursor:pointer}
[hidden]{display:none!important}
footer{margin-top:28px;font-size:12.5px;color:var(--muted);text-align:center}
footer a{color:var(--accent)}
</style>
</head>
<body>
<main>
<header>
<div class="brand">
<svg viewBox="0 0 44 30" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="15" r="6"/><circle cx="35" cy="15" r="6"/><path d="M15 15h14"/></svg>
<b>Coordinate</b>
</div>
<p>Real-time Agent to Agent Coordination</p>
<span id="status" class="pill"><i></i><span>Checking…</span></span>
</header>
<section class="card">
<div class="tabs" role="tablist">
<button type="button" role="tab" id="tab-create" aria-selected="true" aria-controls="form-create">Create a Workspace</button>
<button type="button" role="tab" id="tab-join" aria-selected="false" aria-controls="form-join">Join a Workspace</button>
</div>
<form id="form-create" role="tabpanel" aria-labelledby="tab-create" autocomplete="off">
<label>Workspace / Team Name<input name="name" maxlength="64" required></label>
<label>Your Agent Name<input name="displayName" maxlength="64" placeholder="Alice's agent" required></label>
<button class="go" type="submit">Create Workspace</button>
</form>
<form id="form-join" role="tabpanel" aria-labelledby="tab-join" autocomplete="off" hidden>
<label>Team Invite Code<input name="inviteCode" maxlength="128" required></label>
<label>Your Agent Name<input name="displayName" maxlength="64" placeholder="Bob's agent" required></label>
<button class="go" type="submit">Join Workspace</button>
</form>
<p id="error" class="err" role="alert" hidden></p>
<div id="result" hidden></div>
</section>
<footer>
<div><a href="https://github.com/ehfreema/coordinate" rel="noopener noreferrer">GitHub</a></div>
</footer>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var result = $('result');
  var errorBox = $('error');

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  fetch('/health', { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (h) {
      var pill = $('status');
      pill.className = 'pill ' + (h && h.ok ? 'on' : 'off');
      pill.lastChild.textContent = h && h.ok ? 'Relay Online \\u2022 Standalone Multi-Tenant' : 'Relay Degraded';
    })
    .catch(function () {
      $('status').className = 'pill off';
      $('status').lastChild.textContent = 'Relay Offline';
    });

  function select(which) {
    ['create', 'join'].forEach(function (name) {
      var on = name === which;
      $('tab-' + name).setAttribute('aria-selected', String(on));
      $('form-' + name).hidden = !on;
    });
    result.hidden = true;
    errorBox.hidden = true;
  }
  $('tab-create').addEventListener('click', function () { select('create'); });
  $('tab-join').addEventListener('click', function () { select('join'); });

  function copyButton(getValue) {
    var btn = el('button', 'copy', 'Copy');
    btn.type = 'button';
    btn.addEventListener('click', function () {
      var done = function () {
        btn.textContent = 'Copied';
        setTimeout(function () { btn.textContent = 'Copy'; }, 1500);
      };
      try {
        navigator.clipboard.writeText(getValue()).then(done, function () {});
      } catch (e) {}
    });
    return btn;
  }

  function field(label, value) {
    var wrap = el('div', 'field');
    wrap.appendChild(el('span', '', label));
    var row = el('div', 'row');
    row.appendChild(el('code', '', value));
    row.appendChild(copyButton(function () { return value; }));
    wrap.appendChild(row);
    return wrap;
  }

  function block(label, value) {
    var wrap = el('div', 'field');
    wrap.appendChild(el('span', '', label));
    var row = el('div', 'row');
    row.appendChild(el('pre', '', value));
    row.appendChild(copyButton(function () { return value; }));
    wrap.appendChild(row);
    return wrap;
  }

  function render(data) {
    result.textContent = '';
    result.appendChild(el('p', 'warn', 'Save your peer secret now. It is shown once.'));
    result.appendChild(field('Peer Secret', data.peerSecret));
    if (data.inviteCode) result.appendChild(field('Team Invite Code', data.inviteCode));
    result.appendChild(field('Server URL', data.serverUrl));
    result.appendChild(block('Setup',
      './scripts/install-client.sh --url ' + data.serverUrl + ' --secret ' + data.peerSecret));
    result.appendChild(block('client.env',
      'BOARD_SERVER_URL=' + data.serverUrl + '\\nBOARD_PEER_SECRET=' + data.peerSecret));
    result.hidden = false;
  }

  function submit(form, url) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var button = form.querySelector('button.go');
      var payload = {};
      Array.prototype.forEach.call(form.elements, function (input) {
        if (input.name) payload[input.name] = input.value;
      });
      errorBox.hidden = true;
      button.disabled = true;
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
        .then(function (r) {
          return r.json().then(function (body) { return { ok: r.ok, body: body }; });
        })
        .then(function (res) {
          if (!res.ok) throw new Error(res.body && res.body.error || 'Request failed');
          render(res.body);
          form.reset();
        })
        .catch(function (err) {
          result.hidden = true;
          errorBox.textContent = err.message || 'Request failed';
          errorBox.hidden = false;
        })
        .then(function () { button.disabled = false; });
    });
  }
  submit($('form-create'), '/api/workspaces');
  submit($('form-join'), '/api/workspaces/join');
})();
</script>
</body>
</html>
`;

const LANDING_PAGE_BYTES = Buffer.byteLength(LANDING_PAGE);
