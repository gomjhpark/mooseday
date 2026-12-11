// MooseDay 팀 서버: 회식 날짜 · 투표 · 알림. 앱 화면(public/)은 Cloudflare 가 직접 내려 주고 여기는 /api/* 만 받습니다.
// 모든 요청은 X-Team-Code 머리말의 팀 암호가 맞아야 합니다(암호는 TEAM_CODE 비밀값).
import { newVapidKey, vapidPublic, sendPush } from './webpush.js';

const KINDS = ['injured', 'cute', 'career'];
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const DOW = ['일', '월', '화', '수', '목', '금', '토'];

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});
const fail = (status, error) => json({ error }, status);
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const dateText = s => { const [, m, d] = s.split('-').map(Number); return `${m}월 ${d}일(${DOW[new Date(s + 'T00:00:00Z').getUTCDay()]})`; };

async function sameText(a, b) { // 글자 수나 앞부분 일치 여부가 시간 차이로 새지 않게 해시끼리 비교
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}

let ready = null; // 표는 처음 한 번만 만든다
const setup = db => ready = ready || db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS dinners (date TEXT PRIMARY KEY, kind TEXT NOT NULL)'),
  db.prepare('CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL)'),
  db.prepare('DROP TABLE IF EXISTS votes'), // 예전(투표 하나짜리) 표
  // 투표: type 은 date(회식 날짜, 확정하면 회식으로 공지) | text(점심 메뉴 같은 일반 투표). closed 는 마감한 시각(0 = 진행 중)
  db.prepare('CREATE TABLE IF NOT EXISTS polls (id TEXT PRIMARY KEY, title TEXT NOT NULL, type TEXT NOT NULL, options TEXT NOT NULL, multi INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL)'),
  db.prepare('CREATE TABLE IF NOT EXISTS pvotes (poll TEXT NOT NULL, voter TEXT NOT NULL, name TEXT NOT NULL, picks TEXT NOT NULL, PRIMARY KEY (poll, voter))'),
  db.prepare('CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
]).catch(e => { ready = null; throw e; });

const getConfig = async (db, key) => { const r = await db.prepare('SELECT value FROM config WHERE key = ?').bind(key).first(); return r ? JSON.parse(r.value) : null; };
const setConfig = (db, key, value) => db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').bind(key, JSON.stringify(value));

// 알림 서명용 열쇠: 처음 쓸 때 만들어 DB 에 넣어 둔다
let vapid = null;
async function vapidKey(db) {
  if (vapid) return vapid;
  if (!await getConfig(db, 'vapid')) {
    await db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').bind('vapid', JSON.stringify(await newVapidKey())).run();
  }
  return vapid = await getConfig(db, 'vapid');
}

async function state(db) {
  const [dinners, polls, votes, key] = await Promise.all([
    db.prepare('SELECT date, kind FROM dinners ORDER BY date').all(),
    db.prepare('SELECT * FROM polls ORDER BY closed > 0, created').all(),
    db.prepare('SELECT poll, voter, name, picks FROM pvotes').all(),
    vapidKey(db)
  ]);
  return {
    dinners: Object.fromEntries(dinners.results.map(r => [r.date, r.kind])),
    polls: polls.results.map(p => ({
      id: p.id, title: p.title, type: p.type, options: JSON.parse(p.options), multi: !!p.multi, closed: !!p.closed,
      votes: votes.results.filter(v => v.poll === p.id).map(v => ({ voter: v.voter, name: v.name, picks: JSON.parse(v.picks) }))
    })),
    pushKey: vapidPublic(key)
  };
}
const openPoll = async (db, id) => {
  const p = await db.prepare('SELECT * FROM polls WHERE id = ? AND closed = 0').bind(String(id || '')).first();
  return p && { ...p, options: JSON.parse(p.options) };
};
const dropPoll = (db, id) => [db.prepare('DELETE FROM pvotes WHERE poll = ?').bind(id), db.prepare('DELETE FROM polls WHERE id = ?').bind(id)];

