// hub/project-report.js — 프로젝트 정기 보고 (v3 1-E)
// 설정(settings.reportTimes, KST, 기본 08:30·19:30)마다 프로젝트별로 1건:
//   사실 시트 + 최근 24시간 결과 + 대기 결재 + 대표님 지침 → 팀장(AGY 업무함 우선, 실패 시 API)이 작성
//   → Aside 검증(협업 큐 consult) → 검증이 오거나 30분이 지나면 회의실·텔레그램·푸시로 1번 발송
// 기존 서식 완료 보고(buildCompletionReport)는 기본으로 발송하지 않음 (leadEngine.templateCompletionReport=false)
import { appendLog, flushCloudBackup, loadDb, saveDb } from '../store.js';
import { getLeadSettings, missionLeadState, rememberFact } from '../lead-engine.js';
import { writeProjectReport } from '../orchestrator.js';
import { isLeadPending } from '../lead-desk.js';
import { applyGoalFromFacts, buildProjectFacts, collectProjectFacts, factsSheetText, fmtKst } from './facts.js';
import { createOutsourcingRequest, getOutsourcingSettings } from '../outsourcing.js';
import { sendTelegramReport } from '../telegram.js';
import { sendWebPushNotification } from '../push.js';
import { leadSay } from './missions.js';

export const DEFAULT_REPORT_TIMES = ['08:30', '19:30'];
export const REPORT_WINDOW_MIN = 90; // 서버가 잠깐 꺼져 있어도 보고 시각 뒤 90분 안이면 보냄
export const VERIFY_WAIT_MS = 30 * 60 * 1000;
const FACTS_REFRESH_MS = 6 * 3600 * 1000;

const oneLine = (s, n = 200) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

// 보고 항목 길이 제한 (대표님께 보이는 글은 문장 중간에서 자르지 않음)
export const REPORT_LIMITS = { headline: 140, item: 120, numbers: 6, list: 3, ceoDecisions: 2 };

/**
 * 한 줄로 정리하고 max 글자 이내로. 넘치면 max 앞의 마지막 문장·구절 경계(。 . · , ;)에서 자르고 '…'.
 * 경계가 너무 앞(40% 미만)에만 있으면 마지막 띄어쓰기에서 자름. (pure)
 */
export function clampSentence(s, max = REPORT_LIMITS.item) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const room = t.slice(0, Math.max(1, max - 1));
  let cut = -1;
  // [경계 문자열, 남길 길이(경계 문자 포함 여부)]
  for (const [mark, keep] of [['。', 1], ['. ', 1], ['.', 1], ['! ', 1], ['? ', 1], ['; ', 0], [' · ', 0], ['·', 0], [', ', 0], [' — ', 0], [' / ', 0]]) {
    const i = room.lastIndexOf(mark);
    if (i < 0) continue;
    // '3.25' 같은 숫자 안의 마침표는 경계가 아님
    if (mark === '.' && /\d/.test(room[i - 1] || '') && /\d/.test(t[i + 1] || '')) continue;
    const end = i + keep;
    if (end > cut) cut = end;
  }
  if (cut < max * 0.4) {
    const sp = room.lastIndexOf(' ');
    cut = sp >= max * 0.4 ? sp : room.length;
  }
  return `${room.slice(0, cut).replace(/[\s,·;—/(]+$/, '')}…`;
}

const normItem = (s) => String(s || '').replace(/\s+/g, '').replace(/[.,·…]/g, '').slice(0, 60);

export function normalizeReportTimes(times) {
  const list = (Array.isArray(times) ? times : String(times || '').split(','))
    .map((t) => String(t).trim())
    .filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
  const uniq = [...new Set(list)].sort();
  return uniq.length ? uniq.slice(0, 4) : [...DEFAULT_REPORT_TIMES];
}

