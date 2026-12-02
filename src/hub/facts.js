// hub/facts.js — 프로젝트 "사실 시트" (v3 1-D)
// 팀장 판단·정기 보고는 모두 이 시트(측정 시각이 붙은 실측치)에서 출발한다. AI가 숫자를 지어낼 여지를 없애는 것이 목적.
//  - 서버가 직접 모으는 값: Search Console·GA4(사이트 연결 프로젝트), 네이버 블로그 RSS(blog.naver.com 프로젝트)
//  - 밖에서 넣는 값: POST /api/facts/:missionId/metrics (Aside 매일 측정 루틴이 앱인토스 DAU·노출·수익·자연 유입 등을 넣음)
//  - 목표 현재값 자동 갱신: mission.goal.metricKey 가 있으면 같은 key의 최신 실측치로 goal.current 를 갱신
import { fetchGa4Summary, fetchSearchConsoleSummary, getGoogleDataConfig } from '../google-data.js';

const COLLECT_TTL_MS = 30 * 60 * 1000;
const lastCollectAt = new Map();
const MAX_METRICS = 40;

const hostOf = (u) => {
  try {
    return new URL(String(u || '').replace(/^sc-domain:/, 'https://')).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
const kstDate = (d = new Date()) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
export const fmtKst = (iso) => {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '시각 미상';
  const k = new Date(t + 9 * 3600e3);
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()} ${String(k.getUTCHours()).padStart(2, '0')}:${String(k.getUTCMinutes()).padStart(2, '0')}`;
};

/** 밖에서 넣는 실측치의 표준 key·이름·단위 (label·unit을 안 보내도 이 이름으로 표시) */
export const KNOWN_METRIC_LABELS = {
  ait_dau: { label: '앱인토스 일 이용자(DAU)', unit: '명' },
  ait_impressions: { label: '앱인토스 광고 노출', unit: '회' },
  ait_revenue_day: { label: '앱인토스 일 광고 수익', unit: '원' },
  ait_revenue_month: { label: '앱인토스 이번 달 광고 수익', unit: '원' },
  ait_natural_inflow: { label: '앱인토스 누적 자연 유입', unit: '명' }
};

/** 실측치 1건 정규화 (잘못된 값은 null) */
export function normalizeMetric(m = {}, defaults = {}) {
  const key = String(m?.key || '').trim().replace(/[^a-zA-Z0-9_:.-]/g, '').slice(0, 60);
  if (!key) return null;
  const raw = m.value;
  let value;
  if (typeof raw === 'number' && Number.isFinite(raw)) value = raw;
  else if (raw !== null && raw !== undefined && String(raw).trim() !== '' && Number.isFinite(Number(raw))) value = Number(raw);
  else value = String(raw ?? '').trim().slice(0, 200);
  if (value === '') return null;
  const asOf = Number.isFinite(Date.parse(m.asOf || '')) ? new Date(m.asOf).toISOString() : new Date().toISOString();
  const known = KNOWN_METRIC_LABELS[key] || {};
  return {
    key,
    label: String(m.label || known.label || key).slice(0, 60),
    value,
    unit: String(m.unit || known.unit || '').slice(0, 20),
    asOf,
    source: String(m.source || defaults.source || '').slice(0, 60),
    note: String(m.note || '').slice(0, 200)
  };
}

/** mission.facts.metrics 에 key별 최신 1건만 유지하며 반영. 반환: 실제로 반영된 개수 */
export function upsertMissionMetrics(mission, metrics = [], defaults = {}) {
  if (!mission) return 0;
  mission.facts = mission.facts && typeof mission.facts === 'object' ? mission.facts : {};
  const list = Array.isArray(mission.facts.metrics) ? mission.facts.metrics : [];
  let n = 0;
  for (const raw of Array.isArray(metrics) ? metrics : []) {
    const m = normalizeMetric(raw, defaults);
    if (!m) continue;
    const i = list.findIndex((x) => x.key === m.key);
    if (i >= 0) {
      if (Date.parse(list[i].asOf || 0) > Date.parse(m.asOf)) continue; // 더 오래된 값은 무시
      list[i] = m;
    } else {
      list.push(m);
    }
    n++;
  }
  mission.facts.metrics = list.sort((a, b) => String(b.asOf).localeCompare(String(a.asOf))).slice(0, MAX_METRICS);
  mission.facts.updatedAt = new Date().toISOString();
  return n;
}

/** 기존 프로젝트의 기본 목표 지표 key (명시적으로 metricKey 를 정한 경우 — 빈 값 포함 — 는 건드리지 않음) */
export function defaultMetricKey(mission) {
  if (!mission || (mission.goal && 'metricKey' in mission.goal)) return null;
  const site = hostOf(mission.siteUrl);
  const metric = String(mission.goal?.metric || '');
  // 월 수익 목표 = 앱인토스 이번 달 광고 수익 (Aside 매일 측정 루틴이 POST /api/facts/:missionId/metrics 로 넣음)
  if (/월\s*수익/.test(metric)) return 'ait_revenue_month';
  if (site === 'blog.naver.com' && /게시|글/.test(metric)) return 'posts_today';
  if (site && site !== 'blog.naver.com' && /클릭/.test(metric)) return 'sc_clicks_28d';
  return null;
}

/** 목표 현재값 자동 갱신 (metricKey의 최신 숫자 실측치로). 반환: 갱신 여부 */
export function applyGoalFromFacts(mission, now = new Date()) {
  if (!mission?.goal) return false;
  const dk = defaultMetricKey(mission);
  if (dk) mission.goal.metricKey = dk;
  const key = mission.goal.metricKey;
  if (!key) return false;
  const m = (mission.facts?.metrics || []).find((x) => x.key === key);
  if (!m || typeof m.value !== 'number') return false;
  const prevAsOf = Date.parse(mission.goal.asOf || 0) || 0;
  if (Date.parse(m.asOf) <= prevAsOf && mission.goal.current === m.value) return false;
  mission.goal.current = m.value;
  mission.goal.asOf = m.asOf;
  mission.goal.updatedAt = now.toISOString();
  mission.goal.note = `자동 갱신: ${m.label} (${fmtKst(m.asOf)} 측정, ${m.source || '실측'})`.slice(0, 200);
  return true;
}

async function withTimeout(p, ms) {
  let timer;
  try {
    return await Promise.race([p, new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('timeout')), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

async function collectGoogle(settings, mission, now) {
  const out = [];
  const cfg = getGoogleDataConfig(settings || {});
  const site = hostOf(mission.siteUrl);
  if (!cfg?.hasKey || !site || site === 'blog.naver.com') return out;
  if (cfg.scEnabled && cfg.searchConsoleSite && hostOf(cfg.searchConsoleSite) === site) {
    const sc = await withTimeout(fetchSearchConsoleSummary(cfg, 28), 15000);
    const asOf = sc.endDate ? new Date(`${sc.endDate}T15:00:00Z`).toISOString() : now.toISOString(); // 집계 마지막 날 끝
    const src = `Search Console ${sc.startDate}~${sc.endDate}`;
    out.push({ key: 'sc_clicks_28d', label: '검색 클릭(28일)', value: sc.totals.clicks, unit: '회', asOf, source: src });
    out.push({ key: 'sc_impressions_28d', label: '검색 노출(28일)', value: sc.totals.impressions, unit: '회', asOf, source: src });
    out.push({ key: 'sc_ctr_28d', label: '검색 클릭률(28일)', value: Math.round(sc.totals.ctr * 1000) / 10, unit: '%', asOf, source: src });
    out.push({ key: 'sc_position_28d', label: '평균 순위(28일)', value: Math.round(sc.totals.position * 10) / 10, unit: '위', asOf, source: src });
  }
  if (cfg.gaEnabled && cfg.ga4PropertyId) {
    const ga = await withTimeout(fetchGa4Summary(cfg, 28), 15000);
    const c = ga.current || {};
    const src = `GA4 ${cfg.ga4PropertyId} 최근 28일`;
    out.push({ key: 'ga_users_28d', label: '활성 사용자(28일)', value: Number(c.activeUsers || 0), unit: '명', asOf: now.toISOString(), source: src });
    out.push({ key: 'ga_views_28d', label: '조회수(28일)', value: Number(c.screenPageViews || 0), unit: '회', asOf: now.toISOString(), source: src });
  }
  return out;
}

/** 네이버 블로그 RSS → 오늘(KST)·최근 7일 게시 수, 최근 글 */
export function parseNaverRss(xml = '', now = new Date()) {
  const pick = (body, tag) => {
    const r = new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`).exec(body);
    return r ? r[1].trim() : '';
  };
  const items = [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map((m) => ({ title: pick(m[1], 'title'), url: pick(m[1], 'link').split('?')[0], at: Date.parse(pick(m[1], 'pubDate')) }))
    .filter((x) => x.title && Number.isFinite(x.at));
  const today = kstDate(now);
  const weekAgo = now.getTime() - 7 * 86400000;
  return {
    postsToday: items.filter((x) => kstDate(new Date(x.at)) === today).length,
    posts7d: items.filter((x) => x.at >= weekAgo).length,
    latest: items
      .sort((a, b) => b.at - a.at)
      .slice(0, 3)
      .map((x) => ({ title: x.title.slice(0, 80), url: x.url, at: new Date(x.at).toISOString() }))
  };
}

