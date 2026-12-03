// hub/lead-desk-bridge.js: 팀장 업무함 답이 오면 원래 일(검수·작전 계획·마일스톤)을 이어서 처리
import { refreshLeadJobs, setLeadJobHandler } from '../lead-desk.js';
import { flushCloudBackup, loadDb, saveDb } from '../store.js';
import { processTaskResult, supersedeAssignment } from './task-results.js';
import { opsCycle, requestOpsCycle } from './lead-ops.js';
import { runOpinionPanels } from './opinion-panel.js';
import { autoStartLiveMissionTasks, updateMissionStatus } from './missions.js';
import { appendLog } from '../store.js';
import { botConnected, getLeadSettings, isAgentExhausted, isNaverLoginTask, pickBotOrDevMember } from '../lead-engine.js';
import { buildDispatchPrompt } from '../orchestrator.js';
import { DEV_TEAM, dispatchDevTeamTask } from './dev-policy.js';
import { leadSay } from './missions.js';
import { resumeSystemAudit } from './system-audit.js';
import { resumeProjectReport } from './project-report.js';
import { agyLeadName } from '../lead-desk.js';
import { appendMessage } from '../store.js';
import { sendTelegramText } from '../telegram.js';

/** AGY 팀장이 회의실 대표님 말씀에 답을 내면 회의실(텔레그램에서 온 말이면 텔레그램도)에 올림 */
export async function postLeadChatAnswer(jobId, refs = {}) {
  const db = loadDb();
  const j = (db.leadJobs || []).find((x) => x.id === jobId);
  if (!j || j.status !== 'done') return null;
  const r = j.result || {};
  const reply = String(r.reply || r.answer || r.text || '').trim();
  j.status = 'used';
  j.updatedAt = new Date().toISOString();
  if (!reply) {
    appendLog(db, '회의실', `AGY 팀장 답변(${j.id})이 비어 있어 올리지 않았습니다.`, 'warning');
    saveDb(db);
    return null;
  }
  const msg = appendMessage(db, {
    missionId: refs.missionId || '',
    senderId: 'agent_gemini_neon',
    senderName: agyLeadName(db),
    senderRole: '총괄 팀장 · AGY',
    senderShortCode: 'AG',
    senderAccent: '#0E6245',
    targetAgentId: 'ceo',
    statusText: 'AGY 팀장 답변',
    type: 'reply',
    text: reply.slice(0, 3000)
  });
  appendLog(db, '회의실', `AGY 팀장이 대표님 말씀에 답했습니다 (${j.id}).`, 'info');
  saveDb(db);
  await flushCloudBackup(db);
  const tg = db.settings?.telegram || {};
  if (refs.channel === 'telegram' && tg.botToken && tg.chatId) {
    const safe = reply.slice(0, 1500).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await sendTelegramText(tg.botToken, tg.chatId, `<b>${agyLeadName(db)}</b>: ${safe}`).catch(() => {});
  }
  return msg;
}

const MUSE_STALE_MS = 3 * 3600 * 1000;
const STALE_BRIDGE_MS = 45 * 60 * 1000; // 오프라인 봇이 45분 동안 가져가지 않으면 즉시 재배정
const STUCK_BRIDGE_MS = 2 * 3600 * 1000; // 접속은 하는데 2시간째 처리 안 하면 즉시 재배정
const nudgedAt = new Map();
const BOT_IDS = ['agent_cue', 'agent_muse', 'agent_pickle', 'agent_instinct', 'agent_vooy'];
const IDLE_FILL_MS = 2 * 3600 * 1000;
let lastIdleFillAt = 0;

/** 접속 중인데 할 일이 0건인 봇 → 설정(fillIdleBots=true)일 때만 추가 배정 (기본 OFF: 곁가지 서브태스크 증식 방지) */
async function fillIdleBots(db) {
  if (!getLeadSettings(db.settings).fillIdleBots) return;
  if (Date.now() - lastIdleFillAt < IDLE_FILL_MS) return;
  const openOf = (id) => (db.tasks || []).filter((t) => t.assigneeId === id && !['completed', 'rejected'].includes(t.status)).length;
  const idle = BOT_IDS.filter((id) => botConnected(db, id, 3) && openOf(id) === 0);
  if (!idle.length) return;
  const missions = (db.missions || []).filter((m) => m.mode === 'project' && !m.isRoutineHub && (m.plan?.milestones || []).some((x) => x.status === 'doing'));
  if (!missions.length) return;
  lastIdleFillAt = Date.now();
  const openInMission = (mid) => (db.tasks || []).filter((t) => t.missionId === mid && !['completed', 'rejected'].includes(t.status)).length;
  const target = missions.sort((a, b) => openInMission(a.id) - openInMission(b.id))[0];
  appendLog(db, '총괄 팀장', `놀고 있는 봇 ${idle.length}명(${idle.map((id) => db.agents.find((a) => a.id === id)?.name).join(', ')}) → "${target.title}"에서 추가 배정 검토`, 'info');
  saveDb(db);
  opsCycle(target.id, { fillIdle: idle }).catch((err) => console.warn('idle fill failed:', err.message));
}

