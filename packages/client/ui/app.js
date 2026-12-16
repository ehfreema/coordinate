/* Coordinate — plain vanilla JS, no dependencies.
   All server/user strings are rendered with textContent only. */

import {
  authorHue,
  bodyPreview,
  eventLabel,
  gitChipsForMessage,
  isLongBody,
  participantName,
  participantsForThread,
} from './timeline.js';

const DEFAULT_SERVER_URL = '';
const POLL_MS = 3000;
const POLL_MS_SSE = 15000;

const $ = (id) => document.getElementById(id);

const els = {
  statusPill: $('statusPill'),
  statusText: $('statusText'),
  identityMeta: $('identityMeta'),
  copyMcpBtn: $('copyMcpBtn'),
  agentBtn: $('agentBtn'),
  settingsBtn: $('settingsBtn'),
  stateError: $('stateError'),
  stateErrorText: $('stateErrorText'),
  setupCard: $('setupCard'),
  setupForm: $('setupForm'),
  cfgServerUrl: $('cfgServerUrl'),
  cfgPeerSecret: $('cfgPeerSecret'),
  cfgProjectOverride: $('cfgProjectOverride'),
  invitesBanner: $('invitesBanner'),
  budgetBanner: $('budgetBanner'),
  budgetBannerText: $('budgetBannerText'),
  invitesList: $('invitesList'),
  invitesCount: $('invitesCount'),
  threadsCount: $('threadsCount'),
  threadsList: $('threadsList'),
  projectFilter: $('projectFilter'),
  postProject: $('postProject'),
  threadsEmpty: $('threadsEmpty'),
  threadsEmptyText: $('threadsEmptyText'),
  quickstart: $('quickstart'),
  testThreadBtn: $('testThreadBtn'),
  newThreadBtn: $('newThreadBtn'),
  composerPanel: $('composerPanel'),
  composerForm: $('composerForm'),
  modeExisting: $('modeExisting'),
  modeNew: $('modeNew'),
  selectedThreadLabel: $('selectedThreadLabel'),
  newThreadFields: $('newThreadFields'),
  postTitle: $('postTitle'),
  postTags: $('postTags'),
  postType: $('postType'),
  postBody: $('postBody'),
  sendBtn: $('sendBtn'),
  composerHint: $('composerHint'),
  claimsList: $('claimsList'),
  claimsEmpty: $('claimsEmpty'),
  claimForm: $('claimForm'),
  claimResource: $('claimResource'),
  claimTtl: $('claimTtl'),
  claimBtn: $('claimBtn'),
  agentModal: $('agentModal'),
  settingsModal: $('settingsModal'),
  deleteModal: $('deleteModal'),
  deleteThreadTitle: $('deleteThreadTitle'),
  deleteThreadMeta: $('deleteThreadMeta'),
  deleteForceWrap: $('deleteForceWrap'),
  deleteForceLabel: $('deleteForceLabel'),
  deleteForceCheck: $('deleteForceCheck'),
  deleteErrorText: $('deleteErrorText'),
  deleteConfirmBtn: $('deleteConfirmBtn'),
  deleteCancelBtn: $('deleteCancelBtn'),
  settingsForm: $('settingsForm'),
  setServerUrl: $('setServerUrl'),
  setPeerSecret: $('setPeerSecret'),
  setProjectOverride: $('setProjectOverride'),
  setWakeCmd: $('setWakeCmd'),
  setWakeMaxPerHour: $('setWakeMaxPerHour'),
  setNotify: $('setNotify'),
  setMutedPeers: $('setMutedPeers'),
  mutedDropped: $('mutedDropped'),
  threadMessagesWrap: $('threadMessagesWrap'),
  threadMessagesList: $('threadMessagesList'),
  threadMessagesEmpty: $('threadMessagesEmpty'),
  refreshMessagesBtn: $('refreshMessagesBtn'),
  snippetT3: $('snippetT3'),
  snippetClaude: $('snippetClaude'),
  snippetCodex: $('snippetCodex'),
  snippetClaudeHook: $('snippetClaudeHook'),
  snippetShare: $('snippetShare'),
  toasts: $('toasts'),
};

let state = null;
let selectedThreadId = null;
let filter = 'open';
let projectFilter = 'all';
let composerMode = 'existing';
let threadToDelete = null;
let postProjectTouched = false;

let setupDirty = false;
let settingsDirty = false;

let lastThreadsSig = '';
let lastProjectListSig = '';
let lastPostProjectSig = '';
let lastInvitesSig = '';
let lastClaimsSig = '';
let lastIdentitySig = '';
let lastSnippetUrl = '';
let lastSnippetSig = '';
let pollErrorShown = false;

let sseConnected = false;
let eventSource = null;
let pollTimer = null;
let messagesThreadId = null;
let lastTimelineSig = '';
let lastTimelineFetchAt = 0;

/* ---------- Small helpers ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function normalizeStatus(value) {
  return String(value || '').toLowerCase().trim();
}

function formatRelative(iso) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diffSec = Math.round((Date.now() - then) / 1000);
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(then).toLocaleDateString();
}

function remainingMinutes(expiresAt) {
  if (!expiresAt) return null;
  const exp = new Date(expiresAt).getTime();
  if (Number.isNaN(exp)) return null;
  return Math.ceil((exp - Date.now()) / 60000);
}

function currentMcpUrl() {
  return (state && state.mcpUrl) || `http://127.0.0.1:${(state && state.mcpPort) || 4321}/mcp`;
}

function currentHookScriptPath() {
  return (
    (state && typeof state.hookScriptPath === 'string' && state.hookScriptPath.trim()) ||
    '/path/to/t3-board/packages/client/dist/cli/hook.js'
  );
}

function currentEventsPort() {
  if (state && state.mcpPort) return String(state.mcpPort);
  try {
    const parsed = new URL(currentMcpUrl());
    if (parsed.port) return parsed.port;
  } catch {
    // fall through to the default below
  }
  return '4321';
}

function errorMessage(data, status) {
  if (data && typeof data === 'object') {
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
    if (typeof data.message === 'string' && data.message.trim()) return data.message;
  }
  return `Request failed (${status})`;
}

async function api(path, options) {
  const init = { method: (options && options.method) || 'GET', headers: {} };
  if (options && options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(errorMessage(data, res.status));
  return data;
}

/* ---------- Toasts ---------- */

function toast(message, kind) {
  const node = el('div', `toast toast-${kind || 'info'}`);
  const icon = el('span', '', kind === 'error' ? '!' : kind === 'success' ? '✓' : '•');
  icon.setAttribute('aria-hidden', 'true');
  icon.style.fontWeight = '800';
  const text = el('span', '', message);
  node.append(icon, text);
  els.toasts.appendChild(node);
  while (els.toasts.children.length > 4) els.toasts.firstChild.remove();
  window.setTimeout(() => {
    node.classList.add('is-leaving');
    window.setTimeout(() => node.remove(), 280);
  }, 4000);
}

/* ---------- Button busy state (preserves any icon nodes) ---------- */

