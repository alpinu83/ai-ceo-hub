// hub/routines.js: server.js에서 분리 (공유 로직)
import { leadDeskTick } from './lead-desk-bridge.js';
import { refreshProjectFacts, runProjectReports } from './project-report.js';
import { maybeSendInboxDigest } from './ceo-inbox.js';
import { appendLog, flushCloudBackup, getCloudPersistenceStatus, loadDb, saveDb, uid } from '../store.js';
import { buildDailyBriefing, buildDefaultRoutines, dueSlotKeys, kstParts, normalizeDays, normalizeTimes, runOpsCheck } from '../operations.js';
import { buildDispatchPrompt } from '../orchestrator.js';
import { findScopeViolations, getLeadSettings, isAgentExhausted, findOutputViolations } from '../lead-engine.js';
import { getAiProviderHealth, exportQuotaState } from '../ai-guard.js';
import { getGithubRepoConfig } from '../it-devops.js';
import { getOutsourcingSettings } from '../outsourcing.js';
import { sendTelegramGated } from '../telegram.js';
import { autoStartLiveMissionTasks, hasOpenMilestones, isCeoStopNote, leadSay, updateMissionStatus } from './missions.js';
import { flushTelegramQueue, notifyTelegramAnomaly } from './notify.js';
import { DEV_TEAM, dispatchDevTeamTask } from './dev-policy.js';
import { getMissionRepoCfg, isCodeTask } from './code-pipeline.js';
import { currentMilestone, isOpsMission, isWaitingMilestoneExpired, opsCycle, requestOpsCycle, runLeadFollowUp, runPendingOpsCycles, unstickStaleWaitingMilestone } from './lead-ops.js';
import { runOpinionPanels } from './opinion-panel.js';
import { outsourceTask, supersedeAssignment } from './task-results.js';
import { outsourcingWatch } from './outsourcing-bridge.js';
import { collectSystemAuditTelemetry, runAsideSystemCheck } from './system-audit.js';
import { shortsLeadTick } from './shorts-lead.js';
import { kickShortsFactory } from './shorts.js';

// ================================================================
// 회사 운영 엔진: 루틴(정기) 업무 · 정기 점검 · 자동 복구(워치독) · 일일 마감 보고
// ================================================================
export const OPS_SELF_URL = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://ai-ceo-hub.onrender.com';

export const INTERNAL_AI_PROVIDERS = new Set(['exaone', 'gemini', 'groq', 'openrouter']);

export let opsTickRunning = false;

export let lastWatchdogAt = 0;

// first team-lead follow-up runs ~10 minutes after boot (not instantly after a Render restart)
export let lastLeadFollowUpAt = Date.now() - 20 * 60 * 1000;

export const routineRunsInFlight = new Set();

export function describeRoutineSchedule(r) {
  const days = r.days || [];
  const label = ['일', '월', '화', '수', '목', '금', '토'];
  return `${days.length ? days.map((d) => label[d]).join('·') : '매일'} ${(r.times || []).join(', ')}`;
}

export function ensureRoutines(db) {
  if (!Array.isArray(db.routines)) {
    db.routines = buildDefaultRoutines(db.missions || []);
    return true;
  }
  if (!db.settings?.systemAuditRoutineDismissed && !db.routines.some((r) => r.id === 'rtn_lead_system_audit' || r.kind === 'system_audit')) {
    const def = buildDefaultRoutines(db.missions || []).find((r) => r.id === 'rtn_lead_system_audit');
    if (def) {
      db.routines.push(def);
      return true;
    }
  }
  return false;
}

export function getRoutineHubMission(db) {
  let m = db.missions.find((x) => x.isRoutineHub);
  if (m) return m;
  const lead = db.agents.find((a) => a.tier === 'lead' && a.active) || db.agents[0];
  m = {
    id: uid('msn'),
    title: '정기 업무 (루틴)',
    directive: '루틴 업무 메뉴에 등록된 정기 업무를 담당 팀원이 정해진 시간마다 수행합니다.',
    domain: 'business',
    costPolicy: db.settings.defaultCostPolicy || 'free_first',
    mode: 'one_off',
    githubRepo: '',
    githubBranch: 'main',
    siteUrl: '',
    extraRepos: [],
    phase: 1,
    phaseHistory: [],
    leadAgentId: lead?.id || 'agent_gemini_neon',
    status: 'in_progress',
    createdAt: new Date().toISOString(),
    leadPlanSummary: '',
    finalReport: '',
    isRoutineHub: true
  };
  db.missions.push(m);
  return m;
}

