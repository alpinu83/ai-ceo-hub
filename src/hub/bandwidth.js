// hub/bandwidth.js: 대역폭 계측 (12/2 요청: Render 월 5GB 한도, 어디서 쓰는지 근거부터)
//
//  - 응답: 압축 후 실제로 나간 본문 바이트 + 헤더 추정치(260B)를 "경로 묶음 · 클라이언트" 별로 1시간 단위 누적
//  - MCP(/api/mcp)는 Hono를 거치지 않으므로 Node 응답을 직접 셈
//  - 외부 요청(서버가 보내는 것: Gist 백업·GitHub·AI API 등): 보낸 본문 + 헤더 추정치(400B), 받은 양은 content-length 기준
//  - 메모리에 쌓고 10분마다 db.opsBandwidth에 저장(배포로 재시작해도 이어짐). 화면용 state에는 보내지 않음
import { loadDb, saveDb } from '../store.js';

const HOUR = 3600000;
const KEEP_HOURS = 48;
const RES_HEADER_EST = 260;
const OUT_HEADER_EST = 400;

let buckets = new Map(); // hourStartMs -> Map(key -> { req, bytes, n304, down })
let restored = false;
let dirty = false;

const hourOf = (t = Date.now()) => Math.floor(t / HOUR) * HOUR;

function restore() {
  if (restored) return;
  restored = true;
  try {
    const saved = loadDb().opsBandwidth?.hours || {};
    for (const [h, rows] of Object.entries(saved)) {
      const hour = Number(h);
      if (!Number.isFinite(hour) || hour < hourOf() - KEEP_HOURS * HOUR) continue;
      const m = buckets.get(hour) || new Map();
      for (const [key, v] of Object.entries(rows || {})) {
        const cur = m.get(key) || { req: 0, bytes: 0, n304: 0, down: 0 };
        cur.req += Number(v[0]) || 0;
        cur.bytes += Number(v[1]) || 0;
        cur.n304 += Number(v[2]) || 0;
        cur.down += Number(v[3]) || 0;
        m.set(key, cur);
      }
      buckets.set(hour, m);
    }
  } catch {
    // 계측 복원 실패는 무시
  }
}

function prune() {
  const min = hourOf() - KEEP_HOURS * HOUR;
  for (const h of buckets.keys()) if (h < min) buckets.delete(h);
}

export function recordBandwidth(key, bytes, { is304 = false, down = 0 } = {}) {
  // 12/3: 여기서 restore()를 부르면 부팅 중 Gist 복원 fetch가 기록되는 순간 빈 로컬 DB를 읽어 '복원 완료'로 굳고
  // 10분 뒤 저장이 이전 기록을 덮어씀(재시작 전 기록 유실). 복원은 startBandwidthPersistence(클라우드 복원 뒤)에서만.
  const h = hourOf();
  let m = buckets.get(h);
  if (!m) {
    m = new Map();
    buckets.set(h, m);
    prune();
  }
  const r = m.get(key) || { req: 0, bytes: 0, n304: 0, down: 0 };
  r.req += 1;
  r.bytes += Math.max(0, Number(bytes) || 0);
  if (is304) r.n304 += 1;
  r.down += Math.max(0, Number(down) || 0);
  m.set(key, r);
  dirty = true;
}

const ID_SEG = /^(?:[a-z]{2,8}_[A-Za-z0-9]{4,}|OUT-[\w-]+|\d{2,}|[0-9a-f]{10,}|[A-Z0-9]{10,})$/;

/** 경로 묶음: id 부분을 :id로, 정적 파일은 확장자별 */
export function routeGroup(method, pathname = '/') {
  const p = String(pathname || '/');
  if (!p.startsWith('/api/')) {
    if (p === '/' || p.endsWith('.html')) return 'static index';
    const ext = (p.match(/\.([a-z0-9]+)$/i) || [])[1];
    return `static .${ext ? ext.toLowerCase() : 'other'}`;
  }
  const norm = p
    .split('/')
    .map((seg) => (ID_SEG.test(seg) ? ':id' : seg))
    .join('/');
  return `${String(method || 'GET').toUpperCase()} ${norm}`;
}

