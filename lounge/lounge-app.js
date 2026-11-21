'use strict';
(function () {
  const profile = document.querySelector('#profile');
  const entry = document.querySelector('#entry');
  const nickname = document.querySelector('#nickname');
  const accountSelect = document.querySelector('#accountId');
  const usernameInput = document.querySelector('#username');
  const passwordInput = document.querySelector('#password');
  const testFields = document.querySelector('#testFields');
  const inviteFields = document.querySelector('#inviteFields');
  const play = document.querySelector('#play');
  const playOmok = document.querySelector('#playOmok');
  const omokClosedNote = document.querySelector('#omokClosedNote');
  const omokDesc = document.querySelector('#omokDesc');
  const invitePlay = document.querySelector('#invitePlay');
  const myRoom = document.querySelector('#myRoom');
  const statusEl = document.querySelector('#loungeStatus');
  const roomList = document.querySelector('#roomList');
  const apiBanner = document.querySelector('#apiBanner');
  const regHint = document.querySelector('#regHint');

  const RETURN_KEY = 'bbang-lounge-return';
  const NICK_KEY = 'bbang-lounge-nickname';
  const USER_KEY = 'bbang-lounge-username';

  const GAME_LABEL = { matgo: '맞고', omok: '오목' };
  const OMOK_DESC_OPEN = '같은 대기실에서 친구와 15줄 오목을 두어요.';
  const OMOK_DESC_CLOSED = '오목 새 방은 잠시 준비 중이에요.';

  let me = null;
  let openGame = false;
  let pendingGameType = 'matgo';
  let authMode = 'test';
  let omokNewRooms = true;

  function playHref(room) {
    const id = room?.id;
    if (!id) return './';
    const page = room.gameType === 'omok' ? 'omok.html' : 'play.html';
    return `${page}?room=${id}`;
  }

  function gameLabel(type) {
    return GAME_LABEL[type] || type || '게임';
  }

  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.dataset.kind = kind || '';
  }

  function apiBase() {
    return new URL('../api/', location.href).pathname.replace(/\/?$/, '');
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

  function inviteFromLocation() {
    const t = new URLSearchParams(location.search).get('invite');
    return t && /^[a-f0-9]{36}$/.test(t) ? t : null;
  }

  function returnFromLocation() {
    const p = new URLSearchParams(location.search).get('return');
    if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//') || p.includes('://')) return null;
    return p;
  }

  function saveReturn(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('://'))
      return;
    try {
      sessionStorage.setItem(RETURN_KEY, path);
    } catch {}
  }

  function takeReturn() {
    try {
      const p = sessionStorage.getItem(RETURN_KEY);
      sessionStorage.removeItem(RETURN_KEY);
      if (typeof p === 'string' && p.startsWith('/') && !p.startsWith('//') && !p.includes('://')) return p;
    } catch {}
    return null;
  }

  function renderProfile() {
    if (!profile) return;
    if (!me) {
      profile.textContent = '로그인';
      return;
    }
    profile.textContent = `${me.nickname} · 나가기`;
  }

  function renderMyRoom() {
    if (!myRoom) return;
    const room = me?.rooms?.[0];
    if (room) {
      myRoom.hidden = false;
      myRoom.href = playHref(room);
      myRoom.textContent = `내 ${gameLabel(room.gameType)} 방으로 돌아가기 (${room.code})`;
    } else {
      myRoom.hidden = true;
    }
  }

  function renderRooms(rooms) {
    if (!roomList) return;
    if (!rooms?.length) {
      roomList.innerHTML = '<p class="note">열린 공개 방이 없어요. 친구를 초대하면 방이 생겨요.</p>';
      return;
    }
    roomList.innerHTML = rooms
      .map(
        (r) =>
          `<li><span>${gameLabel(r.gameType)} · ${r.code} · ${r.status} · ${r.seatsFilled}/2 · ${r.round || 0}판</span></li>`,
      )
      .join('');
  }

  function applyAuthMode(mode) {
    authMode = mode || 'test';
    if (testFields) testFields.hidden = authMode !== 'test';
    if (inviteFields) inviteFields.hidden = authMode !== 'invite';
    if (accountSelect) accountSelect.required = authMode === 'test';
    if (usernameInput) usernameInput.required = authMode === 'invite';
    if (regHint) regHint.hidden = authMode !== 'invite';
  }

  function applyOmokGate(open) {
    omokNewRooms = open !== false;
    if (playOmok) playOmok.disabled = !omokNewRooms;
    if (omokClosedNote) omokClosedNote.hidden = omokNewRooms;
    if (omokDesc) omokDesc.textContent = omokNewRooms ? OMOK_DESC_OPEN : OMOK_DESC_CLOSED;
  }

  async function ensureApi() {
    try {
      const { res, body } = await api('/health');
      if (!res.ok) throw new Error('down');
      if (apiBanner) apiBanner.hidden = true;
      applyAuthMode(body.authMode);
      applyOmokGate(body.omokNewRooms !== false);
      return body;
    } catch {
      if (apiBanner) {
        apiBanner.hidden = false;
        apiBanner.textContent =
          '로컬 오락실 서버가 꺼져 있어요. node server/local-lounge.cjs 로 켠 뒤 새로고침해 주세요. 혼자 연습은 아래에서 바로 열 수 있어요.';
      }
      return null;
    }
  }

  async function refreshMe() {
    const { res, body } = await api('/auth/me');
    if (!res.ok) {
      me = null;
      renderProfile();
      renderMyRoom();
      return null;
    }
    me = body;
    try {
      sessionStorage.setItem(NICK_KEY, me.nickname);
      if (me.username) sessionStorage.setItem(USER_KEY, me.username);
    } catch {}
    renderProfile();
    renderMyRoom();
    return me;
  }

  async function refreshRooms() {
    const { res, body } = await api('/rooms');
    if (!res.ok) return;
    renderRooms(body.rooms || []);
  }

  function promptEntry(forGame, gameType) {
    openGame = forGame;
    pendingGameType = gameType === 'omok' ? 'omok' : 'matgo';
    try {
      if (nickname) nickname.value = sessionStorage.getItem(NICK_KEY) || '';
      if (usernameInput) usernameInput.value = sessionStorage.getItem(USER_KEY) || '';
    } catch {}
    entry.showModal();
    if (authMode === 'invite') usernameInput?.focus();
    else (accountSelect || nickname)?.focus();
  }

  async function login() {
    const password = passwordInput?.value || '';
    const nick = (nickname?.value || '').trim();
    const invite = inviteFromLocation();
    const returnPath = invite
      ? `/lounge/?invite=${invite}`
      : returnFromLocation() || takeReturn();
    if (returnPath) saveReturn(returnPath);

    const payload = {
      password,
      nickname: nick,
      returnPath,
    };
    if (authMode === 'test') payload.accountId = accountSelect?.value || 'friend-a';
    else payload.username = (usernameInput?.value || '').trim();

    const { res, body } = await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const msg =
        authMode === 'invite'
          ? '로그인에 실패했어요. 계정 이름과 비밀번호를 확인해 주세요. 계정이 없으면 등록 초대가 필요해요.'
          : '로그인에 실패했어요. 합성 계정과 비밀번호를 확인해 주세요.';
      setStatus(body?.error === 'rate-limited' ? '잠시 후 다시 시도해 주세요.' : msg, 'error');
      return false;
    }
    me = {
      accountId: body.accountId,
      username: body.username,
      nickname: body.nickname,
      rooms: body.rooms || [],
    };
    try {
      sessionStorage.setItem(NICK_KEY, body.nickname);
      if (body.username) sessionStorage.setItem(USER_KEY, body.username);
    } catch {}
    renderProfile();
    renderMyRoom();
    entry.close();
    if (passwordInput) passwordInput.value = '';
    if (body.returnPath) {
      location.assign(body.returnPath);
      return true;
    }
    await refreshMe();
    await refreshRooms();
    if (openGame) await createAndEnter(pendingGameType);
    else if (invite) await acceptInvite(invite);
    return true;
  }

  async function logout() {
    await api('/auth/logout', { method: 'POST', body: '{}' });
    me = null;
    renderProfile();
    renderMyRoom();
    setStatus('로그아웃했어요.');
  }

  async function createAndEnter(gameType) {
    const type = gameType === 'omok' ? 'omok' : 'matgo';
    if (type === 'omok' && !omokNewRooms) {
      setStatus('오목 새 방은 잠시 준비 중이에요.', 'error');
      applyOmokGate(false);
      return;
    }
    const { res, body } = await api('/rooms', {
      method: 'POST',
      body: JSON.stringify({ gameType: type }),
    });
    if (!res.ok) {
      if (body?.error === 'omok-new-rooms-closed') {
        applyOmokGate(false);
        setStatus(body.message || '오목 새 방은 잠시 준비 중이에요.', 'error');
        return;
      }
      setStatus(
        body?.error === 'unknown-game-type' ? '알 수 없는 게임이에요.' : '방을 만들지 못했어요.',
        'error',
      );
      return;
    }
    location.assign(playHref(body.room));
  }

  async function acceptInvite(inviteToken) {
    const { res, body } = await api(`/invites/${inviteToken}`, { method: 'POST', body: '{}' });
    if (res.status === 401) {
      saveReturn(`/lounge/?invite=${inviteToken}`);
      setStatus(
        authMode === 'invite'
          ? '초대방을 열려면 먼저 로그인해 주세요. 계정이 없으면 등록 초대를 새 탭에서 사용한 뒤 이 링크를 다시 열어 주세요.'
          : '초대방을 열려면 먼저 로그인해 주세요.',
      );
      promptEntry(false);
      return;
    }
    if (res.status === 409 && body?.error === 'room-full') {
      setStatus('이미 두 자리가 찬 방이에요. 대기실로 돌아가요.', 'error');
      history.replaceState({}, '', './');
      await refreshRooms();
      return;
    }
    if (!res.ok) {
      setStatus('초대를 수락하지 못했어요.', 'error');
      return;
    }
    location.assign(playHref(body.room));
  }

  profile.addEventListener('click', () => {
    if (me) logout();
    else promptEntry(false);
  });

  document.querySelector('#cancel')?.addEventListener('click', () => entry.close());
  document.querySelector('#entryForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (nickname && !nickname.value.trim()) {
      nickname.setCustomValidity('닉네임을 입력해 주세요.');
      nickname.reportValidity();
      return;
    }
    nickname?.setCustomValidity('');
    await login();
  });

  async function startGame(gameType) {
    if (!(await ensureApi())) return;
    if (gameType === 'omok' && !omokNewRooms) {
      setStatus('오목 새 방은 잠시 준비 중이에요.', 'error');
      return;
    }
    if (!me) {
      promptEntry(true, gameType);
      return;
    }
    await createAndEnter(gameType);
  }

  play?.addEventListener('click', async (e) => {
    e.preventDefault();
    await startGame('matgo');
  });

  playOmok?.addEventListener('click', async (e) => {
    e.preventDefault();
    await startGame('omok');
  });

  invitePlay?.addEventListener('click', async (e) => {
    e.preventDefault();
    const invite = inviteFromLocation();
    if (!invite) return;
    if (!(await ensureApi())) return;
    if (!me) {
      saveReturn(`/lounge/?invite=${invite}`);
      promptEntry(false);
      return;
    }
    await acceptInvite(invite);
  });

  (async function boot() {
    const health = await ensureApi();
    if (!health) {
      renderProfile();
      return;
    }
    const modeInfo = await api('/auth/mode');
    if (modeInfo.body) applyAuthMode(modeInfo.body.mode);
    await refreshMe();
    await refreshRooms();
    const invite = inviteFromLocation();
    const ret = returnFromLocation();
    if (invitePlay) invitePlay.hidden = !invite;
    if (invite) {
      setStatus('초대 링크를 확인했어요. 로그인 후 같은 초대로 들어가요.');
      if (me) await acceptInvite(invite);
      else saveReturn(`/lounge/?invite=${invite}`);
    } else if (ret) {
      saveReturn(ret);
      if (me) location.assign(ret);
      else {
        setStatus('서버 재시작 시 다시 로그인할 수 있어요. 같은 계정으로 방·좌석이 복구돼요.');
        promptEntry(false);
      }
    }
  })();
})();