export function performOpsCheck(db) {
  const cfg = getGithubRepoConfig(db.settings);
  return runOpsCheck({
    db,
    githubToken: cfg.token,
    repos: cfg.allowedRepos,
    aiHealth: getAiProviderHealth(),
    cloudStatus: getCloudPersistenceStatus(),
    selfUrl: OPS_SELF_URL
  });
}

export function createRoutineTask(routine) {
  const db = loadDb();
  const r = db.routines.find((x) => x.id === routine.id) || routine;
  const mission = db.missions.find((m) => m.id === r.missionId) || getRoutineHubMission(db);
  const agentMap = Object.fromEntries(db.agents.map((a) => [a.id, a]));
  let ag = agentMap[r.assigneeId];
  if (!ag?.active || ag.tier === 'lead') {
    const isCodeRoutine =
      ['agent_it_dev', 'agent_it_sec', 'agent_it_qa'].includes(r.assigneeId) ||
      /코드|저장소|보안|사이트|SEO|계산기/.test(`${r.title || ''} ${r.description || ''}`);
    ag =
      (isCodeRoutine ? db.agents.find((a) => a.active && (a.id === 'agent_aside' || a.id === 'agent_agy')) : null) ||
      db.agents.find((a) => a.active && a.tier !== 'lead' && INTERNAL_AI_PROVIDERS.has(a.provider)) ||
      db.agents.find((a) => a.active && a.tier !== 'lead' && a.id === 'agent_aside') ||
      db.agents.find((a) => a.active && a.tier !== 'lead') ||
      db.agents[0];
  }
  const now = new Date().toISOString();
  const task = {
    id: uid('tsk'),
    missionId: mission.id,
    phase: Number(mission.phase) || 1,
    title: `[루틴] ${r.title} (${kstParts().date})`,
    description: r.description || r.title,
    assigneeId: ag.id,
    domain: mission.githubRepo && (ag.team === 'it' || /코드|사이트|저장소|수정/.test(r.description || '')) ? 'it_ops' : mission.domain,
    status: ag.connectionMode === 'bridge' ? 'awaiting_bridge' : 'queued',
    requiresApproval: false,
    estimatedCostKRW: 0,
    dispatchPrompt: '',
    output: '',
    executionModeUsed: '',
    source: 'routine',
    routineId: r.id,
    createdAt: now,
    updatedAt: now
  };
  task.dispatchPrompt = buildDispatchPrompt(ag, task, mission);
  db.tasks.unshift(task);
  if (DEV_TEAM[ag.id]) dispatchDevTeamTask(db, task);
  mission.status = 'in_progress';
  r.lastTaskId = task.id;
  saveDb(db);
  autoStartLiveMissionTasks(mission.id).catch(() => {});
  return { task, mission, agent: ag };
}