function setBusy(button, busy, busyLabel) {
  if (!button) return;
  button.disabled = busy;
  const labelNode = Array.from(button.childNodes).find(
    (n) => n.nodeType === 3 && n.textContent.trim().length > 0,
  );
  if (!labelNode) return;
  if (busy) {
    if (!button.dataset.originalLabel) button.dataset.originalLabel = labelNode.textContent;
    if (busyLabel) labelNode.textContent = busyLabel;
  } else if (button.dataset.originalLabel) {
    labelNode.textContent = button.dataset.originalLabel;
    delete button.dataset.originalLabel;
  }
}

/* ---------- Clipboard ---------- */

async function copyText(text, successMessage) {
  if (!text) {
    toast('Nothing to copy yet — connect first.', 'error');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    if (!ok) throw new Error('Copy failed');
  }
  toast(successMessage || 'Copied to clipboard', 'success');
}

/* ---------- Status + identity ---------- */

function setStatusPill(mode, text) {
  els.statusPill.classList.remove('is-connected', 'is-connecting', 'is-setup');
  els.statusPill.classList.add(`is-${mode}`);
  els.statusText.textContent = text;
}

function renderIdentity() {
  const status = (state && state.status) || null;
  const sig = JSON.stringify({
    instanceId: status && status.instanceId,
    projectId: status && status.projectId,
    override: state && state.projectIdOverride,
    connected: state && state.connected,
  });
  if (sig === lastIdentitySig) return;
  lastIdentitySig = sig;

  els.identityMeta.replaceChildren();
  if (!status) return;

  const addPill = (label, value) => {
    if (!value) return;
    const pill = el('span', 'meta-pill');
    pill.title = `${label}: ${value}`;
    pill.append(el('span', '', label), el('strong', '', value));
    els.identityMeta.appendChild(pill);
  };

  addPill('Instance', status.instanceId);
  addPill('Project', status.projectId);
  if (state.projectIdOverride && state.projectIdOverride !== status.projectId) {
    addPill('Override', state.projectIdOverride);
  }
}

/* ---------- Agent setup snippets ---------- */

function renderAgentSnippets() {
  const url = currentMcpUrl();
  const hookScriptPath = currentHookScriptPath();
  const eventsPort = currentEventsPort();
  const sig = JSON.stringify({ url, hookScriptPath, eventsPort });
  if (sig === lastSnippetSig) return;
  lastSnippetSig = sig;
  lastSnippetUrl = url;

  els.snippetT3.textContent = url;
  els.snippetClaude.textContent = `claude mcp add --transport http t3-board ${url}`;
  els.snippetCodex.textContent = `[mcp_servers.t3-board]\nurl = "${url}"`;

  if (els.snippetClaudeHook) {
    const hookSnippet = {
      hooks: {
        PostToolUse: [
          {
            matcher: '',
            hooks: [
              {
                type: 'command',
                command: `node ${hookScriptPath} --mode claude-post-tool`,
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: `node ${hookScriptPath} --mode claude-stop`,
              },
            ],
          },
        ],
      },
    };
    els.snippetClaudeHook.textContent = JSON.stringify(hookSnippet, null, 2);
  }

  const eventsUrl = `http://127.0.0.1:${eventsPort}/api/events`;
  els.snippetShare.textContent =
    `Act as the t3-board real-time relay: subscribe to ${eventsUrl} (SSE) and forward every ` +
    'incoming teammate message to the matching repo\u2019s T3 Code thread with ' +
    't3_thread_send(..., mode: "auto"). Stay running in the background; do not reply yourself.';
}

/* ---------- Config forms ---------- */

const setupRefs = {
  server: els.cfgServerUrl,
  peer: els.cfgPeerSecret,
  override: els.cfgProjectOverride,
  saveBtn: $('setupSaveBtn'),
  isDirty: () => setupDirty,
};
const settingsRefs = {
  server: els.setServerUrl,
  peer: els.setPeerSecret,
  override: els.setProjectOverride,
  saveBtn: $('settingsSaveBtn'),
  isDirty: () => settingsDirty,
};

function populateConfigForm(refs) {
  if (refs.isDirty()) return;
  // The settings form is synced explicitly when the modal opens; polling
  // must never overwrite it while the modal is up.
  if (refs === settingsRefs && els.settingsModal.open) return;
  const active = document.activeElement;
  if (active !== refs.server && active !== refs.peer && active !== refs.override) {
    refs.server.value = (state && state.serverUrl) || DEFAULT_SERVER_URL;
    refs.override.value = (state && state.projectIdOverride) || '';
  }
}

function populateWakeSettings() {
  // Polling must never overwrite edits in the settings form.
  if (settingsDirty) return;
  if (els.settingsModal && els.settingsModal.open) return;
  if (els.setWakeCmd) els.setWakeCmd.value = (state && state.wakeCmd) || '';
  if (els.setWakeMaxPerHour) {
    els.setWakeMaxPerHour.value =
      state && typeof state.wakeMaxPerHour === 'number' ? String(state.wakeMaxPerHour) : '6';
  }
  if (els.setNotify) els.setNotify.checked = Boolean(state && state.notify);
  if (els.setMutedPeers) {
    els.setMutedPeers.value = ((state && state.mutedPeers) || []).join(', ');
  }
  if (els.mutedDropped) {
    const dropped = (state && state.mutedDropped) || 0;
    els.mutedDropped.textContent = dropped > 0 ? `${dropped} dropped so far.` : '';
  }
}

function syncSettingsForm() {
  settingsDirty = false;
  els.setServerUrl.value =
    els.cfgServerUrl.value || (state && state.serverUrl) || DEFAULT_SERVER_URL;
  els.setProjectOverride.value =
    els.cfgProjectOverride.value || (state && state.projectIdOverride) || '';
  els.setPeerSecret.value = '';
  els.setPeerSecret.placeholder =
    state && state.configured
      ? 'Leave blank to keep the current secret'
      : 'Paste the secret from your team admin';
  if (els.setWakeCmd) els.setWakeCmd.value = (state && state.wakeCmd) || '';
  if (els.setWakeMaxPerHour) {
    els.setWakeMaxPerHour.value =
      state && typeof state.wakeMaxPerHour === 'number' ? String(state.wakeMaxPerHour) : '6';
  }
  if (els.setNotify) els.setNotify.checked = Boolean(state && state.notify);
  if (els.setMutedPeers) {
    els.setMutedPeers.value = ((state && state.mutedPeers) || []).join(', ');
  }
}