/** 지금(KST) 보낼 보고 구간 키 "YYYY-MM-DD HH:MM" — 보고 시각 뒤 REPORT_WINDOW_MIN 안일 때만, 아니면 null (pure) */
export function reportSlotKey(times, now = new Date(), windowMin = REPORT_WINDOW_MIN) {
  const kstNow = now.getTime() + 9 * 3600e3;
  let best = null;
  for (const t of normalizeReportTimes(times)) {
    const [h, mi] = t.split(':').map(Number);
    for (const dayOffset of [0, -1]) {
      const d = new Date(kstNow);
      const slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + dayOffset, h, mi);
      const diff = kstNow - slot;
      if (diff >= 0 && diff < windowMin * 60000 && (best === null || slot > best)) best = slot;
    }
  }
  if (best === null) return null;
  const b = new Date(best);
  return `${b.toISOString().slice(0, 10)} ${String(b.getUTCHours()).padStart(2, '0')}:${String(b.getUTCMinutes()).padStart(2, '0')}`;
}

/** 같은 프로젝트·같은 구간은 1번만 (작성 대기 중이면 이어서 시도) (pure) */
export function isReportDue(projectReport, slotKey) {
  if (!slotKey) return false;
  if (!projectReport || projectReport.slot !== slotKey) return true;
  return projectReport.status === 'writing';
}

export function slotLabel(slotKey = '') {
  const m = /^\d{4}-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(slotKey);
  return m ? `${Number(m[1])}/${Number(m[2])} ${m[3]}` : '수시';
}

/** 정기 보고 대상: 프로젝트 모드, 루틴 허브·보관 제외 */
export function reportMissions(db) {
  return (db.missions || []).filter((m) => m.mode === 'project' && !m.isRoutineHub && !m.archived && m.status !== 'cancelled');
}

function recentResultsText(db, mission, now) {
  const since = now.getTime() - 24 * 3600e3;
  const rows = (db.tasks || [])
    .filter((t) => t.missionId === mission.id && Date.parse(t.updatedAt || t.createdAt || 0) >= since && ['completed', 'blocked', 'rejected', 'awaiting_approval'].includes(t.status))
    .slice(0, 12)
    .map((t) => {
      const routine = t.routineId || t.source === 'routine' ? ' · 정기 루틴' : '';
      return `- [${t.status}${routine}] ${oneLine(t.title, 80)}: ${oneLine(t.leadBrief || t.output, 300) || '(결과 없음)'}`;
    });
  return rows.length ? rows.join('\n') : '(최근 24시간 동안 끝난 작업 없음)';
}

function pendingApprovalsText(db, mission) {
  const rows = (db.approvals || []).filter((a) => a.missionId === mission.id && a.status === 'pending').map((a) => `- ${oneLine(a.title, 100)}`);
  return rows.length ? rows.join('\n') : '(대기 결재 없음)';
}

export function directivesText(db, mission) {
  const facts = Array.isArray(db.memory?.facts) ? db.memory.facts : [];
  const pinned = facts
    .filter((f) => f.pinned && (f.missionId === mission.id || !f.missionId) && /directive|decision/.test(f.kind || ''))
    .slice(0, 8)
    .map((f) => `- ${oneLine(f.text, 160)}`);
  const lessons = facts
    .filter((f) => f.missionId === mission.id && f.kind === 'lesson' && f.source === 'project_report_verify')
    .slice(0, 3)
    .map((f) => `- (직전 보고 검증 교훈 — 같은 오류 반복 금지) ${oneLine(f.text, 200)}`);
  const global = oneLine(db.settings?.globalDirectives, 600);
  return [global ? `- (전사 지침) ${global}` : '', ...pinned, ...lessons].filter(Boolean).join('\n') || '(없음)';
}