export async function runRoutine(routineId, { slotKeys = [], manual = false } = {}) {
  if (routineRunsInFlight.has(routineId)) return { ok: false, error: '이미 실행 중입니다.' };
  routineRunsInFlight.add(routineId);
  try {
    let db = loadDb();
    ensureRoutines(db);
    const r = db.routines.find((x) => x.id === routineId);
    if (!r) return { ok: false, error: '루틴을 찾을 수 없습니다.' };
    if (slotKeys.length) r.runKeys = [...(r.runKeys || []), ...slotKeys].slice(-30);
    r.lastRunAt = new Date().toISOString();
    r.lastStatus = 'running';
    r.runCount = (r.runCount || 0) + 1;
    saveDb(db);

    let status = 'ok';
    let result = '';
    let anomalies = [];
    let telegramHtml = '';
    if (r.kind === 'system_audit') {
      const slotKey = slotKeys[0] ? `aside_check:routine:${slotKeys[0]}` : '';
      const auditRes = await runAsideSystemCheck({ auditKey: slotKey, manual, windowHours: 24, trigger: manual ? 'manual' : 'routine' });
      status = auditRes.status === 'pending' ? 'pending' : auditRes.ok ? 'ok' : 'error';
      result = auditRes.result || auditRes.error || 'Aside 정기 시스템 점검을 실행했습니다.';
    } else if (r.kind === 'ops_check' || r.kind === 'briefing') {
      const ops = await performOpsCheck(loadDb());
      anomalies = ops.anomalies;
      status = ops.status;
      if (r.kind === 'ops_check') {
        result = ops.markdown;
      } else {
        const fresh = loadDb();
        const b = buildDailyBriefing({ db: fresh, ops, companyName: fresh.settings.companyName || 'CEO Office' });
        result = `${b.markdown}\n\n---\n#### 상세 점검 결과\n${ops.markdown}`;
        telegramHtml = b.telegramHtml;
      }
    } else {
      const created = createRoutineTask(r);
      status = 'started';
      result = `업무 "${created.task.title}"를 @${created.agent.name}에게 배정하고 실행을 시작했습니다. (${created.mission.title})`;
    }

    db = loadDb();
    const r2 = db.routines.find((x) => x.id === routineId);
    if (r2) {
      r2.lastStatus = status;
      r2.lastResult = result;
      r2.lastFinishedAt = new Date().toISOString();
      if (r.kind === 'task') r2.lastTaskId = r2.lastTaskId || '';
    }
    appendLog(
      db,
      '루틴 업무',
      `${manual ? '[수동 실행] ' : ''}"${r.title}" ${status === 'warning' ? `이상 ${anomalies.length}건 발견` : status === 'started' ? '업무 배정·실행 시작' : '정상 완료'}`,
      status === 'warning' ? 'warning' : 'info'
    );
    saveDb(db);
    await flushCloudBackup(db);

    const tg = db.settings.telegram || {};
    if (telegramHtml && r.notify === 'always' && tg.botToken && tg.chatId) {
      sendTelegramGated(db.settings, 'report', telegramHtml, r.title).catch(() => {});
    } else if (anomalies.length && r.notify !== 'never') {
      notifyTelegramAnomaly(db.settings, `${r.title}: 이상 ${anomalies.length}건`, anomalies.slice(0, 4).join('\n'));
    }
    return { ok: true, status, result };
  } catch (err) {
    const db = loadDb();
    const r = (db.routines || []).find((x) => x.id === routineId);
    if (r) {
      r.lastStatus = 'error';
      r.lastResult = `실행 오류: ${err.message}`;
    }
    appendLog(db, '루틴 업무', `루틴 실행 오류: ${err.message}`, 'warning');
    saveDb(db);
    return { ok: false, error: err.message };
  } finally {
    routineRunsInFlight.delete(routineId);
  }
}

// ================================================================
// 팀장 자동 정리: 대표님이 이미 접은 일·오래된 곁가지 일을 팀장이 스스로 닫음 (대표님이 따로 정리하지 않아도 되게)
//   1) 이 업무에 대한 대표님의 가장 최근 직접 결정(ceoDecision)이 중단·종료 지시인데 아직 열려 있는 작업
//      (예전에 내려진 중단 지시가 당시 규칙으로 반영되지 않아 남은 작업 포함)
//   2) 놀고 있는 봇 채우기(idle_fill)로 만든 곁가지 작업이 24시간 넘게 열려 있는 경우 (기본 OFF 이후 남은 잔여분)
//   결재 대기(awaiting_approval)·실행 중(running)·개발팀 작업은 건드리지 않음
// ================================================================
export const AUTO_CLOSE_STATUSES = ['queued', 'awaiting_bridge', 'blocked', 'review_pending'];
export const IDLE_FILL_STALE_MS = 24 * 3600 * 1000;