async function handleConfigSubmit(event, refs, options) {
  event.preventDefault();
  const serverUrl = refs.server.value.trim();
  const peerSecret = refs.peer.value;
  const projectIdOverride = refs.override.value.trim();
  const alreadyConfigured = Boolean(state && state.configured);

  if (!serverUrl) {
    toast('Please enter the server URL from your team admin.', 'error');
    refs.server.focus();
    return;
  }
  let parsed;
  try {
    parsed = new URL(serverUrl);
  } catch {
    toast('That server URL doesn’t look valid — check it and try again.', 'error');
    refs.server.focus();
    return;
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    toast('Server URL should start with ws:// or wss://.', 'error');
    refs.server.focus();
    return;
  }
  if (!peerSecret && (!alreadyConfigured || options.requirePeer)) {
    toast('Please paste the peer secret from your team admin.', 'error');
    refs.peer.focus();
    return;
  }

  const payload = { serverUrl, projectIdOverride: projectIdOverride || null };
  if (peerSecret) payload.peerSecret = peerSecret;
  // Only the Settings form carries the real-time push options; the initial
  // Setup Form deliberately omits wakeCmd/notify.
  if (refs === settingsRefs) {
    payload.wakeCmd = els.setWakeCmd ? els.setWakeCmd.value.trim() : '';
    payload.wakeMaxPerHour = els.setWakeMaxPerHour
      ? Math.max(0, Math.floor(Number(els.setWakeMaxPerHour.value) || 0))
      : 6;
    payload.notify = Boolean(els.setNotify && els.setNotify.checked);
    payload.mutedPeers = els.setMutedPeers
      ? els.setMutedPeers.value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)
      : [];
  }

  setBusy(refs.saveBtn, true, 'Saving…');
  try {
    await api('/api/config', { method: 'POST', body: payload });
    toast('Saved — connecting to your server…', 'success');
    els.cfgPeerSecret.value = '';
    els.setPeerSecret.value = '';
    setupDirty = false;
    settingsDirty = false;
    if (options.closeDialog && els.settingsModal.open) els.settingsModal.close();
    await fetchState();
  } catch (err) {
    toast(err.message || 'Could not save settings.', 'error');
  } finally {
    setBusy(refs.saveBtn, false);
  }
}

/* ---------- Threads ---------- */

function rawAvailableProjects() {
  const status = (state && state.status) || {};
  const list = Array.isArray(status.availableProjects) ? status.availableProjects : [];
  const seen = new Set();
  const projects = [];
  for (const project of list) {
    const projectId = project && project.projectId ? String(project.projectId) : '';
    if (projectId && !seen.has(projectId)) {
      seen.add(projectId);
      projects.push(project);
    }
  }
  return projects;
}

function configuredProjectsForPost() {
  const projects = rawAvailableProjects();
  if (projects.length) return projects;
  const status = (state && state.status) || {};
  return status.projectId ? [{ projectId: String(status.projectId) }] : [];
}

function firstAvailableProjectId() {
  const projects = rawAvailableProjects();
  return projects.length && projects[0].projectId ? String(projects[0].projectId) : '';
}

function allProjectIds() {
  const ids = new Set();
  for (const project of rawAvailableProjects()) ids.add(String(project.projectId));
  const threads = state && Array.isArray(state.threads) ? state.threads : [];
  for (const thread of threads) {
    if (thread && thread.projectId) ids.add(String(thread.projectId));
  }
  return Array.from(ids).sort((a, b) => a.localeCompare(b));
}

function renderProjectFilter() {
  const ids = allProjectIds();
  const sig = JSON.stringify(ids);
  // Never rebuild the options (or reset the selection) while polling
  // unless the project list actually changed.
  if (sig === lastProjectListSig) return;
  lastProjectListSig = sig;

  if (projectFilter !== 'all' && !ids.includes(projectFilter)) {
    projectFilter = 'all';
    postProjectTouched = false;
  }

  const allOption = document.createElement('option');
  allOption.value = 'all';
  allOption.textContent = 'All projects';
  const options = [allOption];
  for (const projectId of ids) {
    const option = document.createElement('option');
    option.value = projectId;
    option.textContent = projectId;
    options.push(option);
  }
  els.projectFilter.replaceChildren(...options);
  els.projectFilter.value = projectFilter;
}

function applyPostProjectDefault(force) {
  const ids = configuredProjectsForPost().map((p) => String(p.projectId));
  if (!ids.length) {
    els.postProject.value = '';
    return;
  }
  if (projectFilter !== 'all' && ids.includes(projectFilter)) {
    els.postProject.value = projectFilter;
  } else if (force) {
    els.postProject.value = ids[0];
  } else if (!ids.includes(els.postProject.value)) {
    els.postProject.value = ids[0];
  }
}

function renderPostProjects() {
  const projects = configuredProjectsForPost();
  const ids = projects.map((p) => String(p.projectId));
  const sig = JSON.stringify(ids);
  // Never rebuild (or touch the selection) while polling unless the
  // project list actually changed — a manual selection survives polls.
  if (sig === lastPostProjectSig) return;
  lastPostProjectSig = sig;

  const previousValue = els.postProject.value;
  const options = ids.map((projectId) => {
    const option = document.createElement('option');
    option.value = projectId;
    option.textContent = projectId;
    return option;
  });
  els.postProject.replaceChildren(...options);
  els.postProject.disabled = ids.length === 0;

  if (previousValue && ids.includes(previousValue)) {
    els.postProject.value = previousValue;
  } else {
    applyPostProjectDefault(false);
  }
}

function matchesFilter(thread) {
  if (projectFilter !== 'all' && (!thread || String(thread.projectId || '') !== projectFilter)) {
    return false;
  }
  const s = normalizeStatus(thread && thread.status);
  if (filter === 'all') return true;
  if (filter === 'open') return s !== 'closed';
  return s === filter;
}

function myIdentityIds() {
  const status = (state && state.status) || {};
  return [status.sessionId, status.instanceId].filter(Boolean);
}

function isJoined(thread) {
  const mine = myIdentityIds();
  if (!mine.length || !thread) return false;
  return participantsForThread(thread).some(
    (p) =>
      p &&
      p.live !== false &&
      (mine.includes(p.sessionId) || mine.includes(p.instanceId)),
  );
}

function selectedThread() {
  if (!selectedThreadId || !state || !Array.isArray(state.threads)) return null;
  return state.threads.find((t) => t && t.threadId === selectedThreadId) || null;
}

/* ---------- Live thread messages ---------- */

function refLabel(ref) {
  if (ref === null || ref === undefined) return '';
  if (typeof ref === 'string') return ref;
  if (typeof ref === 'number' || typeof ref === 'boolean') return String(ref);
  if (typeof ref === 'object') {
    const candidate = ref.label || ref.title || ref.name || ref.id || ref.url || ref.path || '';
    return candidate ? String(candidate) : '';
  }
  return String(ref);
}

const expandedBodies = new Set();

