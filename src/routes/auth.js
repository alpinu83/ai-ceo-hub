// routes/auth.js: server.js에서 분리 (HTTP 라우트)
import crypto from 'node:crypto';
import { appendLog, loadDb, saveDb, uid } from '../store.js';
import { publicBaseUrl } from '../outsourcing.js';

// Optional CEO admin lock: set CEO_ADMIN_KEY on the server to require the key for every /api call
// except health checks and endpoints that carry their own token (agent inbox, MCP, Telegram webhook secret).
export const CEO_ADMIN_KEY = String(process.env.CEO_ADMIN_KEY || '').trim();

export const ADMIN_OPEN_PATHS = [
  /^\/api\/health$/,
  /^\/api\/push\/public-key$/,
  /^\/api\/agent-inbox\//,
  /^\/api\/telegram\/webhook$/,
  /^\/api\/mcp(\/info)?$/,
  /^\/api\/auth\/telegram-(request|verify)$/,
  /^\/api\/outsourcing/,
  /^\/api\/lead-jobs/,
  /^\/api\/ops\/usage-snapshot$/, // 라우트에서 CEO 키 또는 MCP 토큰을 직접 확인 (src/routes/usage.js)
  /^\/api\/shorts\/hook\//
];

export function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// Telegram login: issued ONLY when the CEO sends /login from their verified Telegram chat (never via unauthenticated web POST).
export const telegramLogins = new Map();
// id -> { token, code, expiresAt, attempts }
export let lastTelegramLoginAt = 0;

// Global brute-force guard for the 6-digit Telegram login code: 10 wrong codes in an hour locks Telegram login for an hour.
export const telegramLoginGuard = { fails: [], lockedUntil: 0 };

export function telegramLoginLocked(now = Date.now()) {
  telegramLoginGuard.fails = telegramLoginGuard.fails.filter((t) => now - t < 60 * 60 * 1000);
  return telegramLoginGuard.lockedUntil > now;
}

let lastBlockedReqLogAt = 0;
let lastVerifyFailLogAt = 0;

function requestClientMeta(c) {
  const xff = String(c.req.header('x-forwarded-for') || '').split(',')[0].trim();
  const ip = xff || String(c.req.header('x-real-ip') || c.req.header('cf-connecting-ip') || 'unknown').trim();
  const origin = String(c.req.header('origin') || c.req.header('referer') || '').trim().slice(0, 120);
  const ua = String(c.req.header('user-agent') || 'unknown').trim().slice(0, 140);
  return { ip, origin, ua };
}

/**
 * 대표님 본인의 텔레그램 채팅방(/login)에서만 1회용 로그인 코드·링크를 발급합니다.
 * 외부 스캐너·크롤러가 웹에서 텔레그램 알림을 울리는 스팸을 원천 차단합니다.
 */
export function issueTelegramLogin({ force = false, webUrl = 'https://alpinu83.github.io/ai-ceo-hub/' } = {}) {
  if (!CEO_ADMIN_KEY && !force) {
    return {
      ok: true,
      unlocked: true,
      message: '현재 서버에 관리자 잠금(CEO_ADMIN_KEY)이 설정되어 있지 않아 별도 로그인 없이 바로 접속할 수 있습니다.'
    };
  }
  const now = Date.now();
  if (telegramLoginLocked(now)) {
    return {
      ok: false,
      locked: true,
      message: '로그인 오입력 시도가 너무 많아 1시간 동안 텔레그램 로그인이 잠겼습니다. 잠시 후 다시 시도하거나 관리자 키를 직접 입력해 주세요.'
    };
  }
  lastTelegramLoginAt = now;
  for (const [id, v] of telegramLogins) if (v.expiresAt < now) telegramLogins.delete(id);
  const token = crypto.randomBytes(24).toString('hex');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  telegramLogins.set(uid('login'), { token, code, expiresAt: now + 10 * 60 * 1000, attempts: 0 });
  const pagesBase = String(webUrl || 'https://alpinu83.github.io/ai-ceo-hub/').replace(/\/?$/, '/');
  const renderBase = String(publicBaseUrl() || 'https://ai-ceo-hub.onrender.com').replace(/\/$/, '');
  const pagesLink = `${pagesBase}#login=${token}`;
  const renderLink = `${renderBase}/#login=${token}`;
  const message = [
    `<b>🔐 CEO Office 로그인 (/login 발급)</b>`,
    `로그인 코드: <code>${code}</code>`,
    `• 앱 바로 로그인: ${pagesLink}`,
    `• 서버 직접 로그인: ${renderLink}`,
    `(10분 유효 · 1회용. 웹에 코드를 입력하거나 위 링크를 누르면 바로 로그인됩니다.)`
  ].join('\n');
  return { ok: true, token, code, pagesLink, renderLink, message };
}