async function collectNaverBlog(mission, now, fetchFn) {
  const m = /blog\.naver\.com\/([A-Za-z0-9_-]+)/.exec(String(mission.siteUrl || ''));
  if (!m) return [];
  const res = await withTimeout(fetchFn(`https://rss.blog.naver.com/${m[1]}.xml`, { headers: { 'User-Agent': 'Mozilla/5.0 CEO-Office' } }), 8000);
  if (!res.ok) return [];
  const p = parseNaverRss(await res.text(), now);
  const asOf = now.toISOString();
  const src = '네이버 블로그 RSS';
  const out = [
    { key: 'posts_today', label: '오늘 게시 글', value: p.postsToday, unit: '건', asOf, source: src },
    { key: 'posts_7d', label: '최근 7일 게시 글', value: p.posts7d, unit: '건', asOf, source: src }
  ];
  if (p.latest[0]) out.push({ key: 'latest_post', label: '최근 글', value: p.latest[0].title, unit: '', asOf: p.latest[0].at, source: src, note: p.latest[0].url });
  return out;
}

/** 서버가 직접 모을 수 있는 실측치를 새로 받아 mission.facts 에 반영 (30분 캐시, 실패해도 예외 없음). 반환: 반영 개수 */
export async function collectProjectFacts(db, mission, { force = false, fetchFn = fetch, now = new Date() } = {}) {
  if (!mission) return 0;
  const last = lastCollectAt.get(mission.id) || 0;
  if (!force && Date.now() - last < COLLECT_TTL_MS) return 0;
  lastCollectAt.set(mission.id, Date.now());
  const metrics = [];
  const errors = [];
  for (const job of [() => collectGoogle(db?.settings, mission, now), () => collectNaverBlog(mission, now, fetchFn)]) {
    try {
      metrics.push(...(await job()));
    } catch (err) {
      errors.push(String(err?.message || err).slice(0, 80));
    }
  }
  const n = upsertMissionMetrics(mission, metrics);
  mission.facts = mission.facts || {};
  mission.facts.collectedAt = now.toISOString();
  mission.facts.collectErrors = errors.slice(0, 3);
  applyGoalFromFacts(mission, now);
  return n;
}