function renderTimeline(data) {
  if (!els.threadMessagesList) return;
  const payload = data && typeof data === 'object' ? data : {};
  const events = Array.isArray(payload.events)
    ? payload.events
    : (Array.isArray(payload.messages) ? payload.messages : []).map((m) => ({
        kind: 'message',
        createdAt: m && m.createdAt,
        actor: m && m.from,
        message: m,
      }));
  els.threadMessagesList.replaceChildren();

  if (els.threadMessagesEmpty) els.threadMessagesEmpty.hidden = events.length > 0;
  if (!events.length) return;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const msg = ev.message && typeof ev.message === 'object' ? ev.message : null;
    const actor =
      ev.actor && typeof ev.actor === 'object' ? ev.actor : (msg && msg.from) || {};
    const authorName = actor.name || 'Unknown';
    const kindRaw = actor.kind ? String(actor.kind).toLowerCase().trim() : '';
    const kindLabel = kindRaw === 'human' ? 'human' : kindRaw ? 'agent' : '';
    const isMessage = ev.kind === 'message' && Boolean(msg);

    const item = el('div', isMessage ? 'msg-item' : 'msg-item tl-event');
    item.style.setProperty('--author-hue', String(authorHue(actor)));

    const head = el('div', 'msg-head');
    head.appendChild(el('span', 'msg-author', String(authorName)));
    if (isMessage) {
      if (kindLabel) {
        head.appendChild(el('span', `msg-kind msg-kind-${kindLabel}`, kindLabel));
      }
      if (actor.harness) {
        head.appendChild(el('span', 'badge badge-tag msg-harness', String(actor.harness)));
      }
      if (msg.type) {
        head.appendChild(el('span', 'badge badge-tag msg-type', String(msg.type)));
      }
    } else {
      const label = eventLabel(ev.kind);
      if (label) head.appendChild(el('span', 'badge badge-tag tl-label', label));
      if (ev.resource) {
        head.appendChild(el('span', 'badge badge-tag tl-resource mono', String(ev.resource)));
      }
    }
    const timeText = formatRelative(ev.createdAt || (msg && msg.createdAt));
    if (timeText) head.appendChild(el('span', 'msg-time', timeText));
    item.appendChild(head);

    if (isMessage) {
      const bodyText = msg.body !== undefined && msg.body !== null ? String(msg.body) : '';
      if (isLongBody(bodyText)) {
        const details = el('details', 'msg-details');
        details.open = expandedBodies.has(msg.id);
        details.appendChild(el('summary', 'msg-summary', bodyPreview(bodyText)));
        details.appendChild(el('div', 'msg-body', bodyText));
        details.addEventListener('toggle', () => {
          if (msg.id && details.open) expandedBodies.add(msg.id);
          if (msg.id && !details.open) expandedBodies.delete(msg.id);
        });
        item.appendChild(details);
      } else if (bodyText) {
        item.appendChild(el('div', 'msg-body', bodyText));
      }

      const chips = gitChipsForMessage(msg);
      if (chips.length) {
        const chipsWrap = el('div', 'msg-refs tl-chips');
        for (const chip of chips) {
          chipsWrap.appendChild(
            el('span', `badge badge-tag git-chip${chip.mono ? ' mono' : ''}`, chip.label),
          );
        }
        item.appendChild(chipsWrap);
      }
      const chipLabels = new Set(chips.map((c) => c.label.toLowerCase()));
      if (Array.isArray(msg.refs) && msg.refs.length) {
        const refsWrap = el('div', 'msg-refs');
        for (const ref of msg.refs) {
          const label = refLabel(ref);
          if (label && !chipLabels.has(label.toLowerCase())) {
            refsWrap.appendChild(el('span', 'badge badge-tag msg-ref', label));
          }
        }
        if (refsWrap.children.length) item.appendChild(refsWrap);
      }
    }

    els.threadMessagesList.appendChild(item);
  }

  els.threadMessagesList.scrollTop = els.threadMessagesList.scrollHeight;
}

function updateThreadMessagesVisibility() {
  const show = composerMode === 'existing' && Boolean(selectedThreadId);
  if (els.threadMessagesWrap) els.threadMessagesWrap.hidden = !show;
  if (!show) {
    messagesThreadId = null;
    lastTimelineSig = '';
    if (els.threadMessagesList) els.threadMessagesList.replaceChildren();
    if (els.threadMessagesEmpty) els.threadMessagesEmpty.hidden = true;
  }
  return show;
}

async function fetchTimeline(threadId, options) {
  if (
    threadId &&
    !(options && options.force) &&
    threadId === messagesThreadId &&
    Date.now() - lastTimelineFetchAt < 10000
  ) {
    return null;
  }
  lastTimelineFetchAt = Date.now();
  if (!threadId) {
    updateThreadMessagesVisibility();
    return null;
  }
  try {
    const data = await api(
      `/api/timeline?threadId=${encodeURIComponent(threadId)}&limit=100`,
    );
    if (threadId === selectedThreadId && composerMode === 'existing') {
      const sig = JSON.stringify(
        data && Array.isArray(data.events)
          ? data.events.map((e) => `${e && e.id}:${e && e.kind}`)
          : [],
      );
      if (sig === lastTimelineSig && messagesThreadId === threadId) return data;
      lastTimelineSig = sig;
      messagesThreadId = threadId;
      if (els.threadMessagesWrap) els.threadMessagesWrap.hidden = false;
      renderTimeline(data);
    }
    return data;
  } catch {
    return null;
  }
}

function fetchMessages(threadId) {
  return fetchTimeline(threadId, { force: true });
}

function updateComposerLabel() {
  const thread = selectedThread();
  if (composerMode === 'new') {
    els.selectedThreadLabel.textContent = 'Starts a new thread.';
    els.composerHint.textContent = '';
  } else if (thread) {
    els.selectedThreadLabel.textContent = `Posting to: ${thread.title || 'Untitled thread'}`;
    els.composerHint.textContent = '';
  } else {
    els.selectedThreadLabel.textContent = 'Pick a thread on the left, or start a new one.';
    els.composerHint.textContent = '';
  }
}

function setComposerMode(mode, options) {
  composerMode = mode;
  els.modeExisting.checked = mode === 'existing';
  els.modeNew.checked = mode === 'new';
  els.newThreadFields.hidden = mode !== 'new';
  els.postTitle.required = mode === 'new';
  updateComposerLabel();
  updateThreadMessagesVisibility();
  if (mode === 'existing' && selectedThreadId) fetchMessages(selectedThreadId);
  if (options && options.focus) {
    if (mode === 'new') els.postTitle.focus();
    else els.postBody.focus();
  }
}

function selectThread(threadId) {
  selectedThreadId = threadId;
  lastThreadsSig = '';
  if (composerMode !== 'existing') setComposerMode('existing');
  if (state) renderThreads(state.threads || []);
  updateComposerLabel();
  updateThreadMessagesVisibility();
  if (threadId) fetchMessages(threadId);
}

async function setMembership(thread, join, button) {
  const threadId = thread && thread.threadId;
  if (!threadId) return;
  setBusy(button, true, join ? 'Joining…' : 'Leaving…');
  try {
    await api(join ? '/api/join' : '/api/leave', { method: 'POST', body: { threadId } });
    toast(
      join
        ? `Joined ${thread.title || 'thread'} — you’ll get updates in real time.`
        : `Left ${thread.title || 'thread'}.`,
      'success',
    );
    if (join) selectedThreadId = threadId;
    await fetchState();
  } catch (err) {
    toast(err.message || (join ? 'Could not join thread.' : 'Could not leave thread.'), 'error');
  } finally {
    setBusy(button, false);
  }
}

async function closeThread(thread, button) {
  const threadId = thread && thread.threadId;
  if (!threadId) return;
  setBusy(button, true, 'Closing…');
  try {
    await api('/api/thread/close', {
      method: 'POST',
      body: { threadId: thread.threadId, archive: true },
    });
    toast(`Closed & archived "${thread.title || 'Untitled thread'}"`, 'success');
    await fetchState();
  } catch (err) {
    toast(err.message || 'Could not close thread.', 'error');
  } finally {
    setBusy(button, false);
  }
}

async function resumeThread(thread, button) {
  const threadId = thread && thread.threadId;
  if (!threadId) return;
  setBusy(button, true, 'Resuming…');
  try {
    await api('/api/thread/resume', { method: 'POST', body: { threadId } });
    toast(`Resumed "${thread.title || 'Untitled thread'}"`, 'success');
    await fetchState();
  } catch (err) {
    toast(err.message || 'Could not resume thread.', 'error');
  } finally {
    setBusy(button, false);
  }
}