/** 클라이언트 구분: User-Agent 앞부분 */
export function clientOf(ua = '') {
  const u = String(ua || '');
  if (!u) return 'UA 없음';
  if (/PowerShell/i.test(u)) return 'PowerShell(감시기·리포터)';
  if (/ceo-hub|watcher|reporter/i.test(u)) return u.split(/[\s(]/)[0].slice(0, 30);
  if (/node|undici/i.test(u)) return 'node';
  if (/python/i.test(u)) return 'python';
  if (/curl/i.test(u)) return 'curl';
  if (/Mozilla/i.test(u)) {
    const pwa = /wv\)|Standalone/i.test(u) ? ' (앱)' : '';
    return /Mobile|Android|iPhone|iPad/i.test(u) ? `브라우저·휴대폰${pwa}` : `브라우저·PC${pwa}`;
  }
  return u.split(/[\/\s]/)[0].slice(0, 30) || '기타';
}

/** Hono 미들웨어: compress보다 바깥에 두어 압축 후 바이트를 셈 */
export function bandwidthMeter() {
  return async (c, next) => {
    await next();
    try {
      const { pathname } = new URL(c.req.url);
      const tag = String(c.req.header('x-client') || '').replace(/[^a-z0-9_.-]/gi, '').slice(0, 24);
      const key = `res|${routeGroup(c.req.method, pathname)}|${tag || clientOf(c.req.header('user-agent'))}`;
      const res = c.res;
      const is304 = res.status === 304;
      if (!res.body) {
        recordBandwidth(key, RES_HEADER_EST, { is304 });
        return;
      }
      let n = 0;
      const counter = new TransformStream({
        transform(chunk, ctrl) {
          n += chunk?.byteLength ?? chunk?.length ?? 0;
          ctrl.enqueue(chunk);
        },
        flush() {
          recordBandwidth(key, n + RES_HEADER_EST, { is304 });
        }
      });
      c.res = new Response(res.body.pipeThrough(counter), { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch {
      // 계측 실패는 응답에 영향 없음
    }
  };
}

/** Hono를 거치지 않는 Node 응답(MCP) 계측 */
export function meterNodeResponse(req, res, group) {
  try {
    let n = 0;
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    const size = (chunk, enc) => (chunk ? (typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof enc === 'string' ? enc : 'utf8') : chunk.length || 0) : 0);
    res.write = (chunk, enc, cb) => {
      n += size(chunk, enc);
      return write(chunk, enc, cb);
    };
    res.end = (chunk, enc, cb) => {
      n += size(chunk, enc);
      return end(chunk, enc, cb);
    };
    res.on('finish', () => recordBandwidth(`res|${group}|${clientOf(req.headers['user-agent'])}`, n + RES_HEADER_EST));
  } catch {
    // ignore
  }
}

/** 서버가 밖으로 보내는 요청 계측 (Gist 백업·GitHub·AI API 등) */
export function installOutboundMeter() {
  if (globalThis.__ceoHubFetchMetered || typeof globalThis.fetch !== 'function') return;
  globalThis.__ceoHubFetchMetered = true;
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    let host = '알 수 없음';
    try {
      host = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url).host;
    } catch {
      // ignore
    }
    const b = init?.body;
    let up = 0;
    if (typeof b === 'string') up = Buffer.byteLength(b);
    else if (b && typeof b.byteLength === 'number') up = b.byteLength;
    else if (b && typeof b.size === 'number') up = b.size;
    const res = await orig(input, init);
    try {
      const down = Number(res.headers.get('content-length') || 0);
      recordBandwidth(`out|${String(init?.method || 'GET').toUpperCase()} ${host}|서버`, up + OUT_HEADER_EST, { down });
    } catch {
      // ignore
    }
    return res;
  };
}

/** 10분마다 db에 저장 (배포 재시작에도 이어지게) */
export function persistBandwidth() {
  if (!dirty) return;
  try {
    const db = loadDb();
    const hours = {};
    for (const [h, m] of buckets) {
      const rows = {};
      for (const [k, r] of m) rows[k] = [r.req, r.bytes, r.n304, r.down];
      hours[h] = rows;
    }
    db.opsBandwidth = { savedAt: new Date().toISOString(), hours };
    saveDb(db);
    dirty = false;
  } catch {
    // ignore
  }
}

export function startBandwidthPersistence() {
  // server.listen 뒤(클라우드 복원 완료 후) 호출됨: 저장된 기록을 지금까지 메모리에 쌓인 값과 합침
  restore();
  dirty = true;
  setInterval(persistBandwidth, 10 * 60 * 1000).unref?.();
}