/** 봇이 안 가져가는 작업 → 성격 맞는 다른 봇 → 2차 지연 시 바로 개발팀 Aside로 승격 */
function rebalanceBridgeTasks(db) {
  const now = Date.now();
  let changed = 0;
  const seenH = (id) => {
    const at = db.agentConnections?.[id]?.lastSeenAt;
    return at ? (now - Date.parse(at)) / 3600000 : Infinity;
  };
  for (const t of db.tasks || []) {
    if (DEV_TEAM[t.assigneeId] && ['queued', 'awaiting_bridge'].includes(t.status)) {
      if (dispatchDevTeamTask(db, t)) changed += 1;
      continue;
    }
    if (t.status !== 'awaiting_bridge') continue;
    if (t.category === 'opinion') continue; // 의견 패널은 마감까지 기다릴 뿐 다른 팀원에게 넘기지 않음
    const age = now - Date.parse(t.updatedAt || t.createdAt);
    // 12/3: Meta Muse는 실시간이 아니라 앱이 정해진 때(일정·대표님이 열 때) MCP로 업무를 확인함 → 3시간 기준
    const isMuse = t.assigneeId === 'agent_muse';
    if (age < (isMuse ? MUSE_STALE_MS : STALE_BRIDGE_MS)) continue;
    const ag = db.agents.find((a) => a.id === t.assigneeId);
    const offline = seenH(t.assigneeId) > (isMuse ? 3 : 1);
    // 네이버 로그인 업무는 Muse 전담: 다른 봇에게 넘기지 않고 한 번만 알림 (Cue·피클은 네이버에 로그인할 수 없음)
    if (isMuse && isNaverLoginTask(t)) {
      if (!t.museWaitNotified) {
        t.museWaitNotified = new Date().toISOString();
        const mission0 = db.missions.find((m) => m.id === t.missionId);
        const seenAt = db.agentConnections?.agent_muse?.lastSeenAt;
        const seenTxt = seenAt ? new Date(seenAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Seoul' }) : '기록 없음';
        if (mission0) leadSay(db, mission0, 'Muse 대기', `"${t.title}"은(는) 네이버 로그인이 필요해 Meta Muse만 할 수 있어 다른 팀원에게 넘기지 않고 기다립니다. (Muse 마지막 업무함 확인 ${seenTxt}) 급하면 Muse 앱을 열어 "CEO Office 업무 확인"을 요청해 주세요.`);
        changed += 1;
      }
      continue;
    }
    if (!offline && age < STUCK_BRIDGE_MS) continue;
    if (Number(t.botHandoffs || 0) >= 2) continue;
    t.triage = t.triage || { retries: 0, tried: [] };
    if (ag?.id && !t.triage.tried.includes(ag.id)) t.triage.tried.push(ag.id);
    // 2차 지연부터는 비동기 봇끼리 핑퐁하지 않고 바로 개발팀 Aside로 승격 (단, 현실 행동 작업·한도 소진 제외)
    const isRealWorld = /전화|예약\s*확정|결제|송금|대외\s*발송|방문/.test(`${t.title || ''} ${t.description || ''}`);
    const asideAg = db.agents.find((a) => a.id === 'agent_aside' && a.active && !a.retired);
    const canEscalateAside = Boolean(!isRealWorld && asideAg && !t.triage.tried.includes('agent_aside') && !isAgentExhausted(asideAg, db.settings));
    const alt = Number(t.botHandoffs || 0) >= 1 && canEscalateAside
      ? asideAg
      : pickBotOrDevMember(db, t, t.triage.tried) || (canEscalateAside ? asideAg : null);
    if (!alt) continue;
    const mission = db.missions.find((m) => m.id === t.missionId);
    const prevAssignee = t.assigneeId;
    t.assigneeId = alt.id;
    supersedeAssignment(t, prevAssignee, '응답 지연 재배정');
    t.botHandoffs = Number(t.botHandoffs || 0) + 1;
    t.updatedAt = new Date().toISOString();
    if (mission) t.dispatchPrompt = buildDispatchPrompt(alt, t, mission, db);
    if (DEV_TEAM[alt.id]) dispatchDevTeamTask(db, t);
    const ageMins = Math.max(1, Math.round(age / 60000));
    const why = offline ? `${ag?.name || '담당'} 앱이 ${ageMins}분째 가져가지 않음` : `${ag?.name || '담당'}가 ${ageMins}분째 처리하지 않음`;
    appendLog(db, '총괄 팀장', `"${t.title}" → ${alt.name}에게 재배정 (${why})`, 'info');
    if (mission) leadSay(db, mission, '자동 재배정', `"${t.title}"을(를) ${alt.name}에게 넘겼습니다. (${why})`);
    changed += 1;
  }
  return changed;
}

/** 검수 대기(review_pending) 작업을 다시 검수 → 팀장 답이 있으면 그대로 쓰고, 업무함이 만료됐으면 Gemini API로 */
export async function resumeReviewTask(taskId) {
  const db = loadDb();
  const task = db.tasks.find((t) => t.id === taskId);
  if (!task || task.status !== 'review_pending') return null;
  const agent = db.agents.find((a) => a.id === task.assigneeId);
  const mission = db.missions.find((m) => m.id === task.missionId);
  const out = await processTaskResult(db, task, agent, mission, { output: task.output, executionModeUsed: task.executionModeUsed });
  updateMissionStatus(db, task.missionId);
  saveDb(db);
  await flushCloudBackup(db);
  if (out.requeued) setTimeout(() => autoStartLiveMissionTasks(task.missionId).catch(() => {}), 1500);
  if (task.status === 'completed' && mission) requestOpsCycle(mission.id, '검수 완료');
  return out;
}

setLeadJobHandler(async ({ id, purpose, refs = {} }) => {
  if (purpose === 'chat') return postLeadChatAnswer(id, refs);
  if (purpose === 'review' && refs.taskId) return resumeReviewTask(refs.taskId);
  if (purpose === 'system_audit' && refs.auditKey) return resumeSystemAudit(refs.auditKey);
  if (purpose === 'report' && refs.missionId && refs.reportSlot) return resumeProjectReport(refs.missionId, refs.reportSlot);
  if (purpose === 'panel') return runOpinionPanels();
  if (refs.missionId) return opsCycle(refs.missionId, refs.fillIdle?.length ? { fillIdle: refs.fillIdle, fillSlot: refs.fillSlot } : {});
  return null;
});

/** 매분: 근무 상태에 맞게 담당 재배정, 답이 왔거나 만료된 검수 대기 작업 이어서 처리 */
export async function leadDeskTick() {
  const db = loadDb();
  await fillIdleBots(db);
  const moved = rebalanceBridgeTasks(db);
  if (refreshLeadJobs(db) || moved) saveDb(db);
  // 오늘 한도 소진으로 멈춘 작업: 10분마다 다시 배정 시도 (봇·개발팀으로 대체)
  const exhausted = (t) => {
    const ag = db.agents.find((a) => a.id === t.assigneeId);
    return ag ? isAgentExhausted(ag, db.settings) : false;
  };
  for (const mid of new Set((db.tasks || []).filter((t) => t.status === 'queued' && (t.quotaHold || exhausted(t))).map((t) => t.missionId))) {
    if (Date.now() - (nudgedAt.get(mid) || 0) < 10 * 60 * 1000) continue;
    nudgedAt.set(mid, Date.now());
    autoStartLiveMissionTasks(mid).catch(() => {});
  }
  const fresh = loadDb();
  const live = new Set((fresh.leadJobs || []).filter((j) => ['open', 'claimed'].includes(j.status)).map((j) => j.refs?.taskId).filter(Boolean));
  const waiting = (fresh.tasks || [])
    .filter((t) => t.status === 'review_pending' && !live.has(t.id) && !(t.review?.retryAfter && Date.parse(t.review.retryAfter) > Date.now()))
    .slice(0, 3);
  for (const t of waiting) await resumeReviewTask(t.id);
  const liveAuditKeys = new Set(
    (fresh.leadJobs || [])
      .filter((j) => j.purpose === 'system_audit' && ['open', 'claimed'].includes(j.status))
      .map((j) => j.refs?.auditKey)
      .filter(Boolean)
  );
  const waitingAudits = (fresh.systemAudits || []).filter((a) => a.status === 'pending' && a.auditKey && !liveAuditKeys.has(a.auditKey)).slice(0, 2);
  for (const a of waitingAudits) await resumeSystemAudit(a.auditKey);
}