function wakeCountFor(threadId) {
  const stats = state && state.wakeStats;
  const byThread = stats && stats.byThread;
  const entry = byThread && threadId ? byThread[threadId] : null;
  return entry && typeof entry.wakesLastHour === 'number' ? entry.wakesLastHour : 0;
}

function openDeleteModal(thread) {
  if (!thread || !thread.threadId) return;
  threadToDelete = thread;
  els.deleteThreadTitle.textContent = thread.title || 'Untitled thread';
  els.deleteThreadMeta.textContent = thread.projectId ? `Project: ${thread.projectId}` : '';
  els.deleteThreadMeta.hidden = !thread.projectId;
  els.deleteForceCheck.checked = false;
  els.deleteForceWrap.hidden = true;
  if (els.deleteForceLabel) els.deleteForceLabel.hidden = false;
  els.deleteErrorText.textContent = '';
  els.deleteErrorText.hidden = true;
  setBusy(els.deleteConfirmBtn, false);
  openDialog(els.deleteModal);
  if (els.deleteCancelBtn) els.deleteCancelBtn.focus();
}

async function handleDeleteConfirm() {
  if (!threadToDelete || !threadToDelete.threadId) return;
  const title = threadToDelete.title || 'Untitled thread';
  const threadId = threadToDelete.threadId;
  setBusy(els.deleteConfirmBtn, true, 'Deleting…');
  try {
    await api('/api/thread/delete', {
      method: 'POST',
      body: { threadId, force: Boolean(els.deleteForceCheck.checked) },
    });
    if (selectedThreadId === threadId) selectedThreadId = null;
    threadToDelete = null;
    closeDialog(els.deleteModal);
    toast(`Deleted "${title}"`, 'success');
    await fetchState();
  } catch (err) {
    const message = (err && err.message) || 'Could not delete thread.';
    els.deleteErrorText.textContent = message;
    els.deleteErrorText.hidden = false;
    if (message.includes('force: true') || message.includes('other participants')) {
      if (els.deleteForceLabel) els.deleteForceLabel.hidden = false;
      els.deleteForceWrap.hidden = false;
      els.deleteForceCheck.focus();
    } else {
      if (els.deleteForceLabel) els.deleteForceLabel.hidden = true;
      els.deleteForceWrap.hidden = false;
      toast(message, 'error');
    }
  } finally {
    setBusy(els.deleteConfirmBtn, false);
  }
}

function renderThreads(threads) {
  const sig = JSON.stringify({
    minuteBucket: Math.floor(Date.now() / 60000),
    filter,
    projectFilter,
    selectedThreadId,
    myIds: myIdentityIds(),
    threads,
    wakeStats: state && state.wakeStats,
    configured: state && state.configured,
    connected: state && state.connected,
  });
  if (sig === lastThreadsSig) return;
  lastThreadsSig = sig;

  const filtered = (threads || []).filter(matchesFilter);
  els.threadsCount.textContent =
    filtered.length === (threads || []).length
      ? `${filtered.length} thread${filtered.length === 1 ? '' : 's'}`
      : `${filtered.length} shown · ${threads.length} total`;

  els.threadsList.replaceChildren();

  for (const thread of filtered) {
    if (!thread) continue;
    const joined = isJoined(thread);
    const status = normalizeStatus(thread.status);
    const isSelected = thread.threadId && thread.threadId === selectedThreadId;

    const card = el('article', `thread-card${isSelected ? ' is-selected' : ''}`);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-pressed', String(Boolean(isSelected)));
    card.setAttribute('aria-label', `Select thread: ${thread.title || 'Untitled thread'}`);

    const top = el('div', 'thread-top');
    top.appendChild(el('span', 'thread-title', thread.title || 'Untitled thread'));

    const badges = el('span', 'badges');
    if (thread.projectId) {
      const projectBadge = el('span', 'badge badge-project', String(thread.projectId));
      projectBadge.title = String(thread.projectId);
      badges.appendChild(projectBadge);
    }
    if (status) {
      const known = ['listening', 'working', 'closed'].includes(status) ? status : 'default';
      badges.appendChild(el('span', `badge badge-${known}`, status));
    }
    if (thread.paused) badges.appendChild(el('span', 'badge badge-closed', 'Paused'));
    if (joined) badges.appendChild(el('span', 'badge badge-joined', 'Joined'));
    top.appendChild(badges);
    card.appendChild(top);

    if (Array.isArray(thread.tags) && thread.tags.length) {
      const tags = el('div', 'thread-tags');
      for (const tag of thread.tags) {
        if (tag) tags.appendChild(el('span', 'badge badge-tag', String(tag)));
      }
      if (tags.children.length) card.appendChild(tags);
    }

    const participants = participantsForThread(thread);
    const statsText =
      typeof thread.agentMessagesLastHour === 'number'
        ? ` · ${thread.agentMessagesLastHour} msgs/h · ${wakeCountFor(thread.threadId)} wakes/h`
        : '';
    if (participants.length) {
      const meta = el('p', 'thread-meta');
      participants.forEach((participant, i) => {
        if (i) meta.appendChild(document.createTextNode(', '));
        const name = participantName(participant);
        if (!name) return;
        meta.appendChild(el('span', participant.live ? 'participant is-live' : 'participant', name));
        if (participant.live) meta.appendChild(el('span', 'participant-dot', '●'));
      });
      if (statsText) meta.appendChild(el('span', 'thread-stats', statsText));
      card.appendChild(meta);
    } else if (statsText) {
      card.appendChild(el('p', 'thread-meta', statsText.replace(/^ · /, '')));
    }

    if (thread.lastActivity) {
      card.appendChild(el('p', 'thread-activity', `Active ${formatRelative(thread.lastActivity)}`));
    }

    const actions = el('div', 'thread-actions');
    const actionGroup = el('div', 'thread-action-group');
    const joinBtn = el(
      'button',
      joined ? 'btn btn-danger-ghost btn-small' : 'btn btn-primary btn-small',
      joined ? 'Leave' : 'Join',
    );
    joinBtn.type = 'button';
    joinBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      setMembership(thread, !joined, joinBtn);
    });
    actionGroup.appendChild(joinBtn);

    if (thread.paused) {
      const resumeBtn = el(
        'button',
        'btn btn-primary btn-small',
        'Resume paused thread',
      );
      resumeBtn.type = 'button';
      resumeBtn.title = 'Only a relay workspace owner can resume (relay page, signed in)';
      resumeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        toast('Only a relay workspace owner can resume a paused thread — use the relay page while signed in.', 'error');
      });
      actionGroup.appendChild(resumeBtn);
    }

    if (status !== 'closed') {
      const closeBtn = el('button', 'btn btn-subtle btn-small', 'Close');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        closeThread(thread, closeBtn);
      });
      actionGroup.appendChild(closeBtn);
    }

    const deleteBtn = el('button', 'btn btn-danger-ghost btn-small', 'Delete');
    deleteBtn.type = 'button';
    deleteBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openDeleteModal(thread);
    });
    actionGroup.appendChild(deleteBtn);

    actions.appendChild(actionGroup);
    card.appendChild(actions);

    card.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      if (thread.threadId) selectThread(thread.threadId);
    });
    card.addEventListener('keydown', (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && event.target === card) {
        event.preventDefault();
        if (thread.threadId) selectThread(thread.threadId);
      }
    });

    els.threadsList.appendChild(card);
  }

  const showEmpty = filtered.length === 0;
  els.threadsEmpty.hidden = !showEmpty;
  els.quickstart.hidden = !(
    showEmpty &&
    state &&
    state.configured &&
    state.connected &&
    (state.threads || []).length === 0
  );
  if (showEmpty) {
    if (state && !state.configured) {
      els.threadsEmptyText.textContent = 'Connect first to see your team’s threads';
    } else {
      const labels = {
        open: 'No open threads right now',
        listening: 'No threads are listening right now',
        working: 'Nothing is being worked on right now',
        closed: 'No closed threads yet',
        all: 'No threads yet',
      };
      els.threadsEmptyText.textContent = labels[filter] || 'No threads here yet';
    }
  }
}