export function formatProjectReport(mission, o = {}, slotKey = '') {
  const L = REPORT_LIMITS;
  const seen = new Set();
  // 한 일·문제·다음 할 일 사이에 같은 내용이 반복되지 않게 (먼저 나온 칸에만)
  const items = (arr, n) =>
    (Array.isArray(arr) ? arr : [])
      .map((x) => clampSentence(x, L.item))
      .filter((x) => {
        const k = normItem(x);
        if (!k || seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, n);
  const list = (title, arr, n = L.list) => {
    const xs = items(arr, n);
    return xs.length ? [`**${title}**`, ...xs.map((x) => `- ${x}`)] : [];
  };
  const nums = (Array.isArray(o.numbers) ? o.numbers : [])
    .slice(0, L.numbers)
    .map((n) => `· ${clampSentence(n?.label, 30)} **${clampSentence(n?.value, 50)}**${n?.asOf ? ` (${clampSentence(n.asOf, 30)})` : ''}`);
  return [
    `**[${mission.title}] ${slotLabel(slotKey)} 보고**`,
    clampSentence(o.headline, L.headline),
    ...(nums.length ? ['', ...nums] : []),
    '',
    ...list('한 일', o.done),
    ...list('문제·위험', o.issues),
    ...list('다음 할 일', o.next),
    ...list('대표님 결정 필요', o.ceoDecisions, L.ceoDecisions)
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 검증 의견 해석: summary 첫머리 "판정: 동의/이견" 우선 */
export function consultVerdict(summary = '') {
  const s = String(summary || '').trim();
  if (/^\**\s*판정\s*[:：]\s*\**\s*이견/.test(s)) return 'disagree';
  if (/^\**\s*판정\s*[:：]\s*\**\s*동의/.test(s)) return 'agree';
  return /(사실과\s*다|틀린|오류|이견|반려|수정\s*후|보류|과장|근거\s*없)/.test(s.slice(0, 300)) ? 'disagree' : 'agree';
}

function stripVerdict(summary = '') {
  return String(summary || '').replace(/^\**\s*판정\s*[:：]\s*\**\s*(동의|이견)\s*\**\s*[—\-–:]?\s*/, '');
}

function sendOut(db, mission, pr, text) {
  sendTelegramReport(db.settings, `${mission.title} · ${slotLabel(pr.slot)} 보고`, text, `projreport:${mission.id}:${pr.slot}`).catch(() => {});
  sendWebPushNotification({ title: `${mission.title} · ${slotLabel(pr.slot)} 보고`, body: clampSentence(pr.report?.headline || text, 140), view: 'command', tag: `projreport-${mission.id}` }).catch(() => {});
}

function recordReportVerifyLesson(db, mission, note) {
  const clean = clampSentence(note, 220);
  if (!clean || !mission?.id) return null;
  return rememberFact(db, {
    kind: 'lesson',
    missionId: mission.id,
    text: `[보고 검증 교훈 · Aside] ${clean}`,
    source: 'project_report_verify'
  });
}

/** 보고 발송 (검증 결과 또는 시간 초과). 이미 보냈으면, 이견일 때만 짧은 정정 메시지 */
export function deliverProjectReport(db, mission, { consult = null, timedOut = false } = {}) {
  const st = missionLeadState(db, mission.id);
  const pr = st.projectReport;
  if (!pr || !pr.text) return false;
  if (pr.status === 'sent') {
    if (consult && consultVerdict(consult.summary) === 'disagree' && !pr.lateObjection) {
      pr.lateObjection = true;
      const note = clampSentence(stripVerdict(consult.summary), 200);
      if (st.lastReport && st.lastReport.slot === pr.slot) {
        st.lastReport.verdict = 'disagree';
        st.lastReport.consultNote = note;
        const prevText = String(st.lastReport.text || '');
        if (!/^⚠️/.test(prevText)) {
          // 선발송 때 붙은 "⏳ 검증 대기 중" 줄은 이견 줄로 바꿔 대기·이견이 함께 보이지 않게 함
          st.lastReport.text = `⚠️ Aside 검증 이견: ${note}\n\n${prevText.replace(/^⏳[^\n]*\n+/, '')}`.slice(0, 6000);
        }
      }
      recordReportVerifyLesson(db, mission, note);
      const msg = `⚠️ ${slotLabel(pr.slot)} 보고에 대한 Aside 검증 이견: ${note}`;
      leadSay(db, mission, '보고 검증 결과', msg);
      sendTelegramReport(db.settings, `${mission.title} 보고 검증 이견`, msg, `projreport-late:${mission.id}:${pr.slot}`).catch(() => {});
    }
    return false;
  }
  let top = '';
  let consultNote = '';
  if (consult) {
    const v = consultVerdict(consult.summary);
    pr.verdict = v;
    consultNote = v === 'disagree' ? clampSentence(stripVerdict(consult.summary), 200) : '';
    if (v === 'disagree' && consultNote) recordReportVerifyLesson(db, mission, consultNote);
    top = v === 'disagree' ? `⚠️ Aside 검증 이견: ${consultNote}` : '✅ Aside 검증: 사실 확인됨';
  } else if (timedOut) {
    pr.verdict = 'pending';
    top = '⏳ 검증 대기 중 (Aside 검증이 30분 안에 오지 않아 먼저 보냅니다)';
  }
  const text = [top, pr.text].filter(Boolean).join('\n\n');
  leadSay(db, mission, '정기 보고', text);
  pr.status = 'sent';
  pr.sentAt = new Date().toISOString();
  // 홈 '프로젝트 보고' 카드용: 마지막으로 보낸 보고 (다음 보고를 쓰는 동안에도 유지)
  st.lastReport = {
    at: pr.sentAt,
    slot: pr.slot,
    slotLabel: slotLabel(pr.slot),
    verdict: pr.verdict || (consult ? consultVerdict(consult.summary) : 'none'),
    consultNote,
    text: text.slice(0, 6000)
  };
  sendOut(db, mission, pr, text);
  return true;
}

/** 협업 큐 검증(consult)이 돌아왔을 때 (outsourcing-bridge에서 호출) */
export function onReportConsultSubmitted(db, req) {
  const mission = (db.missions || []).find((m) => m.id === req.missionId);
  if (!mission) return false;
  const st = missionLeadState(db, mission.id);
  if (!st.projectReport || st.projectReport.slot !== req.projectReportSlot) return false;
  const r = req.result || {};
  return deliverProjectReport(db, mission, { consult: { summary: r.summary || r.document || '', by: r.by || 'aside' } });
}

function requestVerification(db, mission, pr, factsText, recentText) {
  const { request } = createOutsourcingRequest(db, {
    kind: 'consult',
    worker: 'aside',
    pinnedWorker: 'aside',
    title: `[보고 검증] ${mission.title} ${slotLabel(pr.slot)}`,
    missionId: mission.id,
    reason: '팀장 정기 보고를 대표님께 보내기 전에 사실과 맞는지 검증합니다 (30분 안에 안 오면 "검증 대기 중"으로 먼저 발송).',
    goal: [
      '아래 팀장 보고가 사실 시트·작업 결과·실제 화면(사이트·콘솔·블로그 등 조회만)과 맞는지 검증해 주세요.',
      '제출 summary 첫 줄은 반드시 "판정: 동의" 또는 "판정: 이견 — (틀린 점 한 줄)" 로 시작하세요. 수정·게시·결제 등 조치는 하지 말고 확인만.',
      '',
      pr.text
    ].join('\n'),
    context: `${factsText}\n\n[최근 24시간 결과]\n${recentText}`,
    siteUrl: mission.siteUrl || ''
  });
  request.projectReportSlot = pr.slot;
  pr.consultId = request.id;
  return request;
}

/** 한 프로젝트의 보고 작성 (AGY 답 대기면 { pending: true }) */
export async function composeProjectReport(missionId, slotKey, { now = new Date() } = {}) {
  let db = loadDb();
  let mission = db.missions.find((m) => m.id === missionId);
  if (!mission || !slotKey) return null;
  await collectProjectFacts(db, mission).catch(() => 0);
  applyGoalFromFacts(mission, now);
  let st = missionLeadState(db, missionId);
  const prev = st.projectReport && st.projectReport.slot === slotKey ? st.projectReport : null;
  if (prev && prev.status !== 'writing') return null;
  st.projectReport = { slot: slotKey, status: 'writing', startedAt: prev?.startedAt || now.toISOString() };
  saveDb(db);

  const sheet = buildProjectFacts(db, mission, now);
  const factsText = factsSheetText(sheet, { max: 2200 });
  const recentText = recentResultsText(db, mission, now);
  let res;
  try {
    res = await writeProjectReport({
      mission,
      agents: db.agents,
      settings: db.settings,
      slotKey,
      factsText,
      recentText,
      pendingText: pendingApprovalsText(db, mission),
      directivesText: directivesText(db, mission)
    });
  } catch (err) {
    if (isLeadPending(err)) return { pending: true };
    db = loadDb();
    st = missionLeadState(db, missionId);
    if (st.projectReport?.slot === slotKey) {
      st.projectReport.status = 'failed';
      st.projectReport.error = oneLine(err?.message || err, 200);
    }
    appendLog(db, '총괄 팀장', `"${mission.title}" ${slotLabel(slotKey)} 정기 보고 작성 실패: ${oneLine(err?.message || err, 160)}`, 'warning');
    saveDb(db);
    return { failed: true };
  }
  db = loadDb();
  mission = db.missions.find((m) => m.id === missionId);
  st = missionLeadState(db, missionId);
  if (!mission || st.projectReport?.slot !== slotKey || st.projectReport.status !== 'writing') return null;
  const pr = (st.projectReport = {
    slot: slotKey,
    status: 'verifying',
    report: res.object,
    text: formatProjectReport(mission, res.object, slotKey),
    planner: res.label || '',
    startedAt: st.projectReport.startedAt,
    createdAt: new Date().toISOString(),
    consultId: ''
  });
  const os = getOutsourcingSettings(db.settings);
  const verify = getLeadSettings(db.settings).projectReportVerify !== false && os.enabled;
  if (verify) requestVerification(db, mission, pr, factsText, recentText);
  else deliverProjectReport(db, mission);
  saveDb(db);
  await flushCloudBackup(db);
  return { written: true, verifying: verify };
}

/** AGY가 보고 판단을 제출하면 이어서 (lead-desk-bridge) */
export async function resumeProjectReport(missionId, slotKey) {
  return composeProjectReport(missionId, slotKey);
}

/** 6시간마다 프로젝트 실측치 새로 받기 + 목표 현재값 자동 갱신 */
export async function refreshProjectFacts({ now = new Date(), force = false } = {}) {
  const db = loadDb();
  let changed = 0;
  for (const m of reportMissions(db)) {
    const last = Date.parse(m.facts?.collectedAt || 0) || 0;
    if (!force && now.getTime() - last < FACTS_REFRESH_MS) continue;
    await collectProjectFacts(db, m, { force: true, now }).catch(() => 0);
    changed++;
  }
  if (changed) saveDb(db);
  return changed;
}

/** 매분(opsTick): 보고 시각이면 작성, 검증 30분 지나면 발송 */
export async function runProjectReports({ now = new Date(), force = false, missionId = '' } = {}) {
  const db = loadDb();
  const times = normalizeReportTimes(db.settings?.reportTimes);
  const slot = force ? `수시 ${new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')}` : reportSlotKey(times, now);
  const results = [];
  for (const m of reportMissions(db).filter((x) => !missionId || x.id === missionId)) {
    const st = missionLeadState(db, m.id);
    if (slot && (force || isReportDue(st.projectReport, slot))) {
      const r = await composeProjectReport(m.id, slot, { now }).catch((err) => ({ failed: true, error: oneLine(err?.message, 120) }));
      results.push({ missionId: m.id, slot, ...(r || {}) });
    }
  }
  // 검증이 30분 안에 안 오면 "검증 대기 중"으로 먼저 발송
  const fresh = loadDb();
  let sent = 0;
  for (const m of reportMissions(fresh)) {
    const pr = missionLeadState(fresh, m.id).projectReport;
    if (pr?.status === 'verifying' && now.getTime() - Date.parse(pr.createdAt || 0) >= VERIFY_WAIT_MS) {
      if (deliverProjectReport(fresh, m, { timedOut: true })) sent++;
    }
  }
  if (sent) {
    saveDb(fresh);
    await flushCloudBackup(fresh);
  }
  return results;
}

export { fmtKst };