const mb = (b) => Math.round((b / 1e6) * 1000) / 1000;
const kstHour = (h) => {
  const d = new Date(h + 9 * HOUR);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}시`;
};

/** 최근 N시간 표: 시간대별 합계 + 경로·클라이언트별 상위 */
export function bandwidthReport(hours = 24) {
  restore();
  const h = Math.max(1, Math.min(KEEP_HOURS, Number(hours) || 24));
  const since = hourOf() - (h - 1) * HOUR;
  const byHour = [];
  const rows = new Map();
  let resBytes = 0;
  let resReq = 0;
  let outUp = 0;
  let outDown = 0;
  for (const [hour, m] of [...buckets].sort((a, b) => a[0] - b[0])) {
    if (hour < since) continue;
    const t = { hour: kstHour(hour), responseMB: 0, requests: 0, n304: 0, outboundUpMB: 0, outboundDownMB: 0 };
    for (const [k, r] of m) {
      if (k.startsWith('detail|')) {
        const agg = rows.get(k) || { req: 0, bytes: 0, n304: 0, down: 0 };
        agg.req += r.req;
        agg.bytes += r.bytes;
        rows.set(k, agg);
        continue;
      }
      if (k.startsWith('res|')) {
        t.responseMB += r.bytes;
        t.requests += r.req;
        t.n304 += r.n304;
        resBytes += r.bytes;
        resReq += r.req;
      } else {
        t.outboundUpMB += r.bytes;
        t.outboundDownMB += r.down;
        outUp += r.bytes;
        outDown += r.down;
      }
      const agg = rows.get(k) || { req: 0, bytes: 0, n304: 0, down: 0 };
      agg.req += r.req;
      agg.bytes += r.bytes;
      agg.n304 += r.n304;
      agg.down += r.down;
      rows.set(k, agg);
    }
    t.responseMB = mb(t.responseMB);
    t.outboundUpMB = mb(t.outboundUpMB);
    t.outboundDownMB = mb(t.outboundDownMB);
    byHour.push(t);
  }
  const detail = [...rows]
    .filter(([k]) => k.startsWith('detail|'))
    .map(([k, r]) => ({ what: k.slice(7), times: r.req, rawMB: mb(r.bytes), avgKB: Math.round((r.bytes / Math.max(1, r.req) / 1024) * 10) / 10 }))
    .sort((a, b) => b.rawMB - a.rawMB)
    .slice(0, 30);
  const top = [...rows]
    .filter(([k]) => !k.startsWith('detail|'))
    .map(([k, r]) => {
      const [dir, group, client] = k.split('|');
      return {
        kind: dir === 'res' ? '응답' : '외부 요청',
        group,
        client,
        requests: r.req,
        mb: mb(r.bytes),
        avgKB: Math.round((r.bytes / Math.max(1, r.req) / 1024) * 10) / 10,
        n304: r.n304,
        ...(dir === 'out' ? { downMB: mb(r.down) } : {})
      };
    })
    .sort((a, b) => b.mb - a.mb)
    .slice(0, 60);
  const table = [
    '| 종류 | 경로 묶음 | 클라이언트 | 요청 | MB | 평균 KB | 304 |',
    '|---|---|---|---:|---:|---:|---:|',
    ...top.slice(0, 30).map((r) => `| ${r.kind} | ${r.group} | ${r.client} | ${r.requests} | ${r.mb} | ${r.avgKB} | ${r.n304} |`)
  ].join('\n');
  return {
    hours: h,
    since: new Date(since).toISOString(),
    note: '응답 = 압축 후 본문 + 헤더 추정 260B(배포로 재시작돼도 10분 단위로 이어서 기록). 외부 요청 = 서버가 보낸 본문 + 헤더 추정 400B, 받은 양(downMB)은 content-length 기준. detail = 화면 동기화(/api/state/sync)가 보낸 컬렉션별 압축 전 크기(합계에 포함 안 됨). 클라이언트 칸은 x-client 헤더가 있으면 그 값.',
    totals: { responseMB: mb(resBytes), requests: resReq, outboundUpMB: mb(outUp), outboundDownMB: mb(outDown) },
    byHour,
    top,
    detail,
    table
  };
}