export function autoCloseObsoleteTasks(db, now = Date.now()) {
  const closed = [];
  const nowIso = new Date(now).toISOString();
  for (const t of db.tasks || []) {
    if (!AUTO_CLOSE_STATUSES.includes(t.status)) continue;
    if (DEV_TEAM[t.assigneeId]) continue;
    const stopNote = String(t.ceoDecision?.feedback || '').trim();
    const ceoStopped = Boolean(stopNote) && ['revision_requested', 'rejected'].includes(t.ceoDecision?.decision) && isCeoStopNote(stopNote);
    const created = Date.parse(t.createdAt || t.updatedAt || nowIso);
    const staleIdle = t.source === 'idle_fill' && Number.isFinite(created) && now - created > IDLE_FILL_STALE_MS;
    if (!ceoStopped && !staleIdle) continue;
    const reason = ceoStopped
      ? `대표님 중단 지시(${String(t.ceoDecision?.at || '').slice(0, 10)}: "${stopNote.slice(0, 80)}")에 따라 팀장이 정리`
      : '곁가지(놀고 있는 봇 채우기) 작업이 24시간 넘게 남아 팀장이 정리';
    t.status = 'rejected';
    t.rejectionReason = `팀장 자동 정리: ${reason}`;
    t.autoClosedAt = nowIso;
    t.updatedAt = nowIso;
    delete t.blockedReason;
    // 연결된 협업 요청도 함께 닫음 (작업만 닫고 요청이 남아 다른 팀원이 가져가지 않게)
    if (t.outsourceId) {
      const req = (db.outsourcing || []).find((r) => r.id === t.outsourceId);
      if (req && ['open', 'claimed', 'needs_ceo'].includes(req.status)) {
        req.status = 'cancelled';
        req.updatedAt = nowIso;
        if (!Array.isArray(req.history)) req.history = [];
        req.history.push({ at: nowIso, event: 'cancelled', by: '총괄 팀장(자동 정리)' });
      }
    }
    const mission = (db.missions || []).find((m) => m.id === t.missionId);
    if (mission) {
      try {
        leadSay(db, mission, '자동 정리', `"${t.title}"을(를) 닫았습니다. (${reason})`);
      } catch {}
    }
    closed.push({ id: t.id, title: t.title, reason });
  }
  return closed;
}

/**
 * Self-maintenance: recover stuck work and restart stalled AI tasks without the CEO noticing.
 */
