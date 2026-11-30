// hub/shorts-lead.js: 쇼츠 프로젝트 팀장 자동화
//  - 매주 정해진 시간(기본 토요일 10:00 KST)에 "이번 주 정리" 긴 영상(8~15분) 대본 작업을 만들어 결재로 올림
//  - 제작기가 보내 주는 채널 통계로 수익화 1단계 목표(구독자 500명 · 90일 조회수 300만 회) 진행률 계산
import { appendLog, uid } from '../store.js';
import { sendTelegramText } from '../telegram.js';
import { buildDispatchPrompt } from '../orchestrator.js';
import { kstParts } from '../operations.js';
import { leadSay } from './missions.js';
import { DEV_TEAM, dispatchDevTeamTask } from './dev-policy.js';
import { buildWeeklyFormat, ceoViewProfile, critiqueAngle, ensureShorts, findShortsMission, pickWriter } from './shorts.js';

const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const DAY = 24 * 3600000;

// 유튜브 파트너 프로그램 기준(2026-11 확인): 1단계(팬 후원) 구독자 500 + 90일 공개 업로드 3개 + 90일 쇼츠 조회수 300만,
// 2단계(광고 수익) 구독자 1,000 + 90일 쇼츠 조회수 1,000만. 2027-02-01부터 신규 신청은 2,000만이라는 외부 정리도 있음.
export const SHORTS_GOALS = {
  stage1: { label: '1단계(팬 후원)', subs: 500, views90: 3000000, uploads90: 3 },
  stage2: { label: '2단계(광고 수익)', subs: 1000, views90: 10000000 }
};

export function shortsWeeklySettings(db) {
  const s = db.settings?.shorts?.weekly || {};
  const day = Number.isInteger(s.day) && s.day >= 0 && s.day <= 6 ? s.day : 6;
  const time = /^\d{2}:\d{2}$/.test(String(s.time || '')) ? s.time : '10:00';
  return { enabled: s.enabled !== false, day, time };
}

