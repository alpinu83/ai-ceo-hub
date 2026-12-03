// hub/state-sections.js: 화면용 상태의 구역별 해시·변경분 (GET /api/state와 POST 응답이 같은 계산을 씀)
import crypto from 'node:crypto';
import { liteItemForList } from '../store.js';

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

// ---- 12/3 대역폭: 항목 단위 동기화 (POST /api/state/sync) ----
// 구역 단위(12/2)는 작업 1건만 바뀌어도 작업 목록 전체(gzip 약 485KB)를 다시 보냈음.
// 이제 화면은 컬렉션마다 {id: 해시}를 요청 본문으로 보내고(들어오는 트래픽은 무료), 서버는 바뀐 항목·지운 id·순서가 바뀐 경우의 id 목록만 돌려줌.
export const SYNC_COLLECTIONS = ['tasks', 'outsourcing', 'approvals', 'missions', 'messages', 'logs', 'routines', 'agents', 'leadJobs'];
const LITE_KINDS = new Set(['tasks', 'outsourcing', 'approvals', 'missions']);
const hasId = (x) => Boolean(x) && typeof x === 'object' && (typeof x.id === 'string' || typeof x.id === 'number');

/** 화면 목록용: 업무·협업·결재·미션의 긴 본문을 300자 미리보기로 (열 때 /api/items로 전문) */
export function liteCollections(payload = {}) {
  const out = { ...payload };
  for (const k of LITE_KINDS) if (Array.isArray(out[k])) out[k] = out[k].map((x) => liteItemForList(k, x));
  return out;
}

/** payload(화면용 상태) + 화면이 가진 해시 → 바뀐 것만 */
export function buildStateSync(payload = {}, req = {}) {
  const haveSec = req && typeof req.sections === 'object' && req.sections ? req.sections : {};
  const haveItems = req && typeof req.items === 'object' && req.items ? req.items : {};
  const haveOrders = req && typeof req.orders === 'object' && req.orders ? req.orders : {};
  const itemCols = SYNC_COLLECTIONS.filter((k) => Array.isArray(payload[k]) && payload[k].every(hasId));
  const nonCol = {};
  for (const k of Object.keys(payload)) if (!itemCols.includes(k) && !k.startsWith('__')) nonCol[k] = payload[k];
  const { sectionHashes, sectionValues } = computeStateSections(nonCol);
  const sections = {};
  const changedHashes = {};
  for (const [k, h] of Object.entries(sectionHashes)) {
    if (haveSec[k] !== h) {
      sections[k] = sectionValues[k];
      changedHashes[k] = h;
    }
  }
  const removedSections = Object.keys(haveSec).filter((k) => !(k in sectionHashes));
  let changed = Object.keys(sections).length + removedSections.length;
  const items = {};
  const sizes = {};
  for (const col of itemCols) {
    const have = haveItems[col] && typeof haveItems[col] === 'object' ? haveItems[col] : {};
    const seen = new Set();
    const ids = [];
    const upsert = [];
    for (const raw of payload[col]) {
      const id = String(raw.id);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      const lite = LITE_KINDS.has(col) ? liteItemForList(col, raw) : raw;
      const h = hashOf(lite).slice(0, 10);
      if (have[id] !== h) upsert.push({ ...lite, _h: h });
    }
    const remove = Object.keys(have).filter((id) => !seen.has(id));
    const oh = hashOf(ids).slice(0, 10);
    const entry = {};
    if (upsert.length) entry.upsert = upsert;
    if (remove.length) entry.remove = remove;
    if (haveOrders[col] !== oh) {
      entry.order = ids;
      entry.oh = oh;
    }
    if (Object.keys(entry).length) {
      items[col] = entry;
      changed += upsert.length + remove.length + (entry.order ? 1 : 0);
      if (upsert.length) sizes[col] = JSON.stringify(upsert).length;
    }
  }
  return { sync: 1, changed, sections, sectionHashes: changedHashes, removedSections, items, _sizes: sizes };
}

/**
 * POST·PUT·PATCH·DELETE 응답의 state 정책 (12/3 대역폭)
 *  - x-want-state: full 또는 ?state=full → 전체 그대로 (호환·테스트용)
 *  - x-state-have (12/2판 화면이 새로고침 전에 보내는 것) → 구역 변경분
 *  - 그 밖(새 화면은 x-state: sync, 에이전트·스크립트·감시기는 헤더 없음) → state를 빼고 stateOmitted: true
 *    (새 화면은 바로 /api/state/sync로 바뀐 것만 받음. 감시기·봇은 state를 읽지 않음)
 */
export function postStatePolicy() {
  return async (c, next) => {
    await next();
    const m = c.req.method;
    if (m === 'GET' || m === 'OPTIONS' || m === 'HEAD') return;
    const want = String(c.req.header('x-want-state') || c.req.query('state') || '').toLowerCase();
    if (want === 'full') return;
    const res = c.res;
    if (res.status >= 400 || !/json/i.test(res.headers.get('content-type') || '')) return;
    let data;
    try {
      data = await res.clone().json();
    } catch {
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || !('state' in data)) return;
    const st = data.state;
    const haveRaw = c.req.header('x-state-have');
    let body;
    if (haveRaw && st && typeof st === 'object' && !Array.isArray(st) && !st.__delta) {
      const have = parseHave(haveRaw);
      const { sectionHashes, sectionValues } = computeStateSections(liteCollections(st));
      const sections = {};
      for (const [k, h] of Object.entries(sectionHashes)) if (have[k] !== h) sections[k] = sectionValues[k];
      body = JSON.stringify({ ...data, state: { __delta: true, partial: true, hashes: sectionHashes, sections, removed: [] } });
    } else {
      const { state: _omit, ...rest } = data;
      body = JSON.stringify({ ...rest, stateOmitted: true });
    }
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
  };
}
// 12/2 이름 유지 (server.js 외 호출부 호환)
export const postStateDelta = postStatePolicy;