const OPEN = new Set(['queued', 'running', 'awaiting_bridge', 'awaiting_approval', 'outsourced', 'review_pending', 'blocked']);

/** 사실 시트 (저장된 값만으로, 동기) */
export function buildProjectFacts(db, mission, now = new Date()) {
  if (!mission) return null;
  const metrics = (mission.facts?.metrics || []).slice(0, 20);
  const g = mission.goal || {};
  const openWork = (db?.tasks || [])
    .filter((t) => t.missionId === mission.id && OPEN.has(t.status))
    .slice(0, 8)
    .map((t) => ({ title: String(t.title || '').slice(0, 70), status: t.status, assigneeId: t.assigneeId || '' }));
  const recentCeoDecisions = (db?.memory?.facts || [])
    .filter((f) => f.missionId === mission.id && f.pinned && /decision|directive/.test(f.kind || ''))
    .slice(0, 6)
    .map((f) => ({ text: String(f.text || '').slice(0, 160), at: f.createdAt || f.at || '' }));
  const risks = [];
  const stale = metrics.filter((m) => now.getTime() - Date.parse(m.asOf) > 3 * 86400000).map((m) => m.label);
  if (stale.length) risks.push(`3일 넘게 갱신 안 된 수치: ${stale.slice(0, 4).join(', ')}`);
  if (g.metric && !g.metricKey) risks.push(`목표 지표("${g.metric}")가 자동 측정과 연결돼 있지 않음 (현재값은 수동 입력)`);
  return {
    asOf: now.toISOString(),
    metrics,
    goal: { metric: g.metric || '', target: g.target ?? null, current: g.current ?? null, unit: g.unit || '', deadline: g.deadline || '', metricKey: g.metricKey || '', asOf: g.asOf || g.updatedAt || '' },
    openWork,
    recentCeoDecisions,
    risks
  };
}