/** 이번 주(최근 7일) 다룬 이슈: 업로드된 쇼츠 → 고른 후보 → 관심도 높은 후보 순으로 최대 6개 */
export function weeklyTopics(db, now = Date.now()) {
  const sh = ensureShorts(db);
  const since = now - 7 * DAY;
  const out = [];
  const seen = new Set();
  const push = (title, urls = [], why = '') => {
    const key = clip(title, 40);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ title: clip(title, 120), urls: [...new Set(urls.filter((u) => /^https?:\/\//.test(u || '')))].slice(0, 4), why });
  };
  for (const j of sh.jobs) {
    if (j.kind === 'weekly' || j.status !== 'uploaded' || Date.parse(j.updatedAt || j.createdAt || 0) < since) continue;
    push(j.script?.title, j.script?.sources || [], '이번 주 쇼츠로 다룸');
  }
  for (const c of sh.candidates) {
    if (c.status !== 'picked' || Date.parse(c.pickedAt || c.createdAt || 0) < since) continue;
    push(c.title, [c.url, ...(c.related || []).map((r) => r.url)], '대표님이 고른 이슈');
  }
  const rest = sh.candidates
    .filter((c) => !['picked', 'dropped'].includes(c.status) && Date.parse(c.publishedAt || c.createdAt || 0) >= since)
    .sort((a, b) => Number(b.score || 0) * (critiqueAngle(b) ? 1.3 : 1) - Number(a.score || 0) * (critiqueAngle(a) ? 1.3 : 1));
  for (const c of rest) {
    if (out.length >= 6) break;
    push(c.title, [c.url, ...(c.related || []).map((r) => r.url)], '이번 주 관심도 높은 기사');
  }
  return out.slice(0, 6);
}

/** 팀장: 주간 정리 대본 작업 만들기. 해당 없음 = null, 이번 주 건너뜀(기록만 바뀜) = { skipped }, 만들면 { task, mission, topics } */
export function maybeCreateWeeklyLongform(db, now = new Date(), { force = false } = {}) {
  const cfg = shortsWeeklySettings(db);
  const mission = findShortsMission(db);
  if (!mission || (!cfg.enabled && !force)) return null;
  const k = kstParts(now);
  if (!force && (k.weekday !== cfg.day || k.time < cfg.time)) return null;
  const sh = ensureShorts(db);
  sh.weekly = sh.weekly && typeof sh.weekly === 'object' ? sh.weekly : {};
  const week = k.date;
  if (!force && sh.weekly.lastWeek === week) return null;
  if ((db.tasks || []).some((t) => t.shorts?.kind === 'weekly' && t.shorts.week === week && !['rejected'].includes(t.status))) {
    sh.weekly.lastWeek = week;
    return { skipped: true };
  }
  sh.weekly.lastWeek = week;
  const topics = weeklyTopics(db, now.getTime());
  if (topics.length < 2) {
    leadSay(db, mission, '주간 정리 건너뜀', `이번 주(${week}) 정리할 이슈가 ${topics.length}건뿐이라 긴 영상은 건너뜁니다. 쇼츠 이슈를 2건 이상 고르시면 다음 주에 만듭니다.`);
    appendLog(db, '쇼츠 팀장', `주간 정리 건너뜀: 이슈 ${topics.length}건`, 'info');
    return { skipped: true };
  }
  const writer = pickWriter(db);
  if (!writer) return { skipped: true };
  const nowIso = now.toISOString();
  const goal = computeShortsGoal(db);
  const task = {
    id: uid('tsk'),
    missionId: mission.id,
    phase: Number(mission.phase) || 1,
    title: `주간 정리 대본: 이번 주 정치 정리 (${week})`,
    description: [
      '구국열사 채널의 주 1회 긴 영상 "이번 주 정리"(가로 영상, 8~15분) 대본을 쓰세요. 쇼츠는 구독자를 모으고, 이 긴 영상은 시청시간을 쌓는 용도입니다.',
      '시각: 대표님 성향(국민의힘 지지·우파)에 맞춰 여당(민주당)·정부에 비판적인 분석형 해설. 억지가 아니라 기사 사실과 본인 발언의 모순으로.',
      '※ 다른 유튜브 채널 영상의 화면·음성·자막·대사·구성은 쓰지 마세요. 사실은 아래 언론 기사로만 확인해 직접 쓰세요.',
      '',
      '이번 주 이슈(팀장 선정, 이 중 3~6개를 챕터로):',
      ...topics.map((t, i) => `${i + 1}. ${t.title} (${t.why})${t.urls.length ? `\n   ${t.urls.join('\n   ')}` : ''}`),
      '',
      buildWeeklyFormat(ceoViewProfile(db))
    ].join('\n'),
    assigneeId: writer.id,
    status: writer.connectionMode === 'api' ? 'queued' : 'awaiting_bridge',
    requiresApproval: true,
    estimatedCostKRW: 0,
    acceptance: [
      '맨 끝에 kind:"weekly"·title·chapters(3~7개, 챕터마다 heading·scenes)·view·sources·hashtags가 들어간 JSON 코드 블록이 있음',
      '내레이션 합계 2,800~5,200자(약 8~15분)',
      '"구국열사의 시각" 챕터가 의견임을 밝힌 채 들어감',
      '사실 문장은 출처 기사로 확인된 내용만, 전문가 흉내·비방·의도 단정 없음'
    ],
    shorts: { kind: 'weekly', week },
    createdAt: nowIso,
    updatedAt: nowIso
  };
  task.dispatchPrompt = buildDispatchPrompt(writer, task, mission);
  db.tasks.unshift(task);
  if (DEV_TEAM[writer.id]) dispatchDevTeamTask(db, task);
  sh.weekly.lastTaskId = task.id;
  leadSay(db, mission, '주간 정리 기획', `이번 주 이슈 ${topics.length}건으로 "이번 주 정리" 긴 영상(8~15분) 대본을 ${writer.name}에게 맡겼습니다. 결재 승인하면 가로 영상으로 만들어 비공개로 올립니다. ${goalLine(goal)}`);
  appendLog(db, '쇼츠 팀장', `주간 정리 대본 작업 생성 (${week}, 이슈 ${topics.length}건, 담당 ${writer.name})`, 'info');
  return { task, mission, topics };
}

/** 제작기 → 채널 통계 기록 (하루 1개, 최근 200일) */
export function recordChannelStats(db, body = {}, now = new Date()) {
  const sh = ensureShorts(db);
  sh.stats = Array.isArray(sh.stats) ? sh.stats : [];
  const subs = Number(body.subscriberCount);
  const views = Number(body.viewCount);
  if (!Number.isFinite(subs) || !Number.isFinite(views)) return { ok: false, error: '구독자·조회수 숫자가 없습니다.' };
  const date = kstParts(now).date;
  const row = { date, subs, views, videos: Number(body.videoCount || 0) || 0, hidden: Boolean(body.hiddenSubscriberCount) };
  sh.stats = [...sh.stats.filter((s) => s.date !== date), row].sort((a, b) => a.date.localeCompare(b.date)).slice(-200);
  sh.goal = computeShortsGoal(db, now);
  return { ok: true, goal: sh.goal };
}

/** 수익화 목표 진행률. 90일 조회수는 채널 전체 조회수 차이로 계산한 근사치(유튜브 공식 '쇼츠 피드 조회수'와 다를 수 있음) */
export function computeShortsGoal(db, now = new Date()) {
  const sh = ensureShorts(db);
  const stats = Array.isArray(sh.stats) ? sh.stats : [];
  const latest = stats[stats.length - 1] || null;
  const cutoff = kstParts(new Date(now.getTime() - 90 * DAY)).date;
  const base = [...stats].reverse().find((s) => s.date <= cutoff) || stats[0] || null;
  const views90 = latest && base ? Math.max(0, latest.views - (base === latest ? 0 : base.views)) : 0;
  const uploads90 = sh.jobs.filter((j) => j.status === 'uploaded' && Date.parse(j.updatedAt || 0) >= now.getTime() - 90 * DAY).length;
  const g = SHORTS_GOALS.stage1;
  return {
    stage: g.label,
    subs: { now: latest?.subs ?? null, target: g.subs },
    views90: { now: views90, target: g.views90, since: base?.date || null, approx: true },
    uploads90: { now: uploads90, target: g.uploads90, note: '비공개 업로드 포함(공개 전환은 스튜디오에서 확인)' },
    next: SHORTS_GOALS.stage2,
    updatedAt: latest?.date || null
  };
}

const pct = (a, b) => (b ? Math.min(100, Math.round((Number(a || 0) / b) * 100)) : 0);
export function goalLine(goal) {
  if (!goal || goal.subs.now === null) return '목표: 구독자 500명 · 90일 조회수 300만 회(채널 통계 수집 전).';
  return `목표 진행: 구독자 ${goal.subs.now.toLocaleString()}/${goal.subs.target}명(${pct(goal.subs.now, goal.subs.target)}%) · 90일 조회수 약 ${goal.views90.now.toLocaleString()}/${goal.views90.target.toLocaleString()}회(${pct(goal.views90.now, goal.views90.target)}%) · 90일 업로드 ${goal.uploads90.now}개.`;
}

/** 운영 루프에서 매분 호출: 주간 정리 생성 (만들었으면 결과 객체 → 호출 쪽에서 저장·실행) */
export async function shortsLeadTick(db, now = new Date()) {
  const res = maybeCreateWeeklyLongform(db, now);
  if (!res || res.skipped) return res;
  const tg = db.settings?.telegram || {};
  if (tg.botToken && tg.chatId) {
    const msg = `<b>주간 정리 긴 영상 기획</b>\n이번 주 이슈 ${res.topics.length}건으로 8~15분 "이번 주 정리" 대본을 맡겼습니다. 결재로 올라오면 확인해 주세요.\n${goalLine(computeShortsGoal(db, now))}`;
    sendTelegramText(tg.botToken, tg.chatId, msg).catch(() => {});
  }
  return res;
}
