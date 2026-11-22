'use strict';
(function () {
  const VERSION = '1.0.0-beta.5.1';
  const PROTOCOL = 2;
  const RULESET = 'omok-basic-1';
  const SIZE = 15;
  const CELLS = SIZE * SIZE;
  const CHAR_IMG = {
    0: 'assets/characters/keung.png',
    1: 'assets/characters/gangtu.png',
  };

  const $ = (id) => document.getElementById(id);

  let mode = null;
  let view = null;
  let roomMeta = null;
  let connected = false;
  let pendingSend = false;
  let requestSeq = 0;
  let eventSource = null;
  let lastError = '';
  let cells = [];
  let focusIndex = 112;
  let candidateId = 'dev-build';

  function notice(text) {
    for (const id of ['hostMsg', 'globalNotice', 'status']) {
      if ($(id) && id !== 'status') $(id).textContent = text;
    }
    if ($('globalNotice')) $('globalNotice').textContent = text;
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

  async function inviteFriend() {
    if (navigator.share) {
      try {
        await navigator.share({ title: '빵빵즈 오목 초대', url: inviteURL() });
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

  async function shareInvite() {
    return inviteFriend();
  }

  function markNeedsLogin(roomId) {
    connected = false;
    pendingSend = false;
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    notice('서버 재시작 시 다시 로그인할 수 있어요. 같은 계정으로 돌아오면 이어서 해요.');
    location.assign('./?return=' + encodeURIComponent('/lounge/omok.html?room=' + roomId));
  }

  function ensureBoard() {
    const board = $('board');
    if (!board || cells.length === CELLS) return;
    board.innerHTML = '';
    cells = [];
    for (let i = 0; i < CELLS; i++) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.dataset.index = String(i);
      cell.dataset.position = `${Math.floor(i / SIZE) + 1}행 ${i % SIZE + 1}열`;
      cell.setAttribute('aria-label', cell.dataset.position + ' 빈자리');
      cell.tabIndex = i === focusIndex ? 0 : -1;
      cell.addEventListener('click', () => {
        focusCell(i);
        placeAt(i);
      });
      cell.addEventListener('keydown', (event) => {
        const steps = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
        if (!steps[event.key]) return;
        event.preventDefault();
        const [dy, dx] = steps[event.key];
        const row = Math.floor(i / SIZE) + dy;
        const col = (i % SIZE) + dx;
        if (row < 0 || row >= SIZE || col < 0 || col >= SIZE) return;
        const next = row * SIZE + col;
        focusCell(next);
        cells[next].focus();
      });
      cells.push(cell);
      board.append(cell);
    }
  }

  function focusCell(index) {
    if (!cells[focusIndex] || !cells[index]) return;
    cells[focusIndex].tabIndex = -1;
    focusIndex = index;
    cells[index].tabIndex = 0;
  }

  function renderPlayers() {
    const box = $('players');
    if (!box || !view) return;
    const seats = [0, 1];
    box.innerHTML = seats
      .map((seat) => {
        const color = seat === view.blackSeat ? 'black' : 'white';
        const label = color === 'black' ? '흑돌' : '백돌';
        const active = view.phase === 'play' && view.turn === seat ? ' active' : '';
        const cos = seat === view.me ? view.cosmetics?.me : view.cosmetics?.opp;
      const ribbon = cos === 'hat-ribbon' ? ' has-ribbon' : '';
      return `<div class="player ${color}${active}${ribbon}"><img alt="" src="${CHAR_IMG[seat]}"><div><b>${view.names[seat] || '친구'}</b><small>${label}</small></div></div>`;
      })
      .join('');
  }

  function renderBoard() {
    ensureBoard();
    if (!view?.board) return;
    const win = new Set(view.winLine || []);
    for (let i = 0; i < CELLS; i++) {
      const cell = cells[i];
      const stone = view.board[i];
      if (stone) cell.dataset.stone = stone;
      else delete cell.dataset.stone;
      cell.classList.toggle('last', view.last === i);
      cell.classList.toggle('win', win.has(i));
      const pos = cell.dataset.position;
      cell.setAttribute(
        'aria-label',
        stone ? `${pos} ${stone === 'black' ? '흑돌' : '백돌'}` : `${pos} 빈자리`,
      );
      const myTurn = view.phase === 'play' && view.turn === view.me && !pendingSend;
      cell.disabled = !myTurn || !!stone;
    }
  }

  function renderStatus() {
    if (!$('status') || !view) return;
    if (view.phase === 'end') {
      if (view.result?.kind === 'draw') $('status').textContent = '무승부';
      else if (view.result?.kind === 'win') {
        const winner = view.names[view.result.w] || '승자';
        $('status').textContent = `${winner} 승리!`;
      } else $('status').textContent = '판 종료';
      const readyMine = !!view.ready?.[view.me];
      if ($('coinGain')) {
        if (view.coinAward?.amount) {
          $('coinGain').hidden = false;
          $('coinGain').textContent = `빵코인 +${view.coinAward.amount}`;
        } else {
          $('coinGain').hidden = true;
          $('coinGain').textContent = '';
        }
      }
      if ($('again')) {
        $('again').hidden = false;
        $('again').disabled = readyMine || pendingSend;
        $('again').textContent = readyMine ? '상대 준비 기다림' : '다음 판 준비';
      }
      return;
    }
    if ($('again')) $('again').hidden = true;
    const name = view.names[view.turn] || '상대';
    $('status').textContent =
      view.turn === view.me ? `${name} 차례 · 내 차례` : `${name} 차례`;
  }

  function render(v) {
    view = v;
    renderPlayers();
    renderBoard();
    renderStatus();
    if ($('saveStatus') && roomMeta) {
      $('saveStatus').textContent = `서버 보관 · ${roomMeta.code} · ${view.round}판 · 좌석 ${roomMeta.yourSeat + 1}`;
    }
  }

  function applyPayload(payload) {
    if (!payload?.room) return;
    if (payload.room.gameType && payload.room.gameType !== 'omok') {
      location.replace(`play.html?room=${payload.room.id}`);
      return;
    }
    roomMeta = payload.room;
    mode = payload.room.youAreHost ? 'host' : 'guest';
    view = payload.view;
    connected = !!view;
    pendingSend = false;
    const waiting = !view;
    if ($('lobby')) $('lobby').hidden = !waiting;
    if ($('game')) $('game').hidden = waiting;
    if ($('hostWait')) $('hostWait').hidden = !waiting;
    if ($('hostCode') && roomMeta) $('hostCode').textContent = roomMeta.code;
    if (waiting) {
      notice('상대가 들어오면 판이 시작돼요. 초대 링크를 보내줘.');
      if ($('conn')) $('conn').textContent = '대기 중';
      return;
    }
    render(view);
    if ($('conn')) $('conn').textContent = '서버 연결됨';
  }

  async function act(action) {
    if (!view || pendingSend || !roomMeta) return;
    pendingSend = true;
    render(view);
    const requestId = `o${++requestSeq}-${Date.now()}`;
    const { res, body } = await api(`/rooms/${roomMeta.id}/act`, {
      method: 'POST',
      body: JSON.stringify({
        requestId,
        round: view.round,
        revision: view.revision,
        action,
      }),
    });
    pendingSend = false;
    if (res.status === 401) {
      markNeedsLogin(roomMeta.id);
      return;
    }
    if (body?.error === 'persist-failed') {
      lastError = 'persist-failed';
      notice('저장에 실패했어요. 판은 이전 확정 상태예요.');
      if (body.view) render(body.view);
      else bootRoom();
      return;
    }
    if (!res.ok && !body?.view) {
      lastError = 'act-failed';
      notice('수를 반영하지 못했어요. 다시 연결해줘.');
      bootRoom();
      return;
    }
    if (body?.view) render(body.view);
    else if (body?.error === 'illegal' || body?.error === 'stale') {
      notice(body.error === 'stale' ? '판이 바뀌었어요. 다시 맞춰요.' : '둘 수 없는 자리예요.');
      if (body.view) render(body.view);
    }
  }

  function placeAt(index) {
    if (!view || view.phase !== 'play' || view.turn !== view.me || pendingSend) return;
    if (view.board[index] != null) return;
    act({ type: 'place', i: index });
  }

  function diagnostics() {
    return {
      app: 'Game BBang Lounge Omok',
      version: VERSION,
      candidate: candidateId,
      protocol: PROTOCOL,
      rules: RULESET,
      role: mode,
      connected,
      pending: pendingSend,
      phase: view?.phase || null,
      round: view?.round || null,
      revision: view?.revision ?? null,
      error: lastError || null,
      online: navigator.onLine !== false,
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
    try {
      await navigator.clipboard.writeText(text);
      if ($('diagnosticStatus')) $('diagnosticStatus').textContent = '복사했어요.';
    } catch {
      if ($('diagnosticStatus')) $('diagnosticStatus').textContent = '아래 내용을 선택해 직접 복사해줘.';
    }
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
      if ($('conn')) $('conn').textContent = '연결 끊김 · 확인 중';
      if (authChecks > 2) return;
      authChecks++;
      try {
        const me = await api('/auth/me');
        if (!me.res.ok) {
          markNeedsLogin(roomId);
          return;
        }
        bootRoom();
      } catch {}
    };
  }

  async function loadCandidate() {
    try {
      const res = await fetch(new URL('../PILOT-BUILD.json', location.href).href, { cache: 'no-store' });
      if (res.ok) {
        const body = await res.json();
        if (typeof body.candidate === 'string' && /^[a-f0-9]{40}$/.test(body.candidate.trim())) {
          candidateId = body.candidate.trim();
        }
      }
    } catch {}
    if ($('versionLabel')) {
      $('versionLabel').textContent = VERSION + ' · ' + candidateId.slice(0, 12);
    }
  }

  async function bootRoom() {
    const roomId = new URLSearchParams(location.search).get('room');
    if (!roomId || !/^[a-f0-9]{32}$/.test(roomId)) {
      notice('방 주소가 올바르지 않아요.');
      return;
    }
    await loadCandidate();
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
      notice('이 방 좌석이 아니에요. 대기실로 돌아가요.');
      setTimeout(() => location.assign('./'), 1200);
      return;
    }
    if (!res.ok) {
      notice('방을 열지 못했어요.');
      return;
    }
    if (body.room?.gameType && body.room.gameType !== 'omok') {
      location.replace(`play.html?room=${roomId}`);
      return;
    }
    applyPayload(body);
    openEvents(roomId);
  }

  $('inviteBtn')?.addEventListener('click', inviteFriend);
  $('shareInGame')?.addEventListener('click', inviteFriend);
  $('again')?.addEventListener('click', () => act({ type: 'next' }));
  $('diagBtn')?.addEventListener('click', copyDiagnostics);
  $('diagClose')?.addEventListener('click', () => $('diagnosticDialog')?.close());
  $('exitLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    $('exitConfirm')?.showModal();
  });
  $('stayBtn')?.addEventListener('click', () => $('exitConfirm')?.close());
  $('leaveBtn')?.addEventListener('click', () => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    location.assign('./');
  });

  document.addEventListener('DOMContentLoaded', bootRoom);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && roomMeta) bootRoom();
  });

  Object.defineProperty(window, 'omokNet', {
    configurable: true,
    get() {
      return { connected, pendingSend, diagnostics, view, roomMeta };
    },
  });
})();