/** 프롬프트용 사실 시트 (맨 앞에 넣어 잘리지 않게, 짧게) */
export function factsSheetText(sheet, { max = 1800 } = {}) {
  if (!sheet) return '';
  const g = sheet.goal || {};
  const lines = [`[사실 시트 — ${fmtKst(sheet.asOf)} 기준. 판단·보고의 숫자는 여기 있는 값만 쓰고 측정 시각을 함께 적을 것. 여기 없는 숫자는 "미확인"]`];
  if (g.metric) {
    lines.push(
      `- 목표: ${g.metric} ${g.current ?? '미확인'} / ${g.target ?? '?'}${g.unit ? ` ${g.unit}` : ''}${g.deadline ? ` (기한 ${g.deadline})` : ''} · ${g.metricKey ? `자동 측정 ${fmtKst(g.asOf)}` : `수동 입력 ${fmtKst(g.asOf)}`}`
    );
  }
  if (sheet.metrics.length) {
    for (const m of sheet.metrics.slice(0, 12)) lines.push(`- ${m.label}: ${m.value}${m.unit ? ` ${m.unit}` : ''} (${fmtKst(m.asOf)} · ${m.source || '출처 미상'})`);
  } else {
    lines.push('- 자동 실측치 없음 (측정 연결 전)');
  }
  if (sheet.openWork.length) lines.push(`- 진행 중인 일 ${sheet.openWork.length}건: ${sheet.openWork.slice(0, 5).map((w) => `${w.title}(${w.status})`).join(' / ')}`);
  if (sheet.recentCeoDecisions.length) lines.push(`- 대표님 최근 결정: ${sheet.recentCeoDecisions.slice(0, 3).map((d) => d.text).join(' / ')}`);
  if (sheet.risks.length) lines.push(`- 주의: ${sheet.risks.slice(0, 3).join(' / ')}`);
  return lines.join('\n').slice(0, max);
}

/** 미션 객체만 있을 때(검수 프롬프트 등) 쓰는 짧은 사실 시트 */
export function factsTextForMission(mission) {
  if (!mission) return '';
  return factsSheetText(buildProjectFacts({ tasks: [], memory: { facts: [] } }, mission), { max: 900 });
}
