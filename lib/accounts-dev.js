// Local development implementation of the accounts API (same contract as
// backend/aws/lambda, the production Lambda). Stores data in data/accounts.json.
// Accounts are leaderboard identities: guests show as guest_<hex>, registered players as their username.
//
//   accounts 1──n devices      accounts 1──n scores
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { guestName, checkUsername, checkBoard, boardAllowed, firstWins, achievedAt, guestWins, isCurrent, replayOf, noInput, boardDocument, MAX_SCORE, TOP, AROUND, HttpError as CoreHttpError } from '../backend/aws/lambda/core.mjs';

export function createDevAccounts(file, { clock = Date.now, games = null, boards = {} } = {}) {
  let db = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { accounts: {}, devices: {} };
  db.scores ??= []; // {accountId, gameId, board, score, name, at}
  db.archived ??= {}; // '<game>#<board>' -> key
  delete db.claims; // purchases are owned by the store account, not by game accounts
  const persist = () => writeFileSync(file, JSON.stringify(db, null, 2));
  const id = (p) => p + '_' + randomBytes(9).toString('base64url');
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const now = () => new Date().toISOString();

  function hashPw(pw) { const salt = randomBytes(16); return salt.toString('hex') + ':' + scryptSync(pw, salt, 32).toString('hex'); }
  function checkPw(pw, stored) {
    const [salt, h] = String(stored || '').split(':');
    if (!salt || !h) return false;
    const a = scryptSync(pw, Buffer.from(salt, 'hex'), 32), b = Buffer.from(h, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
  function newAccount() { const a = { id: id('acc'), kind: 'temp', email: null, name: guestName(), createdAt: now() }; db.accounts[a.id] = a; return a; }
  function ensureName(a) { a.name = a.username || a.name || guestName(); return a.name; }
  function meFor(dev) {
    const a = db.accounts[dev.accountId];
    ensureName(a);
    return {
      account: { id: a.id, kind: a.kind, name: a.name, username: a.username ?? null, email: a.email ?? null },
      devices: Object.values(db.devices).filter((d) => d.accountId === a.id)
        .map((d) => ({ id: d.id, platform: d.platform, name: d.name, lastSeen: d.lastSeen, current: d.id === dev.id })),
    };
  }
  // Login on a guest phone: guest scores join the account (guestWins decides boards both played).
  function mergeGuestInto(fromId, targetId) {
    const from = db.accounts[fromId], target = db.accounts[targetId];
    if (!from || from.kind !== 'temp' || fromId === targetId) return;
    const name = ensureName(target);
    for (const s of db.scores.filter((s) => s.accountId === fromId)) {
      const t = db.scores.find((x) => x.accountId === targetId && x.gameId === s.gameId && x.board === s.board);
      const shown = isCurrent(s.board, clock()) ? name : s.name; // closed days keep their name
      if (!t) Object.assign(s, { accountId: targetId, name: shown });
      else if (guestWins(s.board, { score: s.score, at: s.at }, { score: t.score, at: t.at })) Object.assign(t, { score: s.score, at: s.at, name: shown });
    }
    db.scores = db.scores.filter((s) => s.accountId !== fromId);
    if (!Object.values(db.devices).some((d) => d.accountId === fromId)) delete db.accounts[fromId];
  }
  function standing(gameId, board, score) {
    const list = db.scores.filter((s) => s.gameId === gameId && s.board === board);
    return { rank: list.filter((s) => s.score > score).length + 1, total: list.length };
  }

  class HttpError extends Error { constructor(status, msg, code) { super(msg); this.status = status; this.code = code; } }

  function auth(headers) {
    const t = (headers.authorization || '').replace(/^Bearer /, '');
    const dev = t && Object.values(db.devices).find((d) => d.tokenHash === sha(t));
    if (!dev || !db.accounts[dev.accountId]) throw new HttpError(401, 'unknown device', 'unauthorized');
    dev.lastSeen = now();
    return dev;
  }

  // (method, path, headers, body) -> {status, body}
  function handle(method, path, headers, body = {}) {
    try {
      const r = route(method, path, headers, body || {});
      persist();
      return { status: 200, body: r };
    } catch (e) {
      if (e instanceof HttpError || e instanceof CoreHttpError) return { status: e.status, body: { error: e.message, code: e.code } };
      throw e;
    }
  }

  function route(method, path, headers, body) {
    if (method === 'POST' && path === '/devices') {
      const a = newAccount();
      const token = randomBytes(32).toString('base64url');
      const d = { id: id('dev'), accountId: a.id, tokenHash: sha(token), platform: String(body.platform || 'web').slice(0, 20), name: String(body.name || '').slice(0, 60), createdAt: now(), lastSeen: now() };
      db.devices[d.id] = d;
      return { deviceToken: token, me: meFor(d) };
    }
    const dev = auth(headers);
    const acc = db.accounts[dev.accountId];

    if (method === 'GET' && path === '/me') return meFor(dev);
    if (path === '/claims') throw new HttpError(410, 'purchases are restored from the App Store or Google Play', 'gone');

    if (method === 'POST' && path === '/account/register') {
      if (acc.kind === 'registered') throw new HttpError(400, 'already registered', 'already_registered');
      const username = checkUsername(body.username);
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email) || String(body.password || '').length < 8) throw new HttpError(400, 'valid email and 8+ char password required', 'bad_request');
      if (Object.values(db.accounts).some((a) => (a.username || '').toLowerCase() === username.toLowerCase())) throw new HttpError(409, 'username already taken', 'username_taken');
      if (Object.values(db.accounts).some((a) => a.email === email)) throw new HttpError(409, 'email already registered', 'email_taken');
      Object.assign(acc, { kind: 'registered', email, username, name: username, passwordHash: hashPw(body.password), registeredAt: now() });
      // Promotion: find and replace on current boards only; closed days keep the name they were played under.
      for (const s of db.scores) if (s.accountId === acc.id && isCurrent(s.board, clock())) s.name = username;
      return meFor(dev);
    }

    if (method === 'POST' && path === '/account/login') {
      const login = String(body.login ?? body.email ?? body.username ?? '').trim().toLowerCase();
      const target = Object.values(db.accounts).find((a) => a.kind === 'registered' && (login.includes('@') ? a.email === login : (a.username || '').toLowerCase() === login));
      if (!target || !checkPw(String(body.password || ''), target.passwordHash)) throw new HttpError(401, 'wrong login or password', 'bad_credentials');
      const old = dev.accountId;
      dev.accountId = target.id;
      mergeGuestInto(old, target.id);
      return meFor(dev);
    }

    if (method === 'POST' && path === '/account/logout') {
      if (acc.kind !== 'registered') throw new HttpError(400, 'not logged in', 'not_registered');
      dev.accountId = newAccount().id;
      return meFor(dev);
    }

    // Leaderboards: same contract as backend/aws/lambda/core.mjs (any gameId is accepted here).
    if (method === 'POST' && path === '/scores') {
      const { gameId, board, score } = body;
      if (typeof gameId !== 'string' || !/^[\w-]{1,64}$/.test(gameId) || (games && !games.includes(gameId))) throw new HttpError(400, 'unknown game', 'unknown_game');
      checkBoard(board, clock(), true);
      if (!boardAllowed(boards[gameId], board)) throw new HttpError(400, 'unknown board', 'unknown_board');
      if (!Number.isInteger(score) || score < 0 || score > MAX_SCORE) throw new HttpError(400, 'invalid score', 'bad_request');
      const name = ensureName(acc), at = achievedAt(body.achievedAt, clock());
      if (noInput(board, body.replay)) return { board, name, score, rank: 0, total: db.scores.filter((x) => x.gameId === gameId && x.board === board).length, unranked: true };
      let s = db.scores.find((x) => x.accountId === acc.id && x.gameId === gameId && x.board === board);
      if (!s) { db.scores.push(s = { accountId: acc.id, gameId, board, score, name, at }); const rp = replayOf(board, body.replay); if (rp) s.rp = rp; }
      else if (score > s.score && !firstWins(board)) Object.assign(s, { score, name, at }); // daily: first score stands
      else s.name = name;
      return { board, name, score: s.score, ...standing(gameId, board, s.score) };
    }
    let sm;
    if (method === 'GET' && (sm = path.match(/^\/scores\/([\w-]{1,64})\/([^/?]{1,60})$/))) {
      const gameId = sm[1], board = decodeURIComponent(sm[2]);
      checkBoard(board, clock(), false);
      const list = db.scores.filter((s) => s.gameId === gameId && s.board === board).sort((a, b) => b.score - a.score);
      let rank = 0;
      const top = list.slice(0, TOP).map((s, i) => {
        if (i === 0 || s.score !== list[i - 1].score) rank = i + 1;
        return { rank, name: s.name, score: s.score, me: s.accountId === acc.id };
      });
      const mine = list.find((s) => s.accountId === acc.id);
      if (!mine) return { board, total: list.length, top, me: null, around: [] };
      // Same window as the Lambda: up to AROUND closest scores above and below, plus ties.
      const rankOf = (s) => standing(gameId, board, s).rank, myRank = rankOf(mine.score);
      const above = list.filter((s) => s.score > mine.score).slice(-AROUND);
      const tied = list.filter((s) => s.score === mine.score && s !== mine).slice(0, AROUND);
      const below = list.filter((s) => s.score < mine.score).slice(0, AROUND);
      const around = [
        ...above.map((s) => ({ rank: rankOf(s.score), name: s.name, score: s.score, me: false })),
        { rank: myRank, name: mine.name, score: mine.score, me: true },
        ...tied.map((s) => ({ rank: myRank, name: s.name, score: s.score, me: false })),
        ...below.map((s) => ({ rank: rankOf(s.score), name: s.name, score: s.score, me: false })),
      ];
      return { board, total: list.length, top, me: { name: mine.name, score: mine.score, rank: myRank }, around };
    }

    let m;
    if (method === 'DELETE' && (m = path.match(/^\/devices\/([\w-]+)$/))) {
      const other = db.devices[m[1]];
      if (!other || other.accountId !== acc.id) throw new HttpError(404, 'no such device', 'not_found');
      if (other.id === dev.id) throw new HttpError(400, 'use logout for this phone', 'bad_request');
      delete db.devices[other.id];
      return meFor(dev);
    }

    if (method === 'DELETE' && path === '/account') {
      for (const d of Object.values(db.devices)) if (d.accountId === acc.id) delete db.devices[d.id];
      db.scores = db.scores.filter((s) => s.accountId !== acc.id);
      delete db.accounts[acc.id];
      return { deleted: true };
    }
    throw new HttpError(404, 'not found', 'not_found');
  }

  // Same as the Lambda's archive(): closed daily boards (2-8 days old) of `games`, once each.
  function archive(put, nowMs = clock()) {
    const DAY = 86400000, today = Math.floor(nowMs / DAY) * DAY, written = [];
    for (const gameId of games || []) {
      for (let k = 2; k <= 8; k++) {
        const date = new Date(today - k * DAY).toISOString().slice(0, 10), board = 'daily:' + date, mark = gameId + '#' + board;
        if (mark in db.archived) continue;
        const rows = db.scores.filter((s) => s.gameId === gameId && s.board === board).sort((a, b) => b.score - a.score)
          .map((s) => ({ name: s.name, score: s.score, at: s.at ?? null }));
        const key = 'daily/' + gameId + '/' + date + '.json';
        if (rows.length) { put(key, JSON.stringify(boardDocument(gameId, board, rows, now()))); written.push(key); }
        db.archived[mark] = rows.length ? key : null;
      }
    }
    persist();
    return written;
  }

  return { handle, archive, dump: () => db };
}
