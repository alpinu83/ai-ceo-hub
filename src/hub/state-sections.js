// hub/state-sections.js: 화면용 상태의 구역별 해시·변경분 (GET /api/state와 POST 응답이 같은 계산을 씀)
import crypto from 'node:crypto';

// 감시·접속·사용량 보고의 '시각 기록'만 바뀐 것은 변경으로 보지 않음 (접속 중 여부만 봄)
const ONLINE_MS = 5 * 60 * 1000;
const TIME_KEYS = /^(lastSeenAt|lastRunAt|lastCheckAt|lastCheckedAt|lastTickAt|lastPollAt|updatedAt|at|sinceSnapshot|checkedAt|agyLastSeenAt|geminiAppLastSeenAt)$/;
const SPLIT = new Set(['tasks', 'outsourcing', 'approvals']);

function dropTimes(v, nowMs, depth = 0) {
  if (Array.isArray(v)) return v.map((x) => dropTimes(x, nowMs, depth + 1));
  if (!v || typeof v !== 'object' || depth > 6) return v;
  const o = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'lastSeenAt') o.online = nowMs - (Date.parse(x || '') || 0) < ONLINE_MS;
    else if (!TIME_KEYS.test(k)) o[k] = dropTimes(x, nowMs, depth + 1);
  }
  return o;
}

const hashOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v === undefined ? null : v)).digest('hex').slice(0, 12);

/** payload(화면용 상태) → { etag, sectionHashes, sectionValues } */
export function computeStateSections(payload = {}) {
  const nowMs = Date.now();
  const dt = (v) => dropTimes(v, nowMs);
  const hashInput = {
    ...payload,
    settings: payload.settings ? { ...payload.settings, opsWatchdog: dt(payload.settings.opsWatchdog) } : payload.settings,
    agentConnections: dt(payload.agentConnections),
    subscriptionSnapshots: dt(payload.subscriptionSnapshots),
    subscriptionUsage: dt(payload.subscriptionUsage),
    aiHealth: dt(payload.aiHealth),
    leadDesk: dt(payload.leadDesk),
    leadState: dt(payload.leadState)
  };
  for (const k of ['settings', 'agentConnections', 'subscriptionSnapshots', 'subscriptionUsage', 'aiHealth', 'leadDesk', 'leadState']) {
    if (!(k in payload)) delete hashInput[k];
  }
  const etag = `W/"${crypto.createHash('sha256').update(JSON.stringify(hashInput)).digest('hex').slice(0, 16)}"`;
  const sectionValues = {};
  const sectionHashes = {};
  for (const k of Object.keys(payload)) {
    if (k.startsWith('__')) continue;
    if (SPLIT.has(k) && Array.isArray(payload[k])) {
      const arr = payload[k];
      const hArr = Array.isArray(hashInput[k]) ? hashInput[k] : arr;
      sectionValues[`${k}~a`] = arr.filter((x) => !x?._slim);
      sectionValues[`${k}~o`] = arr.filter((x) => x?._slim);
      sectionHashes[`${k}~a`] = hashOf(hArr.filter((x) => !x?._slim));
      sectionHashes[`${k}~o`] = hashOf(hArr.filter((x) => x?._slim));
    } else {
      sectionValues[k] = payload[k];
      sectionHashes[k] = hashOf(hashInput[k]);
    }
  }
  return { etag, sectionHashes, sectionValues };
}

export function parseHave(raw = '') {
  const have = {};
  for (const part of String(raw || '').split(',')) {
    const i = part.lastIndexOf(':');
    if (i > 0) have[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return have;
}

/**
 * POST 응답 변경분 (12/2 대역폭): 화면이 x-state-have 헤더로 가진 구역 해시를 보내면
 * 응답의 state(전체, gzip 약 0.9MB)를 바뀐 구역만 담은 { __delta, partial, hashes, sections }로 바꿈.
 * 헤더가 없는 호출(MCP·봇·테스트)은 전과 같이 전체 state.
 */
export function postStateDelta() {
  return async (c, next) => {
    await next();
    const haveRaw = c.req.header('x-state-have');
    if (!haveRaw || c.req.method === 'GET' || c.req.method === 'OPTIONS') return;
    const res = c.res;
    if (res.status >= 400 || !/json/i.test(res.headers.get('content-type') || '')) return;
    let data;
    try {
      data = await res.clone().json();
    } catch {
      return;
    }
    if (!data || typeof data !== 'object' || !data.state || typeof data.state !== 'object' || Array.isArray(data.state) || data.state.__delta) return;
    const have = parseHave(haveRaw);
    const { sectionHashes, sectionValues } = computeStateSections(data.state);
    const sections = {};
    for (const [k, h] of Object.entries(sectionHashes)) if (have[k] !== h) sections[k] = sectionValues[k];
    const body = JSON.stringify({ ...data, state: { __delta: true, partial: true, hashes: sectionHashes, sections, removed: [] } });
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
  };
}