export async function runWatchdog() {
  const db = loadDb();
  const now = Date.now();
  const ageMin = (iso) => (iso ? (now - new Date(iso).getTime()) / 60000 : Infinity);
  const agentMap = Object.fromEntries(db.agents.map((a) => [a.id, a]));
  const actions = [];
  const exhausted = [];
  const nowIso = new Date().toISOString();

  for (const t of db.tasks) {
    if (t.status === 'running' && ageMin(t.updatedAt) > 20) {
      t.status = 'queued';
      t.updatedAt = nowIso;
      actions.push(`멈춘 작업 복구 "${t.title}"`);
    }
  }

  const relaunch = new Set();
  // 봇 팀원(Muse·Cue 등)이 6시간 넘게 안 가져간 업무: 대표님 범위 밖이면 보류, 실제 전화·결제·발송이 아니면 내부 AI로 재배정
  const EXTERNAL_BOTS = new Set(['pickle', 'manus', 'muse', 'vooy', 'instinct']);
  const fallbackAgent =
    (agentMap.agent_groq?.active && agentMap.agent_groq) ||
    db.agents.find((a) => a.active && INTERNAL_AI_PROVIDERS.has(a.provider) && a.tier !== 'lead' && a.provider !== 'exaone');
  for (const t of db.tasks) {
    if (t.status !== 'awaiting_bridge') continue;
    if (t.category === 'opinion') continue; // 의견 패널 답은 마감까지 기다릴 뿐 다른 AI로 대신하지 않음
    const ag = agentMap[t.assigneeId];
    if (!ag || !EXTERNAL_BOTS.has(ag.provider) || ageMin(t.updatedAt) < 90) continue;
    const mission = db.missions.find((m) => m.id === t.missionId);
    const text = `${t.title} ${t.description || ''}`;
    const outOfScope = mission ? findScopeViolations(mission, text) : [];
    if (outOfScope.length) {
      t.status = 'rejected';
      t.updatedAt = nowIso;
      t.output = `${t.output || ''}\n\n[자동 보류] 대표님이 정한 업무 범위 밖(${outOfScope.join(', ')})이라 진행하지 않습니다.`.trim();
      actions.push(`범위 밖 외부 업무 보류 "${t.title}"`);
      continue;
    }
    if (/전화|예약\s*확정|결제|송금|대외\s*발송|방문/.test(text) || !fallbackAgent || !mission) continue;
    t.description = `${t.description || ''}\n[자동 재배정] ${ag.name} 앱이 90분 동안 가져가지 않아 내부 AI가 대신 처리합니다. 외부 앱에서만 할 수 있는 일은 대표님 실행 가이드로 정리하세요.`;
    supersedeAssignment(Object.assign(t, { assigneeId: fallbackAgent.id }), ag?.id, '봇 무응답 90분');
    t.status = 'queued';
    t.updatedAt = nowIso;
    t.dispatchPrompt = buildDispatchPrompt(fallbackAgent, t, mission, db);
    relaunch.add(t.missionId);
    actions.push(`봇 팀원 무응답(90분) → 재배정 "${t.title}" (${ag.name} → ${fallbackAgent.name})`);
  }

  // 결재 대기 상태인데 실제 대기 결재가 없는 업무는 상태를 바로잡음
  for (const m of db.missions) {
    if (m.status === 'waiting_approval' && !db.approvals.some((a) => a.missionId === m.id && a.status === 'pending')) {
      updateMissionStatus(db, m.id);
      if (m.status === 'waiting_approval') m.status = 'in_progress';
      actions.push(`업무 상태 정정 "${m.title}"`);
    }
  }

  // 계획 마일스톤이 남았는데 '완료'로 닫힌 프로젝트는 다시 진행 중으로 (예전 판정으로 닫힌 것 자동 복구)
  for (const m of db.missions) {
    if (m.status === 'completed' && hasOpenMilestones(m)) {
      m.status = 'in_progress';
      actions.push(`마일스톤이 남은 프로젝트 재개 "${m.title}"`);
    }
  }

  // 작전 계획을 아직 못 세웠거나, 오판 waiting에 갇혔거나, 진행 작업·결재 없이 유휴 정지된 프로젝트는 자동 복구
  const duePlan = [];
  for (const m of db.missions) {
    if (!isOpsMission(m) || m.status === 'completed') continue;
    const unstuck = unstickStaleWaitingMilestone(db, m, now);
    if (unstuck) {
      duePlan.push({ m, reason: '오판 기한 대기 자동 해제' });
      actions.push(`오판 기한 대기 자동 해제 "${m.title}" (${unstuck.title})`);
      continue;
    }
    const hasOpenTask = db.tasks.some(
      (t) =>
        t.missionId === m.id &&
        ['queued', 'running', 'awaiting_bridge', 'awaiting_approval', 'outsourced', 'review_pending'].includes(t.status)
    );
    const hasPendingApr = (db.approvals || []).some((a) => a.missionId === m.id && a.status === 'pending');
    const hasOpenLeadJob = (db.leadJobs || []).some((j) => ['open', 'claimed'].includes(j.status) && j.missionId === m.id);
    if (!m.plan?.milestones?.length && !hasOpenTask) {
      duePlan.push({ m, reason: '계획 재시도' });
      actions.push(`작전 계획 재시도 "${m.title}"`);
      continue;
    }
    if (hasOpenTask || hasPendingApr || hasOpenLeadJob) continue;
    const ms = currentMilestone(m.plan);
    const lastPlanMin = ageMin(db.leadState?.missions?.[m.id]?.lastPlanAt || m.updatedAt || m.createdAt);
    if (m.plan?.needsReplan && lastPlanMin >= 10) {
      duePlan.push({ m, reason: '재계획 자동 재시도' });
      actions.push(`재계획 자동 재시도 "${m.title}"`);
    } else if (ms && ['todo', 'doing'].includes(ms.status) && lastPlanMin >= 15) {
      duePlan.push({ m, reason: '유휴 프로젝트 자동 재개' });
      actions.push(`유휴 프로젝트 자동 재개 "${m.title}"`);
    } else if (isWaitingMilestoneExpired(m, now) && lastPlanMin >= 15) {
      // 대기 기한이 지난 waiting 마일스톤: 다시 판정하지 않으면 프로젝트가 계속 멈춰 있음 (12/3 쇼츠 13:00 대기 후 4시간+ 정지)
      duePlan.push({ m, reason: '대기 기한 경과 자동 재개' });
      actions.push(`대기 기한 경과 자동 재개 "${m.title}" (${ms.title})`);
    }
  }

  // 쇼츠 자동 제작기 대기열이 15분 넘게 멈춰 있으면 즉시 workflow_dispatch 재시도 (단, 401/403 토큰 권한 오류 중에는 무의미한 재시도 중단)
  let shouldKickShorts = false;
  if (db.shorts && Array.isArray(db.shorts.jobs)) {
    const kickBlocked = db.shorts.kickBlockedUntil && Date.parse(db.shorts.kickBlockedUntil) > now;
    const staleQueued = db.shorts.jobs.filter(
      (j) =>
        j?.status === 'queued' &&
        (!j.retryAfter || Date.parse(j.retryAfter) <= now) &&
        ageMin(j.updatedAt || j.createdAt) >= 15
    );
    if (!kickBlocked && staleQueued.length && now - Date.parse(db.shorts.lastKickAt || 0) >= 20 * 60 * 1000) {
      db.shorts.lastKickAt = nowIso;
      shouldKickShorts = true;
      actions.push(`쇼츠 제작기 즉시 호출 재시도 (대기 ${staleQueued.length}건)`);
    }
  }

  const cooling = new Set(getAiProviderHealth().cooldowns.map((c) => c.provider));
  const allAiCooling = ['gemini', 'groq', 'openrouter'].every((p) => cooling.has(p));
  if (!allAiCooling) {
    for (const t of db.tasks) {
      if (t.status !== 'queued') continue;
      const ag = agentMap[t.assigneeId];
      if (!ag?.active || !INTERNAL_AI_PROVIDERS.has(ag.provider)) continue;
      // 오늘 한도 소진으로 대체 팀원도 없어 멈춘 작업은 재시도 횟수를 쓰지 않고 자정까지 대기
      if (t.quotaHold && isAgentExhausted(ag, db.settings)) continue;
      const age = ageMin(t.updatedAt);
      const retryWaitMin = [3, 10, 30][Number(t.autoRetries || 0)] ?? 30;
      if (age < retryWaitMin || age > 3 * 24 * 60) continue;
      if (db.tasks.some((x) => x.missionId === t.missionId && x.status === 'running')) continue;
      if ((t.autoRetries || 0) >= 3) {
        if (!t.autoRetryExhausted) {
          t.autoRetryExhausted = true;
          const osW = getOutsourcingSettings(db.settings);
          if (osW.enabled && osW.autoOnFailure && !t.outsourceDeclined) {
            const m = db.missions.find((x) => x.id === t.missionId);
            const kind = m && getMissionRepoCfg(db.settings, m) && isCodeTask(t, ag) ? 'code' : 'task';
            const req = outsourceTask(db, t, { kind, worker: kind === 'code' ? 'antigravity' : 'any', reason: 'AI 엔진으로 3번 실행했지만 결과를 만들지 못함' });
            actions.push(`재시도 3회 소진 → 협업 ${req.id} "${t.title}"`);
          } else {
            exhausted.push(t.title);
            actions.push(`자동 재시도 3회 소진 "${t.title}"`);
          }
        }
        continue;
      }
      t.autoRetries = (t.autoRetries || 0) + 1;
      relaunch.add(t.missionId);
      actions.push(`대기 업무 재실행 "${t.title}" (${t.autoRetries}회차)`);
    }
  }

  // 지침 위반으로 보류된 작업 재검사: 지침을 지켰다고 밝힌 문장까지 위반으로 잡던 판정 오류를 바로잡음
  for (const t of db.tasks) {
    if (t.status !== 'blocked' || !/^지침 위반 반복/.test(String(t.blockedReason || '')) || !t.output || t.violationRechecked) continue;
    const m = db.missions.find((x) => x.id === t.missionId);
    if (!m) continue;
    t.violationRechecked = true;
    if (findOutputViolations(m, t.output).length) continue;
    t.recheckOutput = t.output;
    t.status = 'queued';
    t.updatedAt = nowIso;
    delete t.blockedReason;
    if (t.triage) t.triage.scopeRetries = 0;
    relaunch.add(t.missionId);
    actions.push(`지침 위반 판정 재검사 → 위반 아님, 재검수 "${t.title}"`);
  }

  // 팀장 자동 정리: 대표님이 접은 일·오래된 곁가지 일
  for (const c of autoCloseObsoleteTasks(db, now)) {
    const t = db.tasks.find((x) => x.id === c.id);
    if (t?.missionId) updateMissionStatus(db, t.missionId);
    actions.push(`팀장 자동 정리 "${c.title}"`);
  }

  // 하루 한도 소진 기록을 저장해 서버가 재시작돼도 자정까지 제외가 유지되게 함
  db.aiQuota = exportQuotaState();
  db.settings.opsWatchdog = {
    lastRunAt: nowIso,
    lastActions: actions.slice(0, 10),
    aiCooling: [...cooling]
  };
  if (actions.length) appendLog(db, '자동 복구', actions.join(' / ').slice(0, 600), 'info');
  saveDb(db);
  if (actions.length) flushCloudBackup(db).catch(() => {});
  for (const missionId of relaunch) autoStartLiveMissionTasks(missionId).catch(() => {});
  if (!allAiCooling) {
    for (const item of duePlan) requestOpsCycle(item.m.id, item.reason);
  }
  if (shouldKickShorts && !process.env.CI) {
    kickShortsFactory(db.settings)
      .then((res) => {
        const fresh = loadDb();
        if (!fresh.shorts) return;
        if (res.ok) {
          delete fresh.shorts.lastKickError;
          delete fresh.shorts.kickBlockedStatus;
          delete fresh.shorts.kickBlockedUntil;
          appendLog(fresh, '쇼츠 제작', '대기열 15분+ 감지로 make-shorts.yml 즉시 실행 호출 성공', 'info');
        } else if (!res.skipped) {
          const st = Number(res.status) || 0;
          fresh.shorts.lastKickError = `HTTP ${st || res.error || 'unknown'}`;
          if (st === 401 || st === 403) {
            fresh.shorts.kickBlockedStatus = st;
            fresh.shorts.kickBlockedUntil = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
            appendLog(
              fresh,
              '쇼츠 제작',
              `make-shorts.yml 즉시 호출 권한 차단(${fresh.shorts.lastKickError}) — 24시간 자동 재시도 중단. GitHub 토큰에 alpinu83/shorts-factory Actions 쓰기 권한 추가 후 설정에 저장해 주세요.`,
              'warning'
            );
            notifyTelegramAnomaly(
              fresh.settings,
              '쇼츠 제작기 GitHub 토큰 권한 필요 (HTTP 403)',
              'Hub의 GitHub 토큰에 alpinu83/shorts-factory Actions 쓰기 권한이 없어 즉시 제작이 차단됐습니다(24시간 재시도 중단).\n1) GitHub 토큰 설정에서 shorts-factory 저장소 + Actions(Read and write) 권한 추가\n2) 급한 대기 건은 GitHub Actions에서 수동 실행: https://github.com/alpinu83/shorts-factory/actions/workflows/make-shorts.yml'
            );
          } else {
            appendLog(fresh, '쇼츠 제작', `make-shorts.yml 즉시 호출 실패(${fresh.shorts.lastKickError})`, 'warning');
          }
        }
        saveDb(fresh);
      })
      .catch(() => {});
  }
  try {
    await outsourcingWatch();
  } catch (err) {
    console.warn('outsourcing watch failed:', err.message);
  }
  // 선제 Aside 시스템 점검: 구조적 정체(멈춘 프로젝트·2h+ 미착수 협업·쇼츠 제작 정체·무관 작업 혼입)가 감지되면 6시간 쿨다운으로 Aside가 직접 실측·조치
  if (!process.env.CI) {
    try {
      const freshAuditDb = loadDb();
      const tel = collectSystemAuditTelemetry(freshAuditDb, { windowHours: 24, now: Date.now() });
      const structuralStalls =
        tel.stalledProjects.length + tel.stalledOutsourcing.length + tel.shortsQueueStalls.length + tel.crossProjectTasks.length;
      const recentAudit = (freshAuditDb.systemAudits || []).some((a) => Date.now() - Date.parse(a.createdAt || 0) < 6 * 3600 * 1000);
      if (structuralStalls > 0 && !recentAudit) {
        const kp = kstParts();
        const slot = Math.floor(Number(kp.time.slice(0, 2)) / 6);
        runAsideSystemCheck({ auditKey: `aside_check:stall:${kp.date}:${slot}`, windowHours: 24, trigger: 'proactive_stall' }).catch((err) =>
          console.warn('proactive aside check failed:', err.message)
        );
      }
    } catch {
      // non-fatal
    }
  }
  if (exhausted.length) {
    notifyTelegramAnomaly(db.settings, '자동 재시도 한계 도달', `${exhausted.slice(0, 3).join(', ')} — AI 엔진 한도나 지시 내용을 확인해 주세요.`);
  }
  return { actions };
}

