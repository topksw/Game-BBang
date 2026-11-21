'use strict';
/**
 * 빵빵즈 2인 오목 — 서버 권위 규칙.
 * 15×15, 흑 선공, 가로·세로·대각 5개 이상이면 승, 빈자리 없으면 무승부.
 * 첫 판 좌석0(방장) 흑, 재대국 시 선공 교대.
 */
const SIZE = 15;
const CELLS = SIZE * SIZE;
const DIRS = Object.freeze([
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
]);

function newGame(names, blackSeat = 0) {
  const bs = blackSeat === 1 ? 1 : 0;
  return {
    revision: 0,
    names: [String(names?.[0] || '').slice(0, 8), String(names?.[1] || '').slice(0, 8)],
    round: 1,
    board: Array(CELLS).fill(null),
    blackSeat: bs,
    turn: bs,
    phase: 'play',
    last: null,
    winLine: null,
    result: null,
    ready: [false, false],
  };
}

function colorOf(st, seat) {
  return seat === st.blackSeat ? 'black' : 'white';
}

function winningLine(st, index) {
  const color = st.board[index];
  if (!color) return [];
  const row = Math.floor(index / SIZE);
  const col = index % SIZE;
  for (const [dy, dx] of DIRS) {
    const line = [index];
    for (const sign of [-1, 1]) {
      for (let step = 1; step < SIZE; step++) {
        const r = row + dy * step * sign;
        const c = col + dx * step * sign;
        if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) break;
        const i = r * SIZE + c;
        if (st.board[i] !== color) break;
        line.push(i);
      }
    }
    if (line.length >= 5) return line;
  }
  return [];
}

function place(st, seat, index) {
  if (!st || st.phase !== 'play') return false;
  if (seat !== 0 && seat !== 1) return false;
  if (seat !== st.turn) return false;
  if (!Number.isInteger(index) || index < 0 || index >= CELLS) return false;
  if (st.board[index] != null) return false;

  st.board[index] = colorOf(st, seat);
  st.last = index;
  const line = winningLine(st, index);
  if (line.length) {
    st.phase = 'end';
    st.winLine = line;
    st.result = { w: seat, kind: 'win' };
    st.ready = [false, false];
    return true;
  }
  if (st.board.every((c) => c != null)) {
    st.phase = 'end';
    st.winLine = null;
    st.result = { w: null, kind: 'draw' };
    st.ready = [false, false];
    return true;
  }
  st.turn = 1 - st.turn;
  return true;
}

function rematch(st) {
  const nextBlack = 1 - st.blackSeat;
  st.board = Array(CELLS).fill(null);
  st.blackSeat = nextBlack;
  st.turn = nextBlack;
  st.phase = 'play';
  st.last = null;
  st.winLine = null;
  st.result = null;
  st.ready = [false, false];
  st.round += 1;
}

function reduceAction(st, seat, action) {
  if (!st || !action || (seat !== 0 && seat !== 1) || typeof action.type !== 'string') return false;
  if (action.type === 'place') return place(st, seat, action.i);
  if (action.type === 'next' && st.phase === 'end' && !st.ready[seat]) {
    st.ready[seat] = true;
    if (st.ready.every(Boolean)) rematch(st);
    return true;
  }
  return false;
}

function validState(st) {
  try {
    if (!st) return false;
    const pair = (a, f) => Array.isArray(a) && a.length === 2 && a.every(f);
    const actor = (p) => p === 0 || p === 1;
    const stone = (c) => c === null || c === 'black' || c === 'white';
    if (!pair(st.names, (n) => typeof n === 'string' && n.length <= 8)) return false;
    if (!Number.isSafeInteger(st.revision) || st.revision < 0) return false;
    if (!Number.isSafeInteger(st.round) || st.round < 1) return false;
    if (!Array.isArray(st.board) || st.board.length !== CELLS || !st.board.every(stone)) return false;
    if (!actor(st.blackSeat) || !actor(st.turn)) return false;
    if (!['play', 'end'].includes(st.phase)) return false;
    if (!(st.last === null || (Number.isInteger(st.last) && st.last >= 0 && st.last < CELLS))) return false;
    if (st.last != null && st.board[st.last] == null) return false;
    if (!pair(st.ready, (x) => typeof x === 'boolean')) return false;
    if (st.phase === 'play') {
      if (st.result !== null || st.winLine !== null) return false;
      if (st.ready.some(Boolean)) return false;
    } else {
      const r = st.result;
      if (!r || (r.kind !== 'win' && r.kind !== 'draw')) return false;
      if (r.kind === 'win') {
        if (!actor(r.w)) return false;
        if (!Array.isArray(st.winLine) || st.winLine.length < 5) return false;
        if (!st.winLine.every((i) => Number.isInteger(i) && i >= 0 && i < CELLS && st.board[i] === colorOf(st, r.w)))
          return false;
      } else if (r.w !== null || st.winLine !== null) return false;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  SIZE,
  CELLS,
  newGame,
  place,
  reduceAction,
  validState,
  colorOf,
  winningLine,
};