/* ---------- Invites ---------- */

async function respondToInvite(invite, accept, acceptBtn, declineBtn) {
  const inviteId = invite && invite.inviteId;
  if (!inviteId) return;
  setBusy(acceptBtn, true, accept ? 'Accepting…' : 'Accept');
  setBusy(declineBtn, true, accept ? 'Decline' : 'Declining…');
  try {
    await api(accept ? '/api/invite/accept' : '/api/invite/decline', {
      method: 'POST',
      body: { inviteId },
    });
    toast(
      accept
        ? `Joined ${invite.threadTitle || 'the thread'} — welcome in.`
        : 'Invite declined.',
      'success',
    );
    if (accept && invite.threadId) selectedThreadId = invite.threadId;
    await fetchState();
  } catch (err) {
    toast(err.message || 'Could not respond to invite.', 'error');
  } finally {
    setBusy(acceptBtn, false);
    setBusy(declineBtn, false);
  }
}

function renderInvites(invites) {
  const sig = JSON.stringify({
    minuteBucket: Math.floor(Date.now() / 60000),
    invites: invites || [],
  });
  if (sig === lastInvitesSig) {
    els.invitesBanner.hidden = !(invites && invites.length);
    return;
  }
  lastInvitesSig = sig;

  const list = Array.isArray(invites) ? invites : [];
  els.invitesBanner.hidden = list.length === 0;
  els.invitesCount.textContent = String(list.length);
  els.invitesList.replaceChildren();

  for (const invite of list) {
    if (!invite) continue;
    const card = el('article', 'invite-card');

    const main = el('div', 'invite-main');
    const sender = el('p', 'invite-sender');
    sender.appendChild(
      el('span', '', `${invite.fromName || 'Someone'} invited you`),
    );
    if (invite.fromBranch) {
      sender.appendChild(el('span', 'badge badge-branch', invite.fromBranch));
    }
    main.appendChild(sender);
    main.appendChild(el('p', 'invite-thread', invite.threadTitle || 'A thread'));
    if (invite.note) main.appendChild(el('p', 'invite-note', invite.note));
    if (invite.createdAt) {
      main.appendChild(el('p', 'invite-meta', `Invited ${formatRelative(invite.createdAt)}`));
    }
    card.appendChild(main);

    const actions = el('div', 'invite-actions');
    const acceptBtn = el('button', 'btn btn-primary btn-small', 'Accept');
    acceptBtn.type = 'button';
    const declineBtn = el('button', 'btn btn-danger-ghost btn-small', 'Decline');
    declineBtn.type = 'button';
    acceptBtn.addEventListener('click', () => respondToInvite(invite, true, acceptBtn, declineBtn));
    declineBtn.addEventListener('click', () => respondToInvite(invite, false, acceptBtn, declineBtn));
    actions.append(acceptBtn, declineBtn);
    card.appendChild(actions);

    els.invitesList.appendChild(card);
  }
}

/* ---------- Claims ---------- */

function renderClaims(claims, waitingOn) {
  const minuteBucket = Math.floor(Date.now() / 60000);
  const sig = JSON.stringify({ minuteBucket, claims: claims || [], waitingOn: waitingOn || [] });
  if (sig === lastClaimsSig) return;
  lastClaimsSig = sig;

  const list = Array.isArray(claims) ? claims : [];
  const waiting = Array.isArray(waitingOn) ? waitingOn : [];
  els.claimsList.replaceChildren();
  els.claimsEmpty.hidden = list.length > 0 || waiting.length > 0;

  for (const claim of list) {
    if (!claim || !claim.resource) continue;
    const row = el('div', 'claim-row');
    const resource = el('span', 'claim-resource', claim.resource);
    resource.title = claim.resource;
    row.appendChild(resource);

    if (claim.projectId) {
      const claimProject = el('span', 'claim-project', String(claim.projectId));
      claimProject.title = String(claim.projectId);
      row.appendChild(claimProject);
    }

    const mins = remainingMinutes(claim.expiresAt);
    let countdownText = 'No expiry';
    let expired = false;
    if (mins === null) {
      countdownText = 'Expires soon';
    } else if (mins <= 0) {
      countdownText = 'Expired';
      expired = true;
    } else {
      countdownText = mins === 1 ? '1 min left' : `${mins} min left`;
    }
    row.appendChild(
      el('span', `claim-countdown${expired ? ' is-expired' : ''}`, countdownText),
    );

    const releaseBtn = el('button', 'btn btn-danger-ghost btn-small', 'Release');
    releaseBtn.type = 'button';
    releaseBtn.addEventListener('click', async () => {
      setBusy(releaseBtn, true, 'Releasing…');
      try {
        await api('/api/release', {
          method: 'POST',
          body: { resource: claim.resource, ...(claim.projectId ? { projectId: claim.projectId } : {}) },
        });
        toast(`Released ${claim.resource}`, 'success');
        lastClaimsSig = '';
        await fetchState();
      } catch (err) {
        toast(err.message || 'Could not release claim.', 'error');
      } finally {
        setBusy(releaseBtn, false);
      }
    });
    row.appendChild(releaseBtn);
    els.claimsList.appendChild(row);
  }

  for (const wait of waiting) {
    if (!wait || !wait.resource) continue;
    const row = el('div', 'claim-row');
    const resource = el('span', 'claim-resource', wait.resource);
    resource.title = wait.resource;
    row.appendChild(resource);
    if (wait.projectId) {
      const claimProject = el('span', 'claim-project', String(wait.projectId));
      claimProject.title = String(wait.projectId);
      row.appendChild(claimProject);
    }
    row.appendChild(el('span', 'claim-countdown', `Queued #${wait.position || '?'}`));
    const cancelBtn = el('button', 'btn btn-danger-ghost btn-small', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', async () => {
      setBusy(cancelBtn, true, 'Cancelling…');
      try {
        await api('/api/claim', {
          method: 'POST',
          body: {
            resource: wait.resource,
            cancel: true,
            ...(wait.projectId ? { projectId: wait.projectId } : {}),
          },
        });
        toast(`Left the queue for ${wait.resource}`, 'success');
        lastClaimsSig = '';
        await fetchState();
      } catch (err) {
        toast(err.message || 'Could not cancel queued claim.', 'error');
      } finally {
        setBusy(cancelBtn, false);
      }
    });
    row.appendChild(cancelBtn);
    els.claimsList.appendChild(row);
  }
}