export async function opsTick() {
  if (process.env.CI || opsTickRunning) return;
  opsTickRunning = true;
  try {
    const db = loadDb();
    if (ensureRoutines(db)) {
      saveDb(db);
      await flushCloudBackup(db);
    }
    for (const r of db.routines) {
      const keys = dueSlotKeys(r);
      if (keys.length) await runRoutine(r.id, { slotKeys: keys });
    }
    if (Date.now() - lastWatchdogAt > 5 * 60 * 1000) {
      lastWatchdogAt = Date.now();
      await runWatchdog();
    }
    await leadDeskTick().catch((err) => console.warn('lead desk tick failed:', err.message));
    // 쇼츠 팀장: 주 1회 긴 영상(이번 주 정리) 대본 기획
    try {
      const sdb = loadDb();
      const sres = await shortsLeadTick(sdb);
      if (sres) {
        saveDb(sdb);
        await flushCloudBackup(sdb);
        if (sres.mission) autoStartLiveMissionTasks(sres.mission.id).catch(() => {});
      }
    } catch (err) {
      console.warn('shorts lead tick failed:', err.message);
    }
    // v3: 프로젝트 실측치 갱신(6시간마다) + 설정 시각 정기 보고
    await refreshProjectFacts().catch((err) => console.warn('facts refresh failed:', err.message));
    await runProjectReports().catch((err) => console.warn('project reports failed:', err.message));
    await flushTelegramQueue();
    await maybeSendInboxDigest().catch((err) => console.warn('inbox digest failed:', err.message));
    const leadCfg = getLeadSettings(loadDb().settings);
    const followEveryMs = Math.max(10, Number(leadCfg.followUpMinutes) || 30) * 60 * 1000;
    if (leadCfg.enabled && Date.now() - lastLeadFollowUpAt > followEveryMs) {
      lastLeadFollowUpAt = Date.now();
      await runLeadFollowUp();
    }
    // v3 2단계: 모아 둔 팀장 판단 요청 실행 + 의견 패널 취합 (매 1분 틱 실행)
    await runPendingOpsCycles().catch((err) => console.warn('ops cycles failed:', err.message));
    await runOpinionPanels().catch((err) => console.warn('opinion panels failed:', err.message));
  } catch (err) {
    console.warn('ops tick error:', err.message);
  } finally {
    opsTickRunning = false;
  }
}

export function sanitizeRoutineInput(body, existing = {}) {
  const out = {};
  if (typeof body.title === 'string' && body.title.trim()) out.title = body.title.trim().slice(0, 80);
  if (typeof body.description === 'string') out.description = body.description.trim().slice(0, 2000);
  if (body.times !== undefined) out.times = normalizeTimes(body.times);
  if (body.days !== undefined) out.days = normalizeDays(body.days);
  if (typeof body.missionId === 'string') out.missionId = body.missionId.trim();
  if (typeof body.assigneeId === 'string') out.assigneeId = body.assigneeId.trim();
  if (['anomaly', 'always', 'never'].includes(body.notify)) out.notify = body.notify;
  if (typeof body.enabled === 'boolean') out.enabled = body.enabled;
  if (['task', 'ops_check', 'briefing', 'system_audit'].includes(body.kind) && !existing.id) out.kind = body.kind;
  return out;
}
