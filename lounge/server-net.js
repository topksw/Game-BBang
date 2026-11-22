'use strict';
const VERSION = '1.0.0-beta.5.1',
  PROTOCOL = 2,
  SAVE_FORMAT = 2,
  RULESET = 'bbang-basic-1';
const APP_SCOPE = 'lounge';
const STORE_PREFIX = 'bbang-lounge-';
const DIAG_EVENT_LIMIT = 12;
const DIAG_EVENT_KEY = STORE_PREFIX + 'diag-events';
let mode = null,
  st = null,
  view = null,
  selected = null,
  lastToast = 0,
  connected = false,
  pendingSend = false,
  storageWarning = '',
  roomMeta = null,
  requestSeq = 0,
  eventSource = null,
  lastError = '',
  candidateId = 'dev-build',
  connectionEvents = [],
  lastConnectionEvent = null,
  disconnectOpen = false,
  roomDiagKey = null;

const $ = (id) => document.getElementById(id);
function stored(key, fallback = null) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function persist(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
function notice(text) {
  for (const id of ['joinMsg', 'hostMsg', 'globalNotice']) if ($(id)) $(id).textContent = text;
}

function apiBase() {
  return new URL('../api/', location.href).href.replace(/\/?$/, '');
}

async function api(path, options = {}) {
  const res = await fetch(apiBase() + path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { res, body };
}

function roleOf() {
  if (mode === 'host') return 'host';
  if (mode === 'guest') return 'guest';
  return null;
}

function loadDiagEvents(roomId) {
  roomDiagKey = roomId || null;
  const saved = stored(DIAG_EVENT_KEY, null);
  if (saved && saved.roomKey === roomId && Array.isArray(saved.events)) {
    connectionEvents = saved.events.slice(-DIAG_EVENT_LIMIT);
    lastConnectionEvent = connectionEvents[connectionEvents.length - 1] || null;
    disconnectOpen = !!saved.disconnectOpen;
    if (typeof saved.lastError === 'string') lastError = saved.lastError;
  } else {
    connectionEvents = [];
    lastConnectionEvent = null;
    disconnectOpen = false;
  }
}

function saveDiagEvents() {
  if (!roomDiagKey) return;
  persist(DIAG_EVENT_KEY, {
    roomKey: roomDiagKey,
    events: connectionEvents.slice(-DIAG_EVENT_LIMIT),
    disconnectOpen,
    lastError,
  });
}

function recordEvent(code, detail = {}) {
  const ev = {
    code,
    at: new Date().toISOString(),
  };
  if (detail.round != null) ev.round = detail.round;
  if (detail.revision != null) ev.revision = detail.revision;
  if (detail.role) ev.role = detail.role;
  if (detail.httpStatus != null) ev.httpStatus = detail.httpStatus;
  connectionEvents.push(ev);
  if (connectionEvents.length > DIAG_EVENT_LIMIT) {
    connectionEvents = connectionEvents.slice(-DIAG_EVENT_LIMIT);
  }
  lastConnectionEvent = ev;
  lastError = code;
  saveDiagEvents();
  return ev;
}

function normalizeCandidate(value) {
  if (value === 'dev-build') return 'dev-build';
  if (typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)) return value;
  return 'dev-build';
}

async function loadCandidate() {
  try {
    const res = await fetch(new URL('../PILOT-BUILD.json', location.href).href, { cache: 'no-store' });
    if (!res.ok) {
      candidateId = 'dev-build';
    } else {
      const body = await res.json();
      candidateId = normalizeCandidate(typeof body.candidate === 'string' ? body.candidate.trim() : '');
    }
  } catch {
    candidateId = 'dev-build';
  }
  if ($('versionLabel')) {
    $('versionLabel').textContent = VERSION + ' · ' + candidateId.slice(0, 12);
  }
}

function applyPayload(payload) {
  if (!payload?.room) return;
  if (payload.room.gameType === 'omok') {
    location.replace(`omok.html?room=${payload.room.id}`);
    return;
  }
  roomMeta = payload.room;
  mode = payload.room.youAreHost ? 'host' : 'guest';
  view = payload.view;
  const nowConnected = !!view;
  if (disconnectOpen && nowConnected) {
    recordEvent('reconnected', {
      round: view?.round,
      revision: view?.revision,
      role: roleOf(),
    });
    disconnectOpen = false;
    saveDiagEvents();
  }
  connected = nowConnected;
  pendingSend = false;
  const waiting = !view;
  // hostWait lives inside #lobby — keep lobby visible until the first deal arrives
  if ($('lobby')) $('lobby').style.display = waiting ? 'block' : 'none';
  if ($('game')) $('game').style.display = waiting ? 'none' : 'block';
  if ($('hostWait')) $('hostWait').style.display = waiting ? 'block' : 'none';
  if ($('hostCode') && roomMeta) $('hostCode').textContent = roomMeta.code;
  if ($('saveStatus'))
    $('saveStatus').textContent = waiting
      ? '상대 입장 대기 · 방 ' + roomMeta.code
      : '서버가 판을 보관해요 · 좌석 ' + (roomMeta.yourSeat + 1);
  if (waiting) {
    notice('상대가 들어오면 판이 시작돼요. 초대 링크를 보내줘.');
    if ($('shareMessage')) $('shareMessage').textContent = '초대 링크를 상대에게만 보내줘.';
    if ($('conn')) $('conn').textContent = '대기 중';
    return;
  }
  if (typeof armGameNavigation === 'function') armGameNavigation();
  render(view);
  if ($('conn')) $('conn').textContent = '서버 연결됨';
  if ($('connectionHelp')) $('connectionHelp').hidden = true;
}

function inviteURL() {
  if (!roomMeta?.invitePath) return location.href;
  return location.origin + roomMeta.invitePath;
}

async function copyLink() {
  const u = inviteURL();
  try {
    await navigator.clipboard.writeText(u);
    if ($('shareMessage')) $('shareMessage').textContent = '초대 링크를 복사했어요.';
  } catch {
    if ($('inviteLink')) {
      $('inviteLink').value = u;
      $('inviteLink').hidden = false;
    }
    if ($('shareMessage')) $('shareMessage').textContent = '아래 주소를 복사해줘.';
  }
}

async function shareInvite() {
  return inviteFriend();
}

async function inviteFriend() {
  if (navigator.share) {
    try {
      await navigator.share({ title: '빵빵즈 맞고 초대', url: inviteURL() });
      if ($('shareMessage')) $('shareMessage').textContent = '초대를 보냈어요.';
      return;
    } catch (e) {
      if (e.name === 'AbortError') {
        if ($('shareMessage')) $('shareMessage').textContent = '초대를 취소했어요. 계속 기다려요.';
        return;
      }
    }
  }
  await copyLink();
}

function diagnostics() {
  return {
    app: 'Game BBang Lounge',
    version: VERSION,
    candidate: candidateId,
    protocol: PROTOCOL,
    rules: RULESET,
    saveFormat: SAVE_FORMAT,
    scope: APP_SCOPE,
    role: roleOf(),
    mode,
    connected,
    pending: pendingSend,
    phase: view?.phase || null,
    round: view?.round || null,
    revision: view?.revision ?? null,
    lastConnectionEvent,
    recentConnectionEvents: connectionEvents.slice(),
    error: lastError || null,
    online: navigator.onLine !== false,
    visibility: document.visibilityState,
  };
}

async function copyDiagnostics() {
  const text = JSON.stringify(diagnostics(), null, 2);
  if ($('diagnosticText')) {
    $('diagnosticText').value = text;
    $('diagnosticText').focus();
    $('diagnosticText').select();
  }
  if ($('diagnosticDialog')) $('diagnosticDialog').showModal();
  const hint =
    '문제가 생기기 직전에 어느 버튼을 눌렀는지 함께 알려 주세요. 손패·초대·계정은 포함하지 않아요.';
  try {
    await navigator.clipboard.writeText(text);
    if ($('diagnosticStatus')) $('diagnosticStatus').textContent = '복사했어요. ' + hint;
  } catch {
    if ($('diagnosticStatus'))
      $('diagnosticStatus').textContent = '아래 내용을 선택해 직접 복사해줘. ' + hint;
  }
}

function askExit() {
  if ($('exitMessage'))
    $('exitMessage').textContent = '대기실로 돌아가요. 같은 계정으로 다시 들어오면 같은 좌석이에요.';
  if ($('exitConfirm')) $('exitConfirm').showModal();
}

function leaveGame() {
  if ($('exitConfirm')) $('exitConfirm').close();
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  mode = null;
  view = null;
  roomMeta = null;
  connected = false;
  if (typeof disarmGameNavigation === 'function') disarmGameNavigation();
  location.assign('./');
}

function saveHost() {}

function reconnectNow() {
  recordEvent('reconnect-attempt', {
    round: view?.round,
    revision: view?.revision,
    role: roleOf(),
  });
  bootRoom();
}

async function act(a) {
  if (!view || pendingSend || !roomMeta) return;
  pendingSend = true;
  render(view);
  const requestId = `r${++requestSeq}-${Date.now()}`;
  const { res, body } = await api(`/rooms/${roomMeta.id}/act`, {
    method: 'POST',
    body: JSON.stringify({
      requestId,
      round: view.round,
      revision: view.revision,
      action: a,
    }),
  });
  pendingSend = false;
  if (res.status === 401) {
    markNeedsLogin(roomMeta.id);
    return;
  }
  if (body?.error === 'persist-failed') {
    recordEvent('persist-failed', {
      round: view?.round,
      revision: view?.revision,
      role: roleOf(),
      httpStatus: res.status,
    });
    if ($('conn')) $('conn').textContent = '저장 실패 · 다시 시도';
    notice('저장에 실패했어요. 판은 이전 확정 상태예요. 다시 눌러줘.');
    if (body.view) {
      view = body.view;
      selected = null;
      render(view);
    } else reconnectNow();
    return;
  }
  if (!res.ok && !body?.view) {
    recordEvent('act-failed', {
      round: view?.round,
      revision: view?.revision,
      role: roleOf(),
      httpStatus: res.status,
    });
    notice('수를 반영하지 못했어요. 다시 연결해줘.');
    reconnectNow();
    return;
  }
  if (body?.view) {
    view = body.view;
    selected = null;
    render(view);
  }
}

function markNeedsLogin(roomId) {
  recordEvent('auth-required', {
    round: view?.round,
    revision: view?.revision,
    role: roleOf(),
  });
  connected = false;
  pendingSend = false;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if ($('conn')) $('conn').textContent = '다시 로그인 필요';
  notice('서버 재시작 시 다시 로그인할 수 있어요. 같은 계정으로 돌아오면 이어서 해요.');
  const ret = '/lounge/play.html?room=' + roomId;
  location.assign('./?return=' + encodeURIComponent(ret));
}

function openEvents(roomId) {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  eventSource = new EventSource(apiBase() + `/rooms/${roomId}/events`, { withCredentials: true });
  eventSource.addEventListener('state', (ev) => {
    try {
      applyPayload(JSON.parse(ev.data));
    } catch {}
  });
  let authChecks = 0;
  eventSource.onerror = async () => {
    connected = false;
    pendingSend = false;
    if (!disconnectOpen) {
      disconnectOpen = true;
      recordEvent('sse-disconnected', {
        round: view?.round,
        revision: view?.revision,
        role: roleOf(),
      });
    }
    if ($('conn')) $('conn').textContent = '연결 끊김 · 확인 중';
    if (authChecks > 2) return;
    authChecks++;
    try {
      const me = await api('/auth/me');
      if (!me.res.ok) {
        markNeedsLogin(roomId);
        return;
      }
      if ($('conn')) $('conn').textContent = '연결 끊김 · 복구 중';
      recordEvent('reconnect-attempt', {
        round: view?.round,
        revision: view?.revision,
        role: roleOf(),
      });
      bootRoom();
    } catch {
      if ($('conn')) $('conn').textContent = '연결 끊김 · 복구 중';
      recordEvent('reconnect-attempt', {
        round: view?.round,
        revision: view?.revision,
        role: roleOf(),
      });
    }
  };
}

async function bootRoom() {
  const roomId = new URLSearchParams(location.search).get('room');
  if (!roomId || !/^[a-f0-9]{32}$/.test(roomId)) {
    notice('방 주소가 올바르지 않아요.');
    return;
  }
  await loadCandidate();
  loadDiagEvents(roomId);
  const me = await api('/auth/me');
  if (!me.res.ok) {
    markNeedsLogin(roomId);
    return;
  }
  const { res, body } = await api(`/rooms/${roomId}`);
  if (res.status === 401) {
    markNeedsLogin(roomId);
    return;
  }
  if (res.status === 403) {
    connected = false;
    pendingSend = false;
    notice('이 방 좌석이 아니에요. 대기실로 돌아가요.');
    setTimeout(() => location.assign('./'), 1200);
    return;
  }
  if (!res.ok) {
    connected = false;
    pendingSend = false;
    if ($('conn')) $('conn').textContent = '방을 열지 못함';
    notice('방을 열지 못했어요.');
    recordEvent('act-failed', { role: roleOf(), httpStatus: res.status });
    return;
  }
  if (body.room?.gameType === 'omok') {
    location.replace(`omok.html?room=${roomId}`);
    return;
  }
  applyPayload(body);
  openEvents(roomId);
  if (!body.view && body.room?.invitePath && $('shareMessage')) {
    $('shareMessage').textContent = '초대 링크를 상대에게만 보내줘.';
  }
}

document.addEventListener('DOMContentLoaded', bootRoom);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && roomMeta) bootRoom();
});

function dropConnectionForDiag() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  connected = false;
  pendingSend = false;
  if (!disconnectOpen) {
    disconnectOpen = true;
    recordEvent('sse-disconnected', {
      round: view?.round,
      revision: view?.revision,
      role: roleOf(),
    });
  }
  if ($('conn')) $('conn').textContent = '연결 끊김 · 확인 중';
}

// Classic script `let` is not on window; expose getters for UI/tests.
Object.defineProperty(window, 'loungeNet', {
  configurable: true,
  get() {
    return {
      connected,
      pendingSend,
      diagnostics,
      copyDiagnostics,
      reconnectNow,
      recordEvent,
      dropConnectionForDiag,
    };
  },
});