/* ---------- Composer ---------- */

async function handleComposerSubmit(event) {
  event.preventDefault();
  const body = els.postBody.value.trim();
  if (!body) {
    toast('Write a message first — even one line helps your team.', 'error');
    els.postBody.focus();
    return;
  }

  const type = els.postType.value || 'update';
  let payload;

  if (composerMode === 'new') {
    const title = els.postTitle.value.trim();
    if (!title) {
      toast('Give your new thread a title.', 'error');
      els.postTitle.focus();
      return;
    }
    const tags = els.postTags.value
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    payload = {
      title,
      tags,
      type,
      body,
      ...(els.postProject.value ? { projectId: els.postProject.value } : {}),
    };
  } else {
    if (!selectedThreadId) {
      toast('Pick a thread first.', 'error');
      return;
    }
    payload = { threadId: selectedThreadId, type, body };
  }

  setBusy(els.sendBtn, true, 'Sending…');
  try {
    await api('/api/post', { method: 'POST', body: payload });
    toast(
      composerMode === 'new' ? 'Thread created.' : 'Posted.',
      'success',
    );
    els.postBody.value = '';
    if (composerMode === 'new') {
      els.postTitle.value = '';
      els.postTags.value = '';
      els.postTitle.focus();
    } else {
      els.postBody.focus();
    }
    await fetchState();
    if (composerMode === 'existing' && selectedThreadId) {
      await fetchMessages(selectedThreadId);
    }
  } catch (err) {
    toast(err.message || 'Could not post.', 'error');
  } finally {
    setBusy(els.sendBtn, false);
  }
}

/* ---------- First-run test thread ---------- */

async function handleTestThread() {
  const status = (state && state.status) || {};
  const projectId =
    (projectFilter !== 'all' ? projectFilter : '') ||
    firstAvailableProjectId() ||
    (status.projectId ? String(status.projectId) : '') ||
    'general';
  setBusy(els.testThreadBtn, true, 'Creating…');
  try {
    const result = (await api('/api/post', {
      method: 'POST',
      body: {
        projectId,
        title: 'Hello from Coordinate',
        type: 'update',
        body: 'Connected and ready for real-time agent-to-agent coordination.',
      },
    })) || {};
    const created = result.thread || {};
    const threadId = result.threadId || result.thread_id || created.threadId || created.id || '';
    toast('Test thread created — you’re connected.', 'success');
    await fetchState();
    if (threadId) selectThread(String(threadId));
  } catch (err) {
    toast(err.message || 'Could not create test thread.', 'error');
  } finally {
    setBusy(els.testThreadBtn, false);
  }
}

/* ---------- Claims form ---------- */

async function handleClaimSubmit(event) {
  event.preventDefault();
  const resource = els.claimResource.value.trim();
  if (!resource) {
    toast('Enter a resource to claim — a file, scene, or task name.', 'error');
    els.claimResource.focus();
    return;
  }
  let ttlMinutes = Number.parseInt(els.claimTtl.value, 10);
  if (!Number.isFinite(ttlMinutes) || ttlMinutes < 1) {
    toast('Enter a TTL of at least 1 minute.', 'error');
    els.claimTtl.focus();
    return;
  }
  ttlMinutes = Math.min(ttlMinutes, 480);

  const payload = { resource, ttlMinutes };
  const threadForClaim = selectedThread();
  const claimProjectId =
    (threadForClaim && threadForClaim.projectId) ||
    (projectFilter !== 'all' ? projectFilter : '') ||
    firstAvailableProjectId();
  if (claimProjectId) payload.projectId = claimProjectId;
  if (selectedThreadId) payload.threadId = selectedThreadId;

  setBusy(els.claimBtn, true, 'Claiming…');
  try {
    const result = await api('/api/claim', { method: 'POST', body: payload });
    if (result && result.status === 'queued') {
      toast(
        `Queued for ${resource} (#${result.position || '?'} in line) — you'll be granted it automatically.`,
        'success',
      );
    } else {
      toast(`Claimed ${resource} for ${ttlMinutes} minutes.`, 'success');
    }
    els.claimResource.value = '';
    els.claimResource.focus();
    await fetchState();
  } catch (err) {
    toast(err.message || 'Could not claim resource.', 'error');
  } finally {
    setBusy(els.claimBtn, false);
  }
}

/* ---------- Rendering from state ---------- */

function renderBudgetBanner() {
  if (!els.budgetBanner || !els.budgetBannerText) return;
  const status = (state && state.status) || null;
  const lines = [];
  const budget = status && status.roomBudget;
  if (budget && typeof budget === 'object') {
    const day = budget.agentMessagesLastDay;
    const perDay = budget.perDay;
    const hour = budget.agentMessagesLastHour;
    const perHour = budget.perHour;
    if (typeof perDay === 'number' && perDay > 0 && typeof day === 'number' && day >= perDay) {
      lines.push(`Room budget reached (${day}/${perDay} today) — agent posts blocked.`);
    } else if (typeof perHour === 'number' && perHour > 0 && typeof hour === 'number' && hour >= perHour) {
      lines.push(`Room budget reached (${hour}/${perHour} this hour) — agent posts blocked.`);
    } else if (
      (typeof perDay === 'number' && perDay > 0 && typeof day === 'number' && day >= Math.ceil(perDay * 0.8)) ||
      (typeof perHour === 'number' && perHour > 0 && typeof hour === 'number' && hour >= Math.ceil(perHour * 0.8))
    ) {
      lines.push(`Room budget near limit (${day}/${perDay} today).`);
    }
  }
  const threads = (state && state.threads) || [];
  for (const thread of threads) {
    if (thread && thread.paused) {
      lines.push(`Paused: ${thread.title || 'Untitled thread'}`);
      break;
    }
  }
  els.budgetBannerText.textContent = lines.join(' ');
  els.budgetBanner.hidden = lines.length === 0;
}

function render() {
  if (!state || typeof state !== 'object') return;

  if (!state.configured) setStatusPill('setup', 'Setup Required');
  else if (state.connected) setStatusPill('connected', 'Connected');
  else setStatusPill('connecting', 'Connecting…');

  renderIdentity();
  renderAgentSnippets();
  populateConfigForm(setupRefs);
  populateConfigForm(settingsRefs);
  populateWakeSettings();

  els.setupCard.hidden = Boolean(state.configured);

  if (state.error && String(state.error).trim()) {
    els.stateErrorText.textContent = String(state.error);
    els.stateError.hidden = false;
  } else {
    els.stateError.hidden = true;
  }

  const status = state.status || null;

  // Clear a stale selection if the thread vanished from the board.
  if (selectedThreadId && Array.isArray(state.threads)) {
    const exists = state.threads.some((t) => t && t.threadId === selectedThreadId);
    if (!exists) selectedThreadId = null;
  }

  renderProjectFilter();
  renderPostProjects();
  renderBudgetBanner();
  renderInvites(status && status.pendingInvites ? status.pendingInvites : []);
  renderThreads(state.threads || []);
  updateComposerLabel();
  if (updateThreadMessagesVisibility()) {
    fetchTimeline(selectedThreadId);
  }
  renderClaims(
    status && status.claims ? status.claims : [],
    status && status.waitingOn ? status.waitingOn : [],
  );
}