// 팀 전체에 알림. 없어진 구독은 지운다. 돌려주는 값은 성공한 기기 수
async function notify(env, origin, body) {
  const db = env.DB;
  const [subs, key] = await Promise.all([db.prepare('SELECT endpoint, p256dh, auth FROM subs LIMIT 45').all(), vapidKey(db)]);
  const cache = {};
  const data = { title: 'MooseDay', body, url: origin + '/' };
  const results = await Promise.all(subs.results.map(async sub => {
    try {
      const status = await sendPush(sub, data, key, env.VAPID_SUBJECT || origin, cache);
      if (status === 404 || status === 410) await db.prepare('DELETE FROM subs WHERE endpoint = ?').bind(sub.endpoint).run();
      return status >= 200 && status < 300;
    } catch (e) { return false; }
  }));
  return results.filter(Boolean).length;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    if (!env.TEAM_CODE) return fail(503, '서버에 팀 암호가 아직 설정되지 않았습니다.');
    let code = '';
    try { code = decodeURIComponent(request.headers.get('X-Team-Code') || ''); } catch (e) {} // 한글 암호도 되도록 앱이 인코딩해서 보낸다
    if (!await sameText(code, env.TEAM_CODE)) return fail(401, '팀 암호가 맞지 않습니다.');

    const db = env.DB;
    await setup(db);
    const route = request.method + ' ' + url.pathname.slice(4);
    let body = {};
    if (request.method === 'POST') {
      try { body = await request.json(); } catch (e) { return fail(400, '요청 형식이 잘못되었습니다.'); }
      if (!body || typeof body !== 'object') return fail(400, '요청 형식이 잘못되었습니다.');
    }
    const done = async sent => json({ ...await state(db), sent });

    switch (route) {
      case 'GET /state':
        return done();

      // ── 회식 공지 · 취소 ──
      case 'POST /dinners': {
        if (!isDate(body.date) || !KINDS.includes(body.kind)) return fail(400, '날짜와 그림을 골라 주세요.');
        await db.prepare('INSERT OR REPLACE INTO dinners (date, kind) VALUES (?, ?)').bind(body.date, body.kind).run();
        return done(await notify(env, url.origin, `${dateText(body.date)} 회식이 잡혔어요.`));
      }
      case 'DELETE /dinners': {
        const date = url.searchParams.get('date');
        if (!isDate(date)) return fail(400, '날짜가 잘못되었습니다.');
        const r = await db.prepare('DELETE FROM dinners WHERE date = ?').bind(date).run();
        return done(r.meta.changes ? await notify(env, url.origin, `${dateText(date)} 회식이 취소됐어요.`) : 0);
      }

      // ── 투표 ──
      case 'POST /polls': {
        const type = body.type === 'date' ? 'date' : 'text';
        let options = [...new Set((Array.isArray(body.options) ? body.options : []).map(o => String(o).trim().slice(0, 20)).filter(Boolean))];
        if (type === 'date') options = options.filter(isDate).sort();
        if (options.length < 2 || options.length > 7) return fail(400, type === 'date' ? '후보 날짜를 2~7개 골라 주세요.' : '선택지를 2~7개 적어 주세요.');
        const title = type === 'date' ? '회식 날짜' : String(body.title || '').trim().slice(0, 30);
        if (!title) return fail(400, '투표 제목을 적어 주세요.');
        const old = Date.now() - 7 * 86400000; // 마감한 지 일주일 지난 투표는 이때 치운다
        await db.batch([
          db.prepare('DELETE FROM pvotes WHERE poll IN (SELECT id FROM polls WHERE closed > 0 AND closed < ?)').bind(old),
          db.prepare('DELETE FROM polls WHERE closed > 0 AND closed < ?').bind(old)
        ]);
        if ((await db.prepare('SELECT COUNT(*) AS n FROM polls').first()).n >= 10) return fail(400, '투표가 너무 많습니다. 끝난 투표를 지워 주세요.');
        await db.prepare('INSERT INTO polls (id, title, type, options, multi, created) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(crypto.randomUUID(), title, type, JSON.stringify(options), type === 'date' || body.multi ? 1 : 0, Date.now()).run();
        return done(await notify(env, url.origin, `투표가 열렸어요: ${title}`));
      }
      case 'POST /polls/vote': {
        const poll = await openPoll(db, body.poll);
        if (!poll) return fail(409, '이미 끝난 투표입니다.');
        const voter = String(body.voter || '').slice(0, 64), name = String(body.name || '').trim().slice(0, 12) || 'Anonymous';
        if (!voter) return fail(400, '요청 형식이 잘못되었습니다.');
        let picks = (Array.isArray(body.picks) ? body.picks : []).filter(o => poll.options.includes(o));
        if (!poll.multi) picks = picks.slice(0, 1);
        await (picks.length
          ? db.prepare('INSERT OR REPLACE INTO pvotes (poll, voter, name, picks) VALUES (?, ?, ?, ?)').bind(poll.id, voter, name, JSON.stringify(picks))
          : db.prepare('DELETE FROM pvotes WHERE poll = ? AND voter = ?').bind(poll.id, voter)).run();
        return done();
      }
      case 'POST /polls/confirm': { // 회식 날짜 투표: 고른 날을 회식으로 공지하고 투표는 치운다
        const poll = await openPoll(db, body.poll);
        if (!poll || poll.type !== 'date') return fail(409, '이미 끝난 투표입니다.');
        if (!poll.options.includes(body.date) || !KINDS.includes(body.kind)) return fail(400, '날짜와 그림을 골라 주세요.');
        await db.batch([db.prepare('INSERT OR REPLACE INTO dinners (date, kind) VALUES (?, ?)').bind(body.date, body.kind), ...dropPoll(db, poll.id)]);
        return done(await notify(env, url.origin, `투표 결과, 회식은 ${dateText(body.date)}로 확정됐어요.`));
      }
      case 'POST /polls/close': { // 마감: 결과를 남겨 두고 팀에 알린다
        const poll = await openPoll(db, body.poll);
        if (!poll) return fail(409, '이미 끝난 투표입니다.');
        const votes = (await db.prepare('SELECT picks FROM pvotes WHERE poll = ?').bind(poll.id).all()).results.map(v => JSON.parse(v.picks));
        const count = o => votes.filter(p => p.includes(o)).length;
        const best = Math.max(...poll.options.map(count));
        const label = o => poll.type === 'date' ? dateText(o) : o;
        await db.prepare('UPDATE polls SET closed = ? WHERE id = ?').bind(Date.now(), poll.id).run();
        return done(await notify(env, url.origin, best
          ? `투표 마감: ${poll.title} → ${poll.options.filter(o => count(o) === best).map(label).join(', ')} (${best}표)`
          : `투표 마감: ${poll.title} (투표한 사람이 없어요)`));
      }
      case 'POST /polls/delete':
        await db.batch(dropPoll(db, String(body.poll || '')));
        return done();

      // ── 알림 받을 기기 ──
      case 'POST /subscribe': {
        const keys = body.keys || {};
        let host = '';
        try { const u = new URL(body.endpoint); if (u.protocol === 'https:') host = u.hostname; } catch (e) {}
        if (!PUSH_HOSTS.test(host) || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return fail(400, '알림 정보가 잘못되었습니다.');
        await db.prepare('INSERT OR REPLACE INTO subs (endpoint, p256dh, auth) VALUES (?, ?, ?)').bind(body.endpoint, keys.p256dh, keys.auth).run();
        return json({ ok: true });
      }
      case 'POST /unsubscribe':
        await db.prepare('DELETE FROM subs WHERE endpoint = ?').bind(String(body.endpoint || '')).run();
        return json({ ok: true });
    }
    return fail(404, '없는 주소입니다.');
  }
};