export function registerAuthRoutes(app) {
  app.use('/api/*', async (c, next) => {
    if (!CEO_ADMIN_KEY || c.req.method === 'OPTIONS') return next();
    const pathname = new URL(c.req.url).pathname;
    if (ADMIN_OPEN_PATHS.some((re) => re.test(pathname))) return next();
    if (safeEqual(c.req.header('x-ceo-key'), CEO_ADMIN_KEY)) return next();
    return c.json({ error: 'CEO 관리자 키가 필요합니다.', code: 'CEO_KEY_REQUIRED' }, 401);
  });

  // 보안 강화: 비인증 웹 요청으로 대표님 텔레그램에 로그인 알림을 울리는 스팸 원천 차단
  app.post('/api/auth/telegram-request', async (c) => {
    const now = Date.now();
    const { ip, origin, ua } = requestClientMeta(c);
    if (now - lastBlockedReqLogAt > 60 * 1000) {
      lastBlockedReqLogAt = now;
      try {
        const db = loadDb();
        appendLog(
          db,
          '보안 · 로그인',
          `웹 비인증 텔레그램 로그인 요청 차단 (IP: ${ip}${origin ? `, 출처: ${origin}` : ''}, UA: ${ua})`,
          'warning'
        );
        saveDb(db);
      } catch {
        // ignore log failure
      }
    }
    return c.json(
      {
        ok: false,
        code: 'TELEGRAM_BOT_LOGIN_ONLY',
        error: '보안상 웹에서는 텔레그램 로그인 알림을 보낼 수 없습니다. 텔레그램 봇에 /login 을 입력해 1회용 코드나 링크를 받아 주세요.'
      },
      403
    );
  });

  app.post('/api/auth/telegram-verify', async (c) => {
    if (!CEO_ADMIN_KEY) return c.json({ ok: true, key: '' });
    const body = await c.req.json().catch(() => ({}));
    const token = String(body.token || '').trim();
    const code = String(body.code || '').replace(/\D/g, '');
    const now = Date.now();
    const { ip, ua } = requestClientMeta(c);
    if (telegramLoginLocked(now)) {
      return c.json({ ok: false, error: '로그인 시도가 너무 많아 1시간 동안 텔레그램 로그인이 잠겼습니다.' }, 429);
    }
    for (const [id, v] of telegramLogins) {
      if (v.expiresAt < now || v.attempts >= 5) {
        telegramLogins.delete(id);
        continue;
      }
      if ((token && safeEqual(token, v.token)) || (code && safeEqual(code, v.code))) {
        telegramLogins.delete(id);
        try {
          const db = loadDb();
          appendLog(db, '보안 · 로그인', `텔레그램 1회용 로그인 성공 (IP: ${ip}, UA: ${ua})`, 'success');
          saveDb(db);
        } catch {
          // ignore
        }
        return c.json({ ok: true, key: CEO_ADMIN_KEY });
      }
    }
    if (code) for (const v of telegramLogins.values()) v.attempts += 1;
    if (code || token) {
      telegramLoginGuard.fails.push(now);
      if (telegramLoginGuard.fails.length >= 10) {
        telegramLoginGuard.lockedUntil = now + 60 * 60 * 1000;
        telegramLogins.clear();
      }
      if (now - lastVerifyFailLogAt > 30 * 1000) {
        lastVerifyFailLogAt = now;
        try {
          const db = loadDb();
          appendLog(
            db,
            '보안 · 로그인',
            `텔레그램 로그인 검증 실패 (${telegramLoginGuard.fails.length}회/1시간, IP: ${ip}, UA: ${ua})`,
            'warning'
          );
          saveDb(db);
        } catch {
          // ignore
        }
      }
    }
    return c.json({ ok: false, error: '코드가 맞지 않거나 만료됐습니다. 텔레그램 봇에 /login 을 다시 입력해 주세요.' }, 401);
  });
}