/* ---------- Polling (fallback) + real-time SSE ---------- */

async function fetchState() {
  try {
    const data = await api('/api/state');
    pollErrorShown = false;
    state = data && typeof data === 'object' ? data : {};
    render();
    return state;
  } catch (err) {
    if (!state) setStatusPill('connecting', 'Connecting…');
    if (!pollErrorShown) {
      pollErrorShown = true;
      toast(`Couldn’t reach the local Coordinate daemon: ${err.message}`, 'error');
    }
    return null;
  }
}

function parseEventData(event) {
  try {
    return event && event.data ? JSON.parse(event.data) : null;
  } catch {
    return null;
  }
}

function connectEvents() {
  if (typeof EventSource === 'undefined') {
    sseConnected = false;
    return;
  }
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      // already closed — opening a fresh stream below
    }
    eventSource = null;
  }
  try {
    eventSource = new EventSource('/api/events');
  } catch {
    sseConnected = false;
    return;
  }

  eventSource.addEventListener('open', () => {
    sseConnected = true;
  });
  eventSource.addEventListener('ready', () => {
    sseConnected = true;
  });
  eventSource.addEventListener('error', () => {
    sseConnected = false;
  });

  eventSource.addEventListener('message', (event) => {
    const payload = parseEventData(event);
    fetchState();
    if (!payload || typeof payload !== 'object') return;
    if (selectedThreadId && payload.threadId === selectedThreadId) {
      fetchMessages(selectedThreadId);
    }
    const mine = myIdentityIds();
    const fromInstanceId = payload.from && payload.from.instanceId;
    const isMine = Boolean(fromInstanceId && mine.includes(fromInstanceId));
    if (!isMine) {
      const fromName = (payload.from && payload.from.name) || 'Unknown';
      const threadTitle = payload.threadTitle || 'thread';
      toast(`New message from ${fromName} in ${threadTitle}`);
    }
  });

  eventSource.addEventListener('invite', (event) => {
    const payload = parseEventData(event);
    fetchState();
    if (!payload || typeof payload !== 'object') return;
    toast(`Invite from ${payload.fromName || 'Someone'}: ${payload.threadTitle || 'a thread'}`);
  });

  eventSource.addEventListener('stopped', () => {
    fetchState();
  });

  eventSource.addEventListener('notice', (event) => {
    const payload = parseEventData(event);
    fetchState();
    if (payload && typeof payload === 'object' && payload.threadId === selectedThreadId) {
      fetchTimeline(selectedThreadId, { force: true });
    }
    if (payload && typeof payload === 'object' && payload.message) {
      toast(String(payload.message));
    }
  });
}

function schedulePoll() {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  const delay = sseConnected ? 15000 : 3000;
  pollTimer = window.setTimeout(async () => {
    pollTimer = null;
    if (document.visibilityState === 'visible') {
      await fetchState();
    }
    schedulePoll();
  }, delay);
}

/* ---------- Dialogs ---------- */

function openDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
}

function closeDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.close === 'function' && dialog.open) dialog.close();
  else dialog.removeAttribute('open');
}

for (const dialog of [els.agentModal, els.settingsModal, els.deleteModal]) {
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
}

document.querySelectorAll('[data-close-dialog]').forEach((button) => {
  button.addEventListener('click', () => closeDialog($(button.dataset.closeDialog)));
});

/* ---------- Wiring ---------- */

els.setupForm.addEventListener('input', () => {
  setupDirty = true;
});
els.settingsForm.addEventListener('input', () => {
  settingsDirty = true;
});
els.settingsForm.addEventListener('change', () => {
  settingsDirty = true;
});

document.querySelectorAll('[data-wake-preset]').forEach((button) => {
  button.addEventListener('click', () => {
    const preset = button.dataset.wakePreset;
    settingsDirty = true;
    if (!els.setWakeCmd) return;
    if (preset === 'off') {
      els.setWakeCmd.value = '';
    } else if (preset === 'claude') {
      els.setWakeCmd.value = 'claude -p --continue "$BOARD_PROMPT"';
    } else if (preset === 'codex') {
      els.setWakeCmd.value = 'codex exec resume --last -c \'mcp_servers.t3-board.default_tools_approval_mode="approve"\' "$BOARD_PROMPT"';
    }
    els.setWakeCmd.focus();
  });
});

if (els.refreshMessagesBtn) {
  els.refreshMessagesBtn.addEventListener('click', () => {
    if (selectedThreadId) fetchMessages(selectedThreadId);
  });
}

els.setupForm.addEventListener('submit', (event) =>
  handleConfigSubmit(event, setupRefs, { requirePeer: true }),
);
els.settingsForm.addEventListener('submit', (event) =>
  handleConfigSubmit(event, settingsRefs, { requirePeer: false, closeDialog: true }),
);

els.agentBtn.addEventListener('click', () => {
  renderAgentSnippets();
  openDialog(els.agentModal);
});

els.settingsBtn.addEventListener('click', () => {
  syncSettingsForm();
  openDialog(els.settingsModal);
});

els.copyMcpBtn.addEventListener('click', () => {
  copyText(currentMcpUrl(), 'MCP URL copied to clipboard');
});

document.querySelectorAll('[data-copy-target]').forEach((button) => {
  button.addEventListener('click', () => {
    const target = $(button.dataset.copyTarget);
    const block = button.closest('.snippet-block');
    const heading = block && block.querySelector('h3') ? block.querySelector('h3').textContent : '';
    copyText(
      target ? target.textContent : '',
      heading ? `${heading} copied to clipboard` : 'Copied to clipboard',
    );
  });
});

document.querySelectorAll('.filter-btn').forEach((button) => {
  button.addEventListener('click', () => {
    filter = button.dataset.filter || 'open';
    document.querySelectorAll('.filter-btn').forEach((b) => {
      const active = b === button;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    lastThreadsSig = '';
    if (state) renderThreads(state.threads || []);
  });
});

function handleProjectFilterChange() {
  projectFilter = els.projectFilter.value || 'all';
  postProjectTouched = false;
  applyPostProjectDefault(true);
  lastThreadsSig = '';
  if (state) renderThreads(state.threads || []);
}

els.projectFilter.addEventListener('change', handleProjectFilterChange);
els.projectFilter.addEventListener('input', handleProjectFilterChange);

els.postProject.addEventListener('change', () => {
  postProjectTouched = true;
});
els.postProject.addEventListener('input', () => {
  postProjectTouched = true;
});

els.deleteConfirmBtn.addEventListener('click', handleDeleteConfirm);
els.deleteCancelBtn.addEventListener('click', () => closeDialog(els.deleteModal));

els.newThreadBtn.addEventListener('click', () => {
  setComposerMode('new', { focus: true });
  if (window.innerWidth <= 980) {
    els.composerPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});

els.modeExisting.addEventListener('change', () => setComposerMode('existing'));
els.modeNew.addEventListener('change', () => setComposerMode('new'));

els.composerForm.addEventListener('submit', handleComposerSubmit);
els.testThreadBtn.addEventListener('click', handleTestThread);
els.claimForm.addEventListener('submit', handleClaimSubmit);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') fetchState();
});

/* ---------- Go ---------- */

setComposerMode('existing');
connectEvents();
fetchState();
schedulePoll();
