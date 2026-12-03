// hub/lead-ops.js: server.js에서 분리 (공유 로직)
import { registerDeliverable } from './task-results.js';
import { askOpinionPanel, hasOpenPanel } from './opinion-panel.js';
import { isPublishTask } from './approval-policy.js';
import { ensureShorts, findShortsMission, isShortsAutopilotMission } from './shorts.js';
import { EXTERNAL_ACTION_RE, pickTwinBot, ASSIGNMENT_RULES, buildCompletionReport, buildMissionDigest, buildPlanningRoster, collectFollowUps, ensureLeadDefaults, findScopeViolations, getLeadSettings, getMissionGoal, isForbiddenCodeTask, markCeoActivity, missionLeadState, rebalanceAssignments, rememberFact } from '../lead-engine.js';
import { appendLog, appendMessage, flushCloudBackup, loadDb, saveDb, uid } from '../store.js';
import { buildDispatchPrompt, draftMissionPlan, planLeadFollowUp, planMilestoneWork, missionRepoSnapshot } from '../orchestrator.js';
import { getAiProviderHealth } from '../ai-guard.js';
import { describeGoogleDataStatus } from '../google-data.js';
import { buildProjectFacts, factsSheetText } from './facts.js';
import { getOutsourcingSettings } from '../outsourcing.js';
import { isLeadPending, leadSpeakerProfile } from '../lead-desk.js';
import { DEV_TEAM, devPolicyRules, dispatchDevTeamTask, routeCodeTask } from './dev-policy.js';
import { sendTelegramReport } from '../telegram.js';
import { MAJOR_DECISION_RE } from './ceo-chat.js';
import { autoStartLiveMissionTasks, leadSay } from './missions.js';
import { getMissionRepoCfg } from './code-pipeline.js';
import { notifyAllApprovalChannels } from './notify.js';
import { requestConsultForApproval, requestConsultForReport } from './outsourcing-bridge.js';
import { buildReportDeliverableBundle, enrichApprovalDeliverables } from './deliverables.js';

export function leadAgentFor(db, mission) {
  return (
    db.agents.find((a) => a.id === (mission?.leadAgentId || 'agent_gemini_neon')) ||
    db.agents.find((a) => a.tier === 'lead') ||
    db.agents[0]
  );
}

export function leadMessage(db, missionId, statusText, text, type = 'plan') {
  const mission = db.missions.find((m) => m.id === missionId);
  const lead = leadSpeakerProfile(db) || leadAgentFor(db, mission) || {};
  return appendMessage(db, {
    missionId: missionId || '',
    senderId: lead.id || 'agent_gemini_neon',
    senderName: lead.name || '총괄 팀장',
    senderRole: lead.roleTitle || '총괄 팀장',
    senderShortCode: lead.shortCode || '팀장',
    senderAccent: lead.accent || '#0E6245',
    targetAgentId: 'ceo',
    statusText,
    type,
    text
  });
}

/** Team-lead report to Telegram. 보고 켜기/끄기·방해금지 시간은 telegram.js의 알림 권한(gate)에서 처리 */
export function leadTelegram(db, title, body, key = '', opts = {}) {
  const cfg = getLeadSettings(db.settings);
  if (!cfg.enabled) return;
  sendTelegramReport(db.settings, title, body, key, opts).catch(() => {});
}

// 현 단계가 끝나면(작업 완료·배포 완료 후) 팀장이 스스로 다음 단계 제안서를 결재에 올리도록 점검 예약
export const leadAdvanceTimers = new Map();

export function scheduleLeadAdvanceCheck(missionId, delayMs = 30 * 1000) {
  if (!missionId || process.env.CI) return;
  clearTimeout(leadAdvanceTimers.get(missionId));
  leadAdvanceTimers.set(
    missionId,
    setTimeout(async () => {
      leadAdvanceTimers.delete(missionId);
      try {
        const db = loadDb();
        if (!getLeadSettings(db.settings).enabled) return;
        const f = collectFollowUps(db).find((x) => x.missionId === missionId);
        if (f?.autoPlan) await leadAutoAdvance(missionId);
      } catch (err) {
        console.warn('lead advance check failed:', err.message);
      }
    }, delayMs)
  );
}

// 관문 결재 메모 해석: 뒤에 부정어가 붙은 "완료/제외"는 무시
const GATE_NEG_AFTER_RE = /^\s*(?:처리\s*)?(?:로\s*)?(?:하지\s*(?:말|마|않)|안\s*(?:해|함|하)|말고|금지|불가|아니|ㄴㄴ|X\b)/;
export function parseGateMemo(memo = '') {
  const m = String(memo || '');
  const hit = (re) => {
    for (const x of m.matchAll(re)) {
      const after = m.slice(x.index + x[0].length, x.index + x[0].length + 16);
      const before = m.slice(Math.max(0, x.index - 3), x.index);
      if (GATE_NEG_AFTER_RE.test(after) || /(안|못)\s*$/.test(before)) continue;
      return true;
    }
    return false;
  };
  const wantsDrop = hit(/범위\s*제외|제외(?=해|하고|시켜|로|\s*처리)|빼(?=줘|고|자|라|\s*줘)/g);
  const wantsDone = !wantsDrop && hit(/완료|종료|끝내/g);
  return { wantsDone, wantsDrop };
}

function attachReviewDeliverablesToApproval(db, mission, reviewTasks = [], checklistItems = [], reportKey = '') {
  if (!reviewTasks.length) return { approval: null, created: false };
  // v3: 성과품 확인 결재 카드는 기본으로 만들지 않음 (결재는 4종만, 성과품은 정기 보고로)
  if (!getLeadSettings(db.settings).deliverableReviewCards) return { approval: null, created: false };
  const reviewIds = reviewTasks.map((t) => t.id);

  // 1) 이미 이 업무에 대기 중인 결재가 있으면 그 결재에 성과품·시안·체크리스트를 바로 첨부
  const existingPending = (db.approvals || []).find((a) => a.missionId === mission.id && a.status === 'pending');
  if (existingPending) {
    const mergedIds = [...new Set([...(existingPending.taskId ? [existingPending.taskId] : []), ...(Array.isArray(existingPending.taskIds) ? existingPending.taskIds : []), ...reviewIds])];
    existingPending.taskIds = mergedIds;
    const mergedCk = [...new Set([...(Array.isArray(existingPending.checklist) ? existingPending.checklist : []), ...checklistItems])].slice(0, 12);
    if (mergedCk.length) existingPending.checklist = mergedCk;
    return { approval: existingPending, created: false };
  }

  // 운영 사이클 프로젝트의 비관문(gate=false) 중간 단계라도 대표님 직접 실행·외부 권한·체크리스트(EXTERNAL_ACTION_RE)가 있으면 결재를 유지하고,
  // 순수 중간 산출물(모든 reviewTasks의 소속 마일스톤이 gate=false + 직접 실행/체크리스트 없음)일 때만 자동 결재 생성을 억제
  if (isOpsMission(mission)) {
    const milestones = Array.isArray(mission.plan?.milestones) ? mission.plan.milestones : [];
    const fallbackMs = currentMilestone(mission.plan);
    const anyGateTask = reviewTasks.some((t) => {
      const ms = (t.milestoneId && milestones.find((x) => x.id === t.milestoneId)) || fallbackMs;
      return Boolean(ms?.gate);
    });
    const anyDirectAction = checklistItems.length > 0 || reviewTasks.some((t) => EXTERNAL_ACTION_RE.test(String(t.output || '')));
    if (!anyGateTask && !anyDirectAction) {
      return { approval: null, created: false };
    }
  }

  // 2) 대기 결재가 없으면 별도 확인이 필요한 성과품·시안·체크리스트 확인 결재를 자동 생성
  const alreadyMade = (db.approvals || []).some((a) => a.kind === 'deliverable_review' && a.reportKey === reportKey);
  if (alreadyMade) return { approval: null, created: false };

  // 결재 본문 = 팀장이 정제한 보고(실무 원문은 첨부에서 필요할 때만 펼침). 체크리스트는 별도 칸에 한 번만 표시되므로 본문에 다시 넣지 않음
  const plain = (s, n) => String(s || '').replace(/^\s*>\s*(?:외주|협업)\s*결과[^\n]*\n+/, '').replace(/\s+/g, ' ').trim().slice(0, n);
  const summaryLines = [`확인할 성과품 ${reviewTasks.length}건`];
  for (const t of reviewTasks.slice(0, 4)) {
    const brief = plain(t.review?.executiveSummary || t.leadBrief, 260) || plain(t.output, 200);
    summaryLines.push(`• ${t.title}${brief ? ` — ${brief}` : ''}`);
  }
  if (reviewTasks.length > 4) summaryLines.push(`• 외 ${reviewTasks.length - 4}건`);
  if (checklistItems.length) summaryLines.push(`\n대표님 확인·실행 항목 ${checklistItems.length}개는 아래 체크리스트에 정리했습니다.`);
  const leadBriefParts = reviewTasks
    .map((t) => {
      const rep = String(t.review?.refinedReport || '').trim();
      return rep ? (reviewTasks.length > 1 ? `## ${t.title}\n\n${rep}` : rep) : '';
    })
    .filter(Boolean);
  const leadBrief = leadBriefParts.join('\n\n').slice(0, 8000);

  const apr = {
    id: uid('apr'),
    missionId: mission.id,
    taskId: reviewIds[0] || '',
    taskIds: reviewIds,
    kind: 'deliverable_review',
    reportKey,
    agentId: mission.leadAgentId || 'agent_gemini_neon',
    title: `[성과품·체크리스트 확인] ${mission.title}`,
    category: '성과품 · 시안 · 체크리스트 확인',
    riskLevel: 'low',
    estimatedCostKRW: 0,
    depositKRW: 0,
    checklist: checklistItems.slice(0, 12),
    summary: summaryLines.join('\n'),
    ...(leadBrief ? { leadBrief } : {}),
    proposedAction: '승인(확인 완료)하시면 해당 시안·기획안과 체크리스트를 확정으로 기록하고 다음 단계를 진행합니다. 수정이 필요하면 메모를 남겨 주세요.',
    status: 'pending',
    ceoNote: '',
    createdAt: new Date().toISOString(),
    decidedAt: null
  };
  db.approvals.unshift(apr);
  return { approval: apr, created: true };
}

export async function leadReportAfterRun(missionId, taskIds = [], { codeResult = null } = {}) {
  const db = loadDb();
  const cfg = getLeadSettings(db.settings);
  const mission = db.missions.find((m) => m.id === missionId);
  if (!cfg.enabled || !mission || mission.isRoutineHub || !taskIds.length) return null;
  const probe = buildCompletionReport(db, missionId, taskIds, { codeResult });
  if (!probe) return null;
  const st = missionLeadState(db, missionId);
  if (st.lastReportKey === probe.reportKey) return null;
  st.lastReportKey = probe.reportKey;
  st.lastReportAt = new Date().toISOString();

  // 성과품·시안·체크리스트가 있으면 결재 안건에 첨부(없으면 확인 결재 생성) + 텔레그램 문서(.md) 준비
  const attached = attachReviewDeliverablesToApproval(db, mission, probe.reviewTasks || [], probe.checklistItems || [], probe.reportKey);
  const reportBundle =
    (probe.reviewTasks || []).length || (probe.checklistItems || []).length
      ? buildReportDeliverableBundle(db, mission, probe.reviewTasks || [], probe.checklistItems || [])
      : null;
  const hasTelegram = Boolean(db.settings?.telegram?.botToken && db.settings?.telegram?.chatId);

  const report = buildCompletionReport(db, missionId, taskIds, {
    codeResult,
    attachedApprovalTitle: attached.approval?.title || '',
    telegramDocIncluded: Boolean(reportBundle && hasTelegram)
  });

  const lead = leadAgentFor(db, mission);
  // v3: 서식 완료 보고는 기본으로 보내지 않음 — 설정 시각의 프로젝트 정기 보고(project-report.js)가 대신함. 기억 기록은 유지
  const sendTemplate = cfg.templateCompletionReport === true;
  if (sendTemplate) leadMessage(db, missionId, report.needsCeo.length ? '완료 보고 · 확인 요청' : '완료 보고', report.text, report.needsCeo.length ? 'approval' : 'plan');
  const titles = db.tasks
    .filter((t) => taskIds.includes(t.id))
    .map((t) => `${t.title}(${t.status})`)
    .slice(0, 4)
    .join(', ');
  rememberFact(db, {
    kind: 'result',
    missionId,
    text: `작업 결과: ${titles}${report.needsCeo.length ? ` — 대표님 확인 필요: ${report.needsCeo[0]}` : ''}`,
    source: 'lead_report'
  });
  if (sendTemplate) {
    appendLog(db, `${lead?.name || '총괄 팀장'} (총괄 팀장)`, `"${mission.title}" 완료 보고를 올렸습니다.${attached.approval ? ` (성과품 결재 첨부: ${attached.approval.title})` : ''}`, 'success');
    const osCfgR = getOutsourcingSettings(db.settings);
    if (osCfgR.enabled && osCfgR.consultMode === 'proposals_and_reports') requestConsultForReport(db, mission, report.text);
  }
  saveDb(db);
  await flushCloudBackup(db);

  // 새로 생성된 성과품 확인 결재가 있으면 결재 알림(웹 푸시·텔레그램 결재 카드) 전송
  if (attached.created && attached.approval) {
    notifyAllApprovalChannels(db.settings, attached.approval, `${lead?.name || '총괄 팀장'} (총괄 팀장)`);
  }

  // 텔레그램 팀장 보고 + 성과품·체크리스트 .md 파일 자동 첨부 전송 (서식 보고를 켠 경우만)
  if (sendTemplate) leadTelegram(db, report.title, report.telegram, report.reportKey, {
    htmlBody: report.telegramHtml,
    document: reportBundle
      ? {
          title: reportBundle.title,
          filename: reportBundle.filename,
          markdown: reportBundle.markdown,
          caption: `📎 <b>성과품 · 체크리스트</b> · ${mission.title} (산출물 ${reportBundle.taskCount}건 · 체크리스트 ${reportBundle.checklistCount}개)`
        }
      : null
  });
  return report;
}

// v3 2단계: 같은 일 중복 배정 차단 — 제목 일치가 아니라 '마일스톤 + 목적' 키로 비교
// (날짜·차수·N건 같은 표기와 [팀장 취합] 같은 머리표, 문장부호를 지우고 비교. '글 1' / '글 2' 같은 번호는 남겨 서로 다른 일로 봄)
// keepDates=true: 날짜는 남김 (매일 하는 일은 날짜가 다르면 다른 일 — 끝난 업무와 비교할 때 사용)
export function taskIntentKey(milestoneId, title, { keepDates = false } = {}) {
  let s = String(title || '')
    .toLowerCase()
    .replace(/\[[^\]]{0,20}\]/g, ' ')
    .replace(/\(\s*\d+\s*차\s*\)|\d+\s*차(?=\s|$|\))/g, ' ');
  if (!keepDates) {
    s = s
      .replace(/20\d{2}\s*[.\/-]\s*\d{1,2}\s*[.\/-]\s*\d{1,2}/g, ' ')
      .replace(/\d{1,2}\s*\/\s*\d{1,2}/g, ' ')
      .replace(/\d+\s*(월|일|년|시|분)(?![가-힣])/g, ' ')
      .replace(/\d+\s*(월|일)\s*/g, ' ');
  }
  const norm = s
    .replace(/\d+\s*(건|개|회|차례)/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `${milestoneId || '-'}|${norm}`;
}
const INTENT_OPEN = new Set(['queued', 'running', 'awaiting_bridge', 'review_pending', 'outsourced', 'awaiting_approval']);
/** 이미 열려 있거나 24시간 안에 끝난 같은 목적의 업무가 있는지 */
export function findDuplicateIntent(tasks = [], missionId, milestoneId, title, now = Date.now()) {
  const key = taskIntentKey(milestoneId, title);
  return (
    tasks.find((t) => {
      if (t.missionId !== missionId || t.category === 'opinion' || t.source === 'lead_synthesis') return false;
      if (taskIntentKey(t.milestoneId, t.title) !== key) return false;
      if (INTENT_OPEN.has(t.status)) return true;
      // 끝난 업무는 날짜까지 같을 때만 (12/2 글 발행이 끝났다고 12/3 글 발행을 막지 않음)
      if (taskIntentKey(t.milestoneId, t.title, { keepDates: true }) !== taskIntentKey(milestoneId, title, { keepDates: true })) return false;
      return t.status === 'completed' && now - Date.parse(t.updatedAt || t.createdAt || 0) < 24 * 3600 * 1000;
    }) || null
  );
}

export function createLeadTasks(db, mission, specs = [], source = 'lead_followup') {
  const agentMap = Object.fromEntries(db.agents.map((a) => [a.id, a]));
  {
    const rb = rebalanceAssignments(db, specs);
    specs = rb.tasks;
    if (rb.changes.length) appendLog(db, '총괄 팀장', `"${mission.title}" 후속 배정 보정: ${rb.changes.join(' / ')}`.slice(0, 600), 'info');
  }
  const repoLinked = Boolean(getMissionRepoCfg(db.settings, mission));
  const now = new Date().toISOString();
  const phase = Number(mission.phase) || 1;
  const existing = new Set(db.tasks.filter((t) => t.missionId === mission.id).map((t) => t.title));
  const created = [];
  let panelAsked = false;
  for (const spec of specs) {
    if (!spec?.title || existing.has(spec.title)) continue;
    // 의견 패널: 여러 봇에 같은 질문을 동시에 (마일스톤 라운드당 1개)
    if (spec.category === 'opinion') {
      if (!panelAsked && !hasOpenPanel(db, mission.id, spec.milestoneId || '')) {
        const panel = askOpinionPanel(db, mission, `${spec.title}\n${spec.description || ''}`.trim(), { milestoneId: spec.milestoneId || '', source });
        if (panel) panelAsked = true;
      }
      continue;
    }
    const dup = findDuplicateIntent(db.tasks, mission.id, spec.milestoneId, spec.title);
    if (dup) {
      appendLog(db, '총괄 팀장', `"${spec.title}" 배정 생략: 같은 목적의 업무가 이미 있음 ("${dup.title}", ${dup.status})`.slice(0, 300), 'info');
      continue;
    }
    if (findScopeViolations(mission, `${spec.title} ${spec.description || ''}`).length) continue; // 업무 범위 밖
    if (isForbiddenCodeTask(mission, spec)) continue; // 코드 금지 단계
    let assigneeId = spec.assigneeId;
    if (spec.isCodeChange && repoLinked && agentMap.agent_it_dev?.active) assigneeId = 'agent_it_dev';
    // 외부 공개 게시는 게시 담당 Meta Muse에게 바로 (협업 큐·다른 봇 경유 안 함)
    if (!spec.isCodeChange && agentMap.agent_muse?.active && isPublishTask({ title: spec.title, category: spec.category, publish: spec.publish })) assigneeId = 'agent_muse';
    const ag = agentMap[assigneeId] || agentMap[mission.leadAgentId] || db.agents[0];
    const task = {
      id: uid('tsk'),
      missionId: mission.id,
      phase,
      title: String(spec.title).slice(0, 120),
      description: `${spec.description || spec.title}\n[총괄 팀장 후속 배정]`,
      assigneeId: ag.id,
      domain: spec.isCodeChange ? 'it_ops' : mission.domain,
      status: ag.connectionMode === 'bridge' ? 'awaiting_bridge' : 'queued',
      // 팀장이 정한 결재 필드(needsCeo)가 있으면 그대로, 없을 때만 키워드로 추정
      requiresApproval: spec.needsCeo ? spec.needsCeo !== 'none' : MAJOR_DECISION_RE.test(`${spec.title} ${spec.description}`),
      ...(spec.category ? { category: spec.category } : {}),
      ...(spec.needsCeo ? { needsCeo: spec.needsCeo } : {}),
      ...(typeof spec.publish === 'boolean' ? { publish: spec.publish } : {}),
      estimatedCostKRW: 0,
      dispatchPrompt: '',
      output: '',
      executionModeUsed: '',
      source,
      ...(spec.milestoneId ? { milestoneId: spec.milestoneId } : {}),
      ...(Array.isArray(spec.acceptance) && spec.acceptance.length ? { acceptance: spec.acceptance } : {}),
      createdAt: now,
      updatedAt: now
    };
    task.dispatchPrompt = withShortsCandidates(db, task, buildDispatchPrompt(ag, task, mission, db));
    db.tasks.unshift(task);
    existing.add(task.title);
    // 코드 수정은 개발 지침대로 개발팀(Aside·AGY)에게, 개발팀에 직접 배정한 일반 작업은 작업 큐로 바로
    if (spec.isCodeChange && repoLinked && !agentMap.agent_it_dev?.active) routeCodeTask(db, task, spec);
    else if (DEV_TEAM[task.assigneeId]) dispatchDevTeamTask(db, task);
    created.push({ task, agent: ag });
    // 트윈(중복 교차) 배정은 설정(enableTwinTasks, 기본 OFF)으로만. v3: 업무별 allowTwin 우회는 없앰 (같은 일 중복 방지)
    const twinEnabled = Boolean(getLeadSettings(db.settings).enableTwinTasks);
    const twin = twinEnabled && !spec.isCodeChange && !spec.noTwin ? pickTwinBot(db, task) : null;
    if (twin) {
      const twinTitle = `${task.title} · ${twin.mode} (${twin.agent.name})`.slice(0, 140);
      if (!existing.has(twinTitle)) {
        const copy = {
          ...task,
          id: uid('tsk'),
          title: twinTitle,
          description: `${spec.description || spec.title}\n[${twin.mode}] 같은 주제를 ${ag.name}도 동시에 진행 중입니다. 서로 보지 말고 독립적으로, 근거·출처를 분명히 적어 주세요. 팀장이 두 결과를 비교해 취합합니다.\n[총괄 팀장 후속 배정]`,
          assigneeId: twin.agent.id,
          status: twin.agent.connectionMode === 'bridge' ? 'awaiting_bridge' : 'queued',
          twinOf: task.id
        };
        delete copy.outsourceId;
        delete copy.agyRequestId;
        copy.dispatchPrompt = withShortsCandidates(db, copy, buildDispatchPrompt(twin.agent, copy, mission, db));
        db.tasks.unshift(copy);
        existing.add(twinTitle);
        created.push({ task: copy, agent: twin.agent });
      }
    }
  }
  if (created.length) mission.status = 'in_progress';
  return created;
}

// ======================================================================
// 운영 사이클 v3 (작전 계획 → 마일스톤 → 작업 → 검수 → 마일스톤 판정 → 다음)
//   · 단계마다 제안서 결재를 받지 않음. 팀장이 마일스톤을 스스로 굴리고
//   · 대표님 결정이 꼭 필요한 마일스톤(gate)에서만 "관문 결재"를 올림
// ======================================================================
export const MAX_MILESTONE_ROUNDS = 2;

/** 팀장이 스스로 정한 대기(waitUntilIso)를 같은 마일스톤에서 연속으로 쓸 수 있는 최대 횟수 (무한 미루기 방지 → 넘으면 평소대로 진행·결재) */
export const MAX_LEAD_WAITS = 2;

/**
 * 팀장이 준 다음 판정 시각(waitUntilIso)을 Date로 변환.
 * 날짜만 있으면 그날 10:00 KST, 시간대 없는 시각(예: 2026-12-03T07:15:00)은 서버(UTC) 기준으로 읽히면 9시간 밀리므로 KST로 간주.
 * 지금부터 1분 뒤 ~ 14일 이내 미래가 아니면 null.
 */
export function parseLeadWaitUntil(iso, nowMs = Date.now()) {
  const s = String(iso || '').trim();
  if (!s) return null;
  let raw = s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) raw = `${s}T10:00:00+09:00`;
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) raw = `${s.replace(' ', 'T')}+09:00`;
  const t = Date.parse(raw);
  if (!Number.isFinite(t) || t <= nowMs + 60 * 1000 || t > nowMs + 14 * 86400000) return null;
  return new Date(t);
}

export const opsCycleRunning = new Set();

/** 프로젝트는 모두 운영 사이클(작전 계획 + 관문 결재)로 진행 */
export function isOpsMission(mission) {
  return Boolean(mission) && mission.mode === 'project' && !mission.isRoutineHub;
}

// 끝난 마일스톤: 완료 또는 범위 제외(다른 프로젝트로 이관·대표님이 뺀 일. '완료'로 기록하지 않음)
export const MS_FINISHED = new Set(['done', 'cancelled']);

export function currentMilestone(plan) {
  return (plan?.milestones || []).find((m) => !MS_FINISHED.has(m.status)) || null;
}

/**
 * 완료 기준에 날짜가 있으면(예: "12/14까지", "12월 14일", "2026-12-14") 그 날짜가 끝나야 완료로 볼 수 있음.
 * 반환: 판정 가능해지는 시각(그 날짜 다음 날 10:00 KST, 콘솔 데이터가 하루 늦게 반영되는 것 감안) 또는 null.
 * "2/2건" 같은 분수는 날짜로 보지 않음 (뒤에 까지·이후·부터·일 등이 붙은 경우만).
 */
export function milestoneDueAt(ms, now = new Date()) {
  // 괄호 속 제안·예시 날짜(예: "(제안: 구독자 14명→12/15까지 40명)")는 이 마일스톤의 완료 기준 날짜가 아님.
  // 12/2 사고: 목표 확정·주제 선택 관문이 제안 목표의 기한(12/15)을 완료 기준으로 읽어 12/16까지 기한 대기로 멈춤.
  const text = `${ms?.doneWhen || ''} ${ms?.title || ''}`.replace(/\([^()]*\)/g, (s) => (/제안|예시|예:|참고|목표안/.test(s) ? ' ' : s));
  const kst = new Date(now.getTime() + 9 * 3600e3);
  const curY = kst.getUTCFullYear();
  const curM = kst.getUTCMonth() + 1;
  let best = null;
  const push = (y, mo, d, hr = null, min = 0) => {
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return;
    let yy = y || curY;
    if (!y && mo < curM - 6) yy += 1; // 12월에 "1/5까지" → 내년
    // 구체 시각("12/03 07시", "2026-12-03 07:00")은 해당 KST 시각 + 15분 버퍼, 날짜만 있으면 다음 날 10:00 KST
    const t =
      hr !== null && hr >= 0 && hr <= 23
        ? Date.UTC(yy, mo - 1, d, hr - 9, min + 15, 0)
        : Date.UTC(yy, mo - 1, d + 1, 1, 0, 0);
    if (best === null || t > best) best = t;
  };
  for (const m of text.matchAll(/(20\d{2})[-.\/]\s*(\d{1,2})[-.\/]\s*(\d{1,2})(?:\s+(\d{1,2})(?::(\d{2})|\s*시))?/g)) {
    push(+m[1], +m[2], +m[3], m[4] !== undefined ? +m[4] : null, m[5] !== undefined ? +m[5] : 0);
  }
  for (const m of text.matchAll(/(?<![\d.\/-])(\d{1,2})\s*\/\s*(\d{1,2})\s+(\d{1,2})(?::(\d{2})|\s*시)/g)) {
    push(0, +m[1], +m[2], +m[3], m[4] !== undefined ? +m[4] : 0);
  }
  for (const m of text.matchAll(/(?<![\d.\/-])(\d{1,2})\s*\/\s*(\d{1,2})\s*(?=까지|이후|부터|일|\(|에\s|~)/g)) push(0, +m[1], +m[2]);
  for (const m of text.matchAll(/(\d{1,2})\s*월\s*(\d{1,2})\s*일(?:\s+(\d{1,2})(?::(\d{2})|\s*시))?/g)) {
    push(0, +m[1], +m[2], m[3] !== undefined ? +m[3] : null, m[4] !== undefined ? +m[4] : 0);
  }
  return best === null ? null : new Date(best);
}

/** 완료 기준 날짜가 아직이면 그 시각, 아니면 null */
export function milestoneNotDueYet(ms, now = new Date()) {
  const due = milestoneDueAt(ms, now);
  return due && due.getTime() > now.getTime() ? due : null;
}

function kstLabel(d) {
  const k = new Date(d.getTime() + 9 * 3600e3);
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()} ${String(k.getUTCHours()).padStart(2, '0')}:${String(k.getUTCMinutes()).padStart(2, '0')}`;
}

// 팀장 보고가 "다른 프로젝트로 옮김/범위에서 뺌"이면 완료가 아니라 범위 제외

export function deliverablesTextFor(mission, limit = 10) {
  const cancelledIds = new Set((mission?.plan?.milestones || []).filter((x) => x.status === 'cancelled').map((x) => x.id));
  const seen = new Set();
  const out = [];
  for (const d of mission?.deliverables || []) {
    const title = String(d?.title || '').trim();
    if (!title || /^\s*\[팀장 취합\]/.test(title)) continue;
    if (d.milestoneId && cancelledIds.has(d.milestoneId)) continue;
    if (findScopeViolations(mission, `${title} ${d.summary || ''}`).length > 0) continue;
    const key = title.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`- ${title} (${d.agentName || '팀원'}): ${d.summary || ''}${d.gaps?.length ? ` [부족: ${d.gaps.join(', ')}]` : ''}`);
    if (out.length >= limit) break;
  }
  return out.join('\n');
}

export function createStageGate(db, mission, ms, { reason = '', report = '', outcome = 'pass', gateBrief = null, updatedDoneWhen = '' } = {}) {
  const pending = db.approvals.find((a) => a.missionId === mission.id && a.kind === 'stage_gate' && a.status === 'pending');
  if (pending) return pending;
  // 대표님 최신 결정으로 완료 기준이 갱신됐다면 결재 상신 전에 먼저 정합화
  if (updatedDoneWhen && String(updatedDoneWhen).trim()) {
    ms.doneWhen = String(updatedDoneWhen).trim().slice(0, 300);
  }
  const gb = gateBrief && typeof gateBrief === 'object' ? gateBrief : null;
  const freshDecisions = Array.isArray(gb?.newDecisionsOnly) ? gb.newDecisionsOnly.filter(Boolean) : [];
  const alreadyDecided = Array.isArray(gb?.alreadyDecided) ? gb.alreadyDecided.filter(Boolean) : [];
  const unverified = Array.isArray(gb?.unverifiedClaims) ? gb.unverifiedClaims.filter(Boolean) : [];
  const keyRisks = Array.isArray(gb?.keyRisks) ? gb.keyRisks.filter(Boolean) : [];
  const leadRec = String(gb?.recommendation || '').trim();
  const decisionLine = freshDecisions.length ? freshDecisions.join(' / ') : ms.decision || '';
  if (freshDecisions.length) ms.decision = decisionLine.slice(0, 240);

  // 승인했을 때 실제로 일어날 일을 결재 제목·권고에 그대로 적음 (12/1: '범위 제외'·'기준 미달'을 '통과'로 승인해 완료로 기록된 사고 대응)
  const gateOutcome = outcome === 'cancel' ? 'cancel' : outcome === 'stuck' ? 'stuck' : 'pass';
  const titlePrefix = gateOutcome === 'cancel' ? '[범위 제외 확인]' : gateOutcome === 'stuck' ? '[진행 방향 결정]' : '[관문 결재]';
  const baseActionText =
    gateOutcome === 'cancel'
      ? "승인하면 이 마일스톤을 '범위 제외'(완료 아님)로 닫고 다음 단계로 넘어갑니다. 계속해야 할 일이면 반려하거나 메모로 알려 주세요."
      : gateOutcome === 'stuck'
        ? "승인하면 같은 마일스톤을 처음부터 다시 진행합니다(완료 처리 아님). 기준 미달인 채로 끝내려면 메모에 '완료'라고, 이 일을 빼려면 '범위 제외'라고 적어 주세요."
        : '승인하면 이 관문을 통과한 것으로 보고 팀장이 다음 마일스톤을 바로 진행합니다. 수정 지시를 주시면 메모대로 계획을 고쳐 다시 진행합니다.';
  const actionText = leadRec ? `팀장 권고: ${leadRec}\n\n${baseActionText}` : baseActionText;
  const apr = {
    id: uid('apr'),
    missionId: mission.id,
    taskId: '',
    kind: 'stage_gate',
    milestoneId: ms.id,
    agentId: mission.leadAgentId || 'agent_gemini_neon',
    gateOutcome,
    title: `${titlePrefix} ${ms.title}`,
    category: '관문 결재',
    riskLevel: keyRisks.length ? 'medium' : 'low',
    estimatedCostKRW: 0,
    depositKRW: 0,
    summary: [
      reason ? `왜 결재가 필요한가: ${reason}` : '',
      decisionLine ? `결정할 것: ${decisionLine}` : '',
      alreadyDecided.length ? `이미 확정된 기준 (재질문 제외):\n${alreadyDecided.map((x) => `- ${x}`).join('\n')}` : '',
      `완료 기준: ${ms.doneWhen}`,
      report ? `지금까지: ${report}` : '',
      unverified.length ? `미확인 · 근거 확인 필요:\n${unverified.map((x) => `- ${x}`).join('\n')}` : '',
      keyRisks.length ? `핵심 리스크 (팀장 사전 점검):\n${keyRisks.map((x) => `- ${x}`).join('\n')}` : '',
      deliverablesTextFor(mission, 6) ? `관련 결과물:\n${deliverablesTextFor(mission, 6)}` : ''
    ]
      .filter(Boolean)
      .join('\n\n'),
    proposedAction: actionText,
    status: 'pending',
    ceoNote: '',
    createdAt: new Date().toISOString(),
    decidedAt: null
  };
  db.approvals.unshift(apr);
  enrichApprovalDeliverables(db, apr);
  ms.status = 'gate';
  notifyAllApprovalChannels(db.settings, apr, '총괄 팀장');
  // 관문 결재에는 상위 AI 자문을 붙여 대표님 판단을 도움 (설정에서 끌 수 있음)
  const osCfgGate = getOutsourcingSettings(db.settings);
  if (osCfgGate.enabled && osCfgGate.consultMode !== 'off') requestConsultForApproval(db, apr);
  leadSay(db, mission, '관문 결재 상신', `"${ms.title}"은 대표님 결정이 필요한 관문이라 결재함에 올렸습니다.${decisionLine ? ` 결정할 것: ${decisionLine}` : ''}`);
  return apr;
}

/** 대표님 정정: 마일스톤 상태를 직접 바로잡음 (잘못 통과된 관문 되돌리기 등). status: todo | doing | waiting | cancelled | done */
export function correctMilestone(db, missionId, milestoneId, { status, note = '', waitUntil = '', stage = '' } = {}) {
  const m = db.missions.find((x) => x.id === missionId);
  const ms = m?.plan?.milestones?.find((x) => x.id === milestoneId);
  if (!m || !ms) return { error: '마일스톤을 찾을 수 없습니다.' };
  if (!['todo', 'doing', 'waiting', 'cancelled', 'done'].includes(status)) return { error: '상태 값이 올바르지 않습니다.' };
  const prev = ms.status;
  ms.status = status;
  if (status === 'waiting') {
    const due = waitUntil ? new Date(waitUntil) : milestoneDueAt(ms);
    if (!due || Number.isNaN(due.getTime())) return { error: '대기 상태에는 기한(waitUntil)이 필요합니다.' };
    ms.waitUntil = due.toISOString();
    if (waitUntil) ms.manualWaitUntil = true;
    else delete ms.manualWaitUntil;
  } else {
    delete ms.waitUntil;
    delete ms.manualWaitUntil;
  }
  if (status === 'done' || status === 'cancelled') ms.doneAt = new Date().toISOString();
  else delete ms.doneAt;
  if (status === 'todo' || status === 'waiting') {
    ms.rounds = 0;
    delete ms.leadWaits;
  }
  if (note) ms.decisionNote = String(note).slice(0, 400);
  if (stage && m.plan) m.plan.stage = String(stage).slice(0, 120);
  appendLog(db, 'CEO', `[${m.title}] 마일스톤 정정: "${ms.title}" ${prev} → ${status}${note ? ` (${String(note).slice(0, 120)})` : ''}`, 'info');
  rememberFact(db, { kind: 'decision', missionId: m.id, pinned: true, text: `[마일스톤 정정] ${ms.title}: ${prev} → ${status}${note ? ` — ${String(note).slice(0, 200)}` : ''}`, source: 'milestone_correct' });
  return { ok: true, mission: m, milestone: ms };
}

/**
 * 과거 기한 파서 오판(예: 괄호 속 제안 날짜)으로 waiting에 잘못 갇힌 마일스톤을 자동 해제합니다.
 * 대표님이 직접 기한을 지정한 경우(manualWaitUntil)나 실제 유효 기한이 있는 마일스톤은 유지합니다.
 */
export function unstickStaleWaitingMilestone(db, mission, now = Date.now()) {
  const ms = currentMilestone(mission?.plan);
  if (!ms || ms.status !== 'waiting' || !ms.waitUntil) return null;
  if (Date.parse(ms.waitUntil) <= now) return null;
  if (ms.manualWaitUntil) return null;
  // 아직 오지 않은 완료 기준 날짜가 있을 때만 대기 유지 (이미 지난 날짜(예: "2026-12-01 10:21 수집 뉴스")는 대기 근거가 아님)
  if (milestoneNotDueYet(ms, new Date(now))) return null;
  const oldWait = ms.waitUntil;
  delete ms.waitUntil;
  ms.status = 'todo';
  ms.rounds = 0;
  appendLog(db, '자동 복구', `[${mission.title}] 유효 기한 없는 대기 마일스톤 자동 해제: "${ms.title}" (기존 대기 ${oldWait.slice(0, 10)})`, 'info');
  return ms;
}

/**
 * 대기 기한(waitUntil)이 이미 지난 waiting 마일스톤인지 판단합니다.
 * 팀장·대표님이 정한 대기 시각이 지나면 감시기가 운영 사이클을 다시 돌려 판정해야 합니다(그대로 두면 프로젝트가 멈춤).
 */
export function isWaitingMilestoneExpired(mission, now = Date.now()) {
  const ms = currentMilestone(mission?.plan);
  if (!ms || ms.status !== 'waiting' || !ms.waitUntil) return false;
  const due = Date.parse(ms.waitUntil);
  return Number.isFinite(due) && due <= now;
}

/** 관문 결재 처리: 승인=마일스톤 통과 후 다음 진행 / 수정=메모 반영해 계획 수정 / 반려=마일스톤 보류 후 재계획 */
export async function handleStageGateDecision(apr, decision, note = '') {
  if (!apr || apr.kind !== 'stage_gate') return null;
  const db = loadDb();
  const m = db.missions.find((x) => x.id === apr.missionId);
  const ms = m?.plan?.milestones?.find((x) => x.id === apr.milestoneId);
  if (!m || !ms) return null;
  const memo = String(note || '').trim();
  if (decision === 'approved') {
    const outcome = apr.gateOutcome || (/못 미쳤습니다/.test(String(apr.summary || '')) ? 'stuck' : 'pass');
    // v3: 부정어("완료하지 말고", "제외하지 말고")를 완료·제외로 읽지 않음
    const { wantsDone, wantsDrop } = parseGateMemo(memo);
    const notDue = milestoneNotDueYet(ms);
    if ((outcome === 'cancel' && !wantsDone) || (outcome === 'stuck' && wantsDrop)) {
      ms.status = 'cancelled';
      ms.doneAt = new Date().toISOString();
      ms.decisionNote = memo || '대표님 승인 · 범위 제외 (완료 아님)';
      rememberFact(db, { kind: 'decision', missionId: m.id, pinned: true, text: `[범위 제외] ${ms.title} — 완료가 아니라 이 프로젝트에서 뺌${memo ? ` (대표님: ${memo})` : ''}`, source: 'stage_gate' });
    } else if (notDue && !wantsDone) {
      // 완료 기준 날짜 전: 승인해도 완료로 기록하지 않고 그 날짜 뒤에 팀장이 다시 판정
      ms.status = 'waiting';
      ms.waitUntil = notDue.toISOString();
      ms.rounds = 0;
      ms.decisionNote = `${memo ? `${memo} · ` : ''}대표님 승인 · 완료 기준 날짜 전이라 ${kstLabel(notDue)} 이후 확정`;
      rememberFact(db, { kind: 'decision', missionId: m.id, pinned: true, text: `[관문 승인·기한 대기] ${ms.title} — ${kstLabel(notDue)} 이후 데이터로 완료 판정`, source: 'stage_gate' });
    } else if (outcome === 'stuck' && !wantsDone) {
      ms.status = 'todo';
      ms.rounds = 0;
      delete ms.leadWaits;
      ms.decisionNote = memo || '대표님 승인 · 같은 마일스톤 다시 진행';
    } else {
      ms.status = 'done';
      ms.doneAt = new Date().toISOString();
      if (memo) ms.decisionNote = memo;
      rememberFact(db, { kind: 'decision', missionId: m.id, pinned: true, text: `[관문 통과] ${ms.title}${memo ? ` — 대표님: ${memo}` : ''}`, source: 'stage_gate' });
    }
  } else if (decision === 'revision_requested') {
    ms.status = 'todo';
    ms.rounds = 0;
    ms.decisionNote = memo;
    if (memo) rememberFact(db, { kind: 'directive', missionId: m.id, pinned: true, text: `[관문 수정 지시] ${ms.title}: ${memo}`, source: 'stage_gate' });
  } else {
    ms.status = 'blocked';
    ms.decisionNote = memo;
    m.plan.needsReplan = true;
  }
  markCeoActivity(db, m.id);
  saveDb(db);
  await flushCloudBackup(db);
  requestOpsCycle(m.id, '관문 결정', { immediate: true });
  return { db };
}

/** 성과품·시안·체크리스트 확인 결재 처리 */
export async function handleDeliverableReviewDecision(apr, decision, note = '') {
  if (!apr || apr.kind !== 'deliverable_review') return null;
  const db = loadDb();
  const m = db.missions.find((x) => x.id === apr.missionId);
  if (!m) return null;
  const memo = String(note || '').trim();
  if (decision === 'approved') {
    rememberFact(db, {
      kind: 'decision',
      missionId: m.id,
      pinned: true,
      text: `[성과품·체크리스트 확인 승인] ${apr.title}${memo ? ` — 대표님: ${memo}` : ''}`,
      source: 'deliverable_review'
    });
  } else if (decision === 'revision_requested') {
    rememberFact(db, {
      kind: 'directive',
      missionId: m.id,
      pinned: true,
      text: `[성과품·시안 수정 지시] ${apr.title}${memo ? `: ${memo}` : ''}`,
      source: 'deliverable_review'
    });
  } else {
    rememberFact(db, {
      kind: 'decision',
      missionId: m.id,
      text: `[성과품·시안 반려] ${apr.title}${memo ? ` — ${memo}` : ''}`,
      source: 'deliverable_review'
    });
  }
  markCeoActivity(db, m.id);
  saveDb(db);
  await flushCloudBackup(db);
  if (decision === 'approved' && isOpsMission(m)) {
    requestOpsCycle(m.id, '성과품 결정');
  }
  return { db };
}

/** 대표님 지시로 작전 재계획: 끝난 마일스톤은 두고, 아직 시작 안 한 작업은 정리 후 다시 계획 */
export async function replanMission(missionId, note = '') {
  const db = loadDb();
  const m = db.missions.find((x) => x.id === missionId);
  if (!isOpsMission(m)) return { ok: false, error: '프로젝트 업무에서만 재계획할 수 있습니다.' };
  const memo = String(note || '').trim().slice(0, 600);
  const doneIds = new Set((m.plan?.milestones || []).filter((x) => x.status === 'done').map((x) => x.id));
  // 아직 시작 안 한 작업만 정리 (진행 중·완료 작업과 결과물은 그대로 둠)
  const before = db.tasks.length;
  db.tasks = db.tasks.filter((t) => !(t.missionId === missionId && t.milestoneId && !doneIds.has(t.milestoneId) && ['queued', 'awaiting_bridge'].includes(t.status)));
  const dropped = before - db.tasks.length;
  m.plan = { ...(m.plan || {}), needsReplan: true };
  if (memo) rememberFact(db, { kind: 'directive', missionId, pinned: true, text: `[작전 재계획 지시] ${memo}`, source: 'replan' });
  appendLog(db, 'CEO', `"${m.title}" 작전 재계획 지시${memo ? `: ${memo.slice(0, 120)}` : ''} (대기 작업 ${dropped}건 정리)`, 'info');
  saveDb(db);
  await flushCloudBackup(db);
  requestOpsCycle(missionId, '재계획', { immediate: true });
  return { ok: true, dropped, db };
}

/** 이미 연결된 도구: 팀장이 있는 기능을 또 만들지 않도록 계획 단계에 알려 줌 */
const hostOf = (u = '') => String(u).replace(/^sc-domain:/, '').replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').toLowerCase();
export function connectedToolsNote(settings, mission) {
  let g = {};
  try {
    g = describeGoogleDataStatus(settings) || {};
  } catch {
    return '';
  }
  if (!g.hasKey) return '';
  const site = hostOf(mission?.siteUrl || '');
  const scMatch = g.scEnabled && g.searchConsoleSite && site && hostOf(g.searchConsoleSite) === site;
  if (!scMatch && !(g.gaEnabled && site)) return '';
  const have = [scMatch ? `Search Console(${g.searchConsoleSite})` : '', g.gaEnabled && g.ga4PropertyId ? `GA4(속성 ${g.ga4PropertyId})` : ''].filter(Boolean).join(' · ');
  return [
    '[이미 연결된 데이터 · 새로 만들지 말 것]',
    `- CEO Office 서버가 서비스 계정 키로 ${have} 데이터를 직접 읽습니다. 최신 수치는 맨 위 [사실 시트]에 측정 시각과 함께 있습니다 (시트에 없는 숫자는 미확인).`,
    '- 그러므로 서비스 계정 키 발급, 데이터 추출 스크립트, CSV 저장, GitHub Actions 같은 수집 파이프라인 구축을 계획하지 마세요. 사이트 저장소에 키를 넣는 일도 금지입니다.',
    '- 수치 확인이 필요하면 "서버 지표로 확인" 수준의 작업으로 처리하고, 마일스톤은 검색 노출·색인·콘텐츠·전환처럼 지표를 실제로 움직이는 일에 쓰세요.'
  ].join('\n');
}
/** 연결 저장소의 실제 구조 (계획이 없는 파일·폴더를 지어내지 않게) */
async function repoStructureNote(m, settings) {
  if (!m?.githubRepo) return '';
  const snap = await missionRepoSnapshot(m, settings).catch(() => null);
  if (!snap) return '';
  const dirs = [...new Set(snap.files.map((f) => (f.includes('/') ? `${f.split('/')[0]}/` : f)))].slice(0, 40);
  const main = snap.files.filter((f) => /\.(html|js|mjs|json)$/.test(f) && !/node_modules|\.min\./.test(f)).slice(0, 50);
  return [
    `[연결 저장소 실제 구조 — ${snap.repo}@${snap.branch}, 파일 ${snap.files.length}개 · 서버가 직접 조회]`,
    `- 최상위: ${dirs.join(', ')}`,
    `- 주요 파일: ${main.join(', ')}`,
    '- 이 목록에 없는 파일·폴더를 수정 대상으로 계획하지 말고, 수정할 파일은 위 목록에서 고를 것.'
  ].join('\n');
}
/** 뉴스 후보 블록 머리말 표식 */
export const SHORTS_CANDIDATES_MARK = '[쇼츠 뉴스 후보';
// 실제로 붙은 후보 블록(줄 맨 앞의 머리말)만 인정 — 팀장 지시문이 "[쇼츠 뉴스 후보 — 마지막 수집 …] 1~10번"처럼 이름만 인용한 경우는 블록 없음으로 봄
const SHORTS_BLOCK_RE = /^\[쇼츠 뉴스 후보 — (?:자동 수집기|새 후보 0건)/m;
const SHORTS_CANDIDATE_STATUS = { new: '새 후보', picked: '선택됨', skipped: '건너뜀', superseded: '지난 후보', expired: '기한 지남' };
/** 쇼츠 프로젝트: 자동 수집된 최신 뉴스 후보(링크 포함)를 계획에 제공 — AI 기억으로 지난 뉴스를 지어내지 않게 */
export function shortsCandidatesNote(db, m) {
  const sm = findShortsMission(db);
  if (!sm || sm.id !== m?.id) return '';
  const sh = ensureShorts(db);
  const collected = sh.lastCollectedAt ? `, 마지막 수집 ${sh.lastCollectedAt.slice(0, 16).replace('T', ' ')}` : '';
  const fresh = sh.candidates.filter((c) => c.status === 'new').slice(0, 10);
  // 새 후보가 0건이어도(이미 고르거나 정리된 묶음) 최근 수집본을 상태와 함께 보여줘 봇이 빈 목록을 받지 않게 (기사 없는 유튜브 후보 dropped는 제외)
  const recent = fresh.length ? [] : sh.candidates.filter((c) => c.status !== 'dropped').slice(0, 10);
  const rules = [
    '- 뉴스 후보는 이 목록만 씁니다. 팀이 뉴스를 따로 조사하거나 AI 기억으로 뉴스를 쓰지 마세요(지난 뉴스가 섞임). 후보 선정·고르기는 대표님이 이 목록에서 합니다.',
    '- 채널: 구국열사 https://www.youtube.com/channel/UCVz53WEz_cvd5fJl3rs1Uww (@구국열사). 다른 주소를 짐작해서 쓰지 마세요.'
  ];
  if (fresh.length) {
    return [
      `${SHORTS_CANDIDATES_MARK} — 자동 수집기(매일 07시·18시)가 가져온 최신 후보${collected}]`,
      ...fresh.map((c, i) => `${i + 1}. ${c.title}${c.views ? ` (조회 ${c.views})` : ''} — ${c.url || '링크 없음'}`),
      ...rules
    ].join('\n');
  }
  if (recent.length) {
    return [
      `${SHORTS_CANDIDATES_MARK} — 새 후보 0건이라 최근 수집본 ${recent.length}건을 상태와 함께 표시${collected}]`,
      ...recent.map((c, i) => `${i + 1}. [${SHORTS_CANDIDATE_STATUS[c.status] || c.status || '상태 미상'}] ${c.title}${c.views ? ` (조회 ${c.views})` : ''} — ${c.url || '링크 없음'}`),
      '- "새 후보"가 아닌 항목은 이미 선택·정리된 기사입니다. 새 주제가 필요하면 다음 자동 수집(07시·18시)을 기다리거나 팀장에게 알리세요.',
      ...rules
    ].join('\n');
  }
  return rules.join('\n');
}
/** 쇼츠 프로젝트 업무 지시서에 뉴스 후보 블록이 없으면 덧붙여 반환 (봇 수신함·MCP 응답용이라 저장된 지시서는 바꾸지 않음) */
export function withShortsCandidates(db, task, prompt = task?.dispatchPrompt) {
  const sm = task?.missionId ? findShortsMission(db) : null;
  const text = String(prompt || '');
  if (!sm || task.missionId !== sm.id || SHORTS_BLOCK_RE.test(text)) return prompt;
  const note = shortsCandidatesNote(db, sm);
  if (!note) return prompt;
  return text ? `${text}\n\n${note}` : note;
}
/** 업무 목록에 쇼츠 프로젝트 업무가 있으면 companyContext에 함께 줄 최신 뉴스 후보 블록 (없으면 '') */
export function shortsContextForTasks(db, tasks = []) {
  const sm = findShortsMission(db);
  if (!sm || !tasks.some((t) => t?.missionId === sm.id)) return '';
  return shortsCandidatesNote(db, sm);
}
function extractMissionYouTubeIds(db, mission, limit = 6) {
  const ids = [];
  const seen = new Set();
  const add = (id) => {
    const clean = String(id || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(clean) || seen.has(clean)) return;
    seen.add(clean);
    ids.push(clean);
  };
  const scan = (txt) => {
    const re = /(?:youtube\.com\/shorts\/|youtu\.be\/|youtube\.com\/watch\?v=)([A-Za-z0-9_-]{11})/gi;
    for (const m of String(txt || '').matchAll(re)) add(m[1]);
  };
  for (const j of db?.shorts?.jobs || []) {
    if (j.missionId === mission?.id && j.video?.id) add(j.video.id);
  }
  for (const d of (mission?.deliverables || []).slice(0, 8)) scan(`${d.title || ''} ${d.summary || ''}`);
  for (const t of (db?.tasks || []).filter((x) => x.missionId === mission?.id).slice(0, 10)) scan(`${t.title || ''} ${String(t.output || '').slice(0, 1500)}`);
  return ids.slice(0, limit);
}

function extractNaverBlogId(db, mission) {
  const texts = [
    mission?.siteUrl || '',
    mission?.directive || '',
    ...(mission?.deliverables || []).slice(0, 6).map((d) => `${d.title || ''} ${d.summary || ''}`),
    ...(db?.tasks || []).filter((x) => x.missionId === mission?.id).slice(0, 6).map((t) => `${t.title || ''} ${String(t.output || '').slice(0, 800)}`)
  ];
  for (const txt of texts) {
    const m = String(txt).match(/(?:m\.)?blog\.naver\.com\/([a-z0-9_-]{3,30})/i);
    if (m && !['postview', 'postlist', 'postwrite', 'mylog'].includes(m[1].toLowerCase())) return m[1];
  }
  return '';
}

function parseNaverRssItems(xml = '', limit = 5) {
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  const decode = (s) =>
    String(s || '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
  for (const m of String(xml).matchAll(itemRe)) {
    const body = m[1];
    const title = decode((body.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]);
    const pubDate = decode((body.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1]);
    const ms = Date.parse(pubDate);
    const kstDate = Number.isFinite(ms) ? new Date(ms + 9 * 3600e3).toISOString().slice(0, 10) : '';
    if (title) items.push({ title: title.slice(0, 70), kstDate });
  }
  return { total: items.length, latest: items.slice(0, limit) };
}

function isPublicHttpUrl(u = '') {
  try {
    const p = new URL(String(u || '').trim());
    if (!['http:', 'https:'].includes(p.protocol)) return false;
    const h = p.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || /^127\.|^10\.|^192\.168\.|^0\.0\.0\.0/.test(h)) return false;
    return true;
  } catch {
    return false;
  }
}

// 실시간 팩트체크 직전 성공값 메모리 캐시 (일시적 타임아웃·429로 줄이 빠지면 stableFactsHash가 바뀌어
// 같은 마일스톤 판단이 팀장 업무함에 중복 등록되므로, 조회 실패 시 2시간 안의 직전 확인값을 재사용)
const LIVE_FACT_REUSE_MS = 2 * 3600e3;
const LIVE_FACT_MEMO_MAX = 300;
const liveFactMemo = new Map();

function rememberLiveFact(key, line) {
  liveFactMemo.delete(key);
  liveFactMemo.set(key, { line, at: Date.now() });
  while (liveFactMemo.size > LIVE_FACT_MEMO_MAX) liveFactMemo.delete(liveFactMemo.keys().next().value);
}

function recallLiveFact(key) {
  const hit = liveFactMemo.get(key);
  if (!hit || Date.now() - hit.at > LIVE_FACT_REUSE_MS) return '';
  return hit.line;
}

/** 결재·관문 판정 직전 서버 자동 1초 실측 (비로그인 공개 소스만 조회 — 과거 보고서 착시 방지) */
export async function liveFactCheckNote(db, mission, { fetchFn = fetch, timeoutMs = 2500 } = {}) {
  if (!mission || typeof fetchFn !== 'function') return '';
  const checks = [];
  const reused = [];
  const memoPrefix = `${mission?.id || ''}|`;
  // 확정 응답이면 기억해 두고, 조회 실패('')면 직전 확인값을 재사용 (재사용 표시는 해시 제외 줄로)
  const track = (key, label, promise) =>
    promise
      .catch(() => '')
      .then((line) => {
        const memoKey = memoPrefix + key;
        if (line) {
          rememberLiveFact(memoKey, line);
          return line;
        }
        const prev = recallLiveFact(memoKey);
        if (prev) reused.push(label);
        return prev;
      });
  const ytIds = extractMissionYouTubeIds(db, mission, 6);
  for (const vid of ytIds) {
    checks.push(
      track(
        `yt:${vid}`,
        `유튜브 ${vid}`,
        (async () => {
          const res = await fetchFn(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${vid}&format=json`, {
            signal: AbortSignal.timeout(timeoutMs)
          });
          if (res.status === 200) {
            const data = await res.json().catch(() => ({}));
            const title = String(data?.title || '').trim().slice(0, 60);
            return `- 유튜브 ${vid}: 공개(Public) 확인됨${title ? ` ("${title}")` : ''}`;
          }
          if (res.status === 401 || res.status === 403) return `- 유튜브 ${vid}: 비공개(Private) 상태 (공개 전)`;
          if (res.status === 404) return `- 유튜브 ${vid}: 채널에서 없음·삭제됨(404)`;
          return '';
        })()
      )
    );
  }
  const blogId = extractNaverBlogId(db, mission);
  if (blogId) {
    checks.push(
      track(
        `rss:${blogId}`,
        `네이버 블로그(${blogId})`,
        (async () => {
          const res = await fetchFn(`https://rss.blog.naver.com/${encodeURIComponent(blogId)}.xml`, {
            signal: AbortSignal.timeout(timeoutMs)
          });
          if (!res.ok) return '';
          const xml = await res.text();
          const parsed = parseNaverRssItems(xml, 5);
          const list = parsed.latest.map((x) => `${x.kstDate || '날짜미상'} "${x.title}"`).join(' / ');
          return `- 네이버 블로그(${blogId}) RSS 실측: 현재 공개 글 ${parsed.total}건${list ? ` · 최신: ${list}` : ''}`;
        })()
      )
    );
  }
  const siteUrl = String(mission?.siteUrl || '').trim();
  if (siteUrl && isPublicHttpUrl(siteUrl) && !/youtube\.com|youtu\.be|blog\.naver\.com/i.test(siteUrl)) {
    const siteFailLine = `- 라이브 사이트(${siteUrl}): 접속 실패(응답 없음)`;
    checks.push(
      track(
        `site:${siteUrl}`,
        '라이브 사이트',
        (async () => {
          const res = await fetchFn(siteUrl, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
          return `- 라이브 사이트(${siteUrl}): HTTP ${res.status}${res.ok ? ' (정상 응답)' : ' (접속 이상)'}`;
        })()
      ).then((line) => line || siteFailLine)
    );
  }
  if (!checks.length) return '';
  const results = (await Promise.all(checks)).filter(Boolean);
  if (!results.length) return '';
  const nowKst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');
  return [
    `[서버 실시간 팩트체크 (${nowKst} KST 직접 조회 — 과거 보고서·취합본보다 이 사실이 우선)]`,
    ...results,
    reused.length ? `※ 이번 조회 실패로 2시간 안의 직전 확인값을 쓴 항목: ${reused.join(', ')}` : '',
    '- 위 실시간 확인 결과와 이전 보고서가 다르면 반드시 위 실시간 사실을 기준으로 판정하세요.'
  ]
    .filter(Boolean)
    .join('\n');
}

function stableFactsHash(note = '') {
  const stable = String(note || '')
    .split('\n')
    .filter((l) => l.startsWith('- '))
    .join('\n');
  if (!stable) return '';
  let h = 5381;
  for (let i = 0; i < stable.length; i++) h = ((h << 5) + h + stable.charCodeAt(i)) >>> 0;
  return `lf:${h.toString(36)}`;
}

// 사실 시트를 맨 앞에 둠 (프롬프트가 잘려도 실측치는 남게)
const digestWithTools = async (db, m, precomputedLiveFacts = null) =>
  [
    factsSheetText(buildProjectFacts(db, m)),
    buildMissionDigest(db, m.id),
    precomputedLiveFacts !== null ? precomputedLiveFacts : await liveFactCheckNote(db, m),
    connectedToolsNote(db.settings, m),
    shortsCandidatesNote(db, m),
    await repoStructureNote(m, db.settings)
  ]
    .filter(Boolean)
    .join('\n\n');

/** 운영 사이클 1회: 계획 수립(없으면) → 현재 마일스톤 처리 */
// v3 2단계: 팀장 판단 루프 하나로 — 사건마다 opsCycle을 바로 부르지 않고 요청만 남기면 1분 운영 틱이 모아서 한 번 실행
// (같은 프로젝트 요청은 20초 동안 묶고, 처음 요청 후 2분 안에는 반드시 실행). 대표님 결정처럼 바로 답해야 하는 건 immediate.
export const OPS_CYCLE_DEBOUNCE_MS = 20 * 1000;
export const OPS_CYCLE_MAX_WAIT_MS = 2 * 60 * 1000;
const pendingCycles = new Map(); // missionId -> { firstAt, dueAt, reasons }
/** 다음 실행 시각 계산 (순수 함수) */
export function nextCycleDueAt(prev, now = Date.now()) {
  const firstAt = prev?.firstAt || now;
  return { firstAt, dueAt: Math.min(now + OPS_CYCLE_DEBOUNCE_MS, firstAt + OPS_CYCLE_MAX_WAIT_MS) };
}
export function requestOpsCycle(missionId, reason = '', { immediate = false } = {}) {
  if (!missionId) return;
  if (immediate) {
    pendingCycles.delete(missionId);
    setTimeout(() => opsCycle(missionId).catch((err) => console.warn(`ops cycle (${reason}) failed:`, err.message)), 1000);
    return;
  }
  const prev = pendingCycles.get(missionId);
  const next = nextCycleDueAt(prev);
  pendingCycles.set(missionId, { ...next, reasons: [...new Set([...(prev?.reasons || []), reason].filter(Boolean))].slice(0, 6) });
  try {
    // 재시작 때 요청을 잃지 않게 상태에도 표시 (다음 저장 때 함께 기록)
    const st = missionLeadState(loadDb(), missionId);
    st.cycleRequestedAt = new Date().toISOString();
  } catch {
    // non-fatal
  }
}
/** 운영 틱(1분)에서 호출: 때가 된 요청 + 재시작 전에 남은 요청 실행 */
export async function runPendingOpsCycles(now = Date.now()) {
  const db = loadDb();
  for (const m of db.missions || []) {
    const st = db.leadState?.missions?.[m.id];
    if (st?.cycleRequestedAt && !pendingCycles.has(m.id) && Date.parse(st.cycleRequestedAt) > Date.parse(st.cycleRanAt || 0)) {
      pendingCycles.set(m.id, { firstAt: now, dueAt: now, reasons: ['재시작 전 요청'] });
    }
  }
  for (const [missionId, req] of [...pendingCycles.entries()]) {
    if (req.dueAt > now) continue;
    pendingCycles.delete(missionId);
    await opsCycle(missionId).catch((err) => console.warn(`ops cycle (${(req.reasons || []).join(', ')}) failed:`, err.message));
  }
}

export async function opsCycle(missionId, { depth = 0, fillIdle = null, fillSlot = null } = {}) {
  if (opsCycleRunning.has(missionId) || depth > 3) return null;
  opsCycleRunning.add(missionId);
  try {
    let db = loadDb();
    let m = db.missions.find((x) => x.id === missionId);
    if (!isOpsMission(m)) return null;
    const st = missionLeadState(db, missionId);
    st.lastPlanAt = new Date().toISOString();
    st.cycleRanAt = st.lastPlanAt;

    // 1) 작전 계획 (없거나 재계획 필요)
    if (!m.plan?.milestones?.length || m.plan.needsReplan) {
      saveDb(db);
      let drafted;
      try {
        drafted = await draftMissionPlan({ mission: m, digest: await digestWithTools(db, m), agents: db.agents, settings: db.settings });
      } catch (err) {
        if (isLeadPending(err)) return { pending: true }; // 팀장 업무함에서 판단 중 (답이 오면 다시 실행)
        const fresh = loadDb();
        appendLog(fresh, '총괄 팀장', `"${m.title}" 작전 계획 수립 보류(AI 엔진): ${err.message}`.slice(0, 300), 'warning');
        saveDb(fresh);
        return null;
      }
      db = loadDb();
      m = db.missions.find((x) => x.id === missionId);
      const keepDone = (m.plan?.milestones || []).filter((x) => MS_FINISHED.has(x.status) || x.status === 'waiting');
      m.plan = { stage: drafted.stage, milestones: [...keepDone, ...drafted.milestones], createdAt: new Date().toISOString(), planner: drafted.planner };
      leadSay(
        db,
        m,
        '작전 계획',
        [`**[작전 계획] ${m.title} — ${drafted.stage}**`, ...drafted.milestones.map((x, i) => `${i + 1}. ${x.title}${x.gate ? ' (관문: 대표님 결정)' : ''} — 완료 기준: ${x.doneWhen}`), '', '관문이 아닌 마일스톤은 팀장 전결로 바로 진행하고, 관문에서만 결재를 올리겠습니다.'].join('\n')
      );
      saveDb(db);
    }

    // 2) 현재 마일스톤
    const ms = currentMilestone(m.plan);
    if (!ms) {
      // 모든 마일스톤 완료 → 목표 미달이면 다음 작전 계획
      const g = getMissionGoal(m);
      const reached = g.target !== null && g.current !== null && g.current >= g.target;
      leadSay(db, m, '작전 완료', reached ? '작전 계획을 모두 마쳤고 목표에 도달했습니다.' : '작전 계획의 마일스톤을 모두 마쳤습니다. 목표까지 남은 차이를 기준으로 다음 작전 계획을 세우겠습니다.');
      if (!reached) m.plan.needsReplan = true;
      saveDb(db);
      return reached ? null : opsCycle(missionId, { depth: depth + 1 });
    }
    if (ms.status === 'gate' || ms.status === 'blocked') return null; // 대표님 결정 대기
    unstickStaleWaitingMilestone(db, m);
    if (ms.status === 'waiting' && ms.waitUntil && Date.parse(ms.waitUntil) > Date.now()) return null; // 완료 기준 날짜 대기 (그 전에는 판정·관문 상신 안 함)
    // 핵심 마일스톤 작업만 진행 차단으로 카운트 (곁가지 idle_fill · 트윈 복제 작업이 전체 마일스톤을 붙잡지 못하게 차단)
    const openTasks = db.tasks.filter(
      (t) =>
        t.missionId === missionId &&
        t.milestoneId === ms.id &&
        t.source !== 'idle_fill' &&
        t.source !== 'opinion_panel' &&
        !t.twinOf &&
        ['queued', 'running', 'awaiting_bridge', 'awaiting_approval', 'outsourced', 'review_pending'].includes(t.status)
    );
    if (openTasks.length && !fillIdle?.length) return null; // 진행 중 (놀고 있는 봇 채우기는 예외)

    // 3) 판정 + 다음 작업
    saveDb(db);
    let work;
    try {
      const liveFacts = await liveFactCheckNote(db, m);
      const lfSuffix = stableFactsHash(liveFacts);
      work = await planMilestoneWork({
        mission: m,
        milestone: ms,
        digest: await digestWithTools(db, m, liveFacts),
        agents: db.agents,
        settings: db.settings,
        teamLoad: `${buildPlanningRoster(db)}\n\n${ASSIGNMENT_RULES}\n${devPolicyRules(db.settings)}`,
        deliverablesText: deliverablesTextFor(m),
        ...(fillIdle?.length
          ? {
              extraNote: `[추가 배정 요청] 지금 놀고 있는 팀원: ${fillIdle.map((id) => `"${id}" ${db.agents.find((a) => a.id === id)?.name || ''}`).join(', ')}. 이 마일스톤 완료에 도움이 되는 일을 이 팀원들에게만 각자 성격에 맞게 1~2건씩 배정하세요. 이미 진행 중인 일과 겹치지 않게 하고, milestoneDone은 false로 두세요.`,
              keySuffix: `fill:${fillSlot ?? Math.floor(Date.now() / 7200000)}`,
              refsExtra: { fillIdle, fillSlot: fillSlot ?? Math.floor(Date.now() / 7200000) }
            }
          : lfSuffix
            ? { keySuffix: lfSuffix }
            : {})
      });
    } catch (err) {
      if (isLeadPending(err)) return { pending: true };
      const fresh = loadDb();
      appendLog(fresh, '총괄 팀장', `"${m.title}" 마일스톤 계획 보류(AI 엔진): ${err.message}`.slice(0, 300), 'warning');
      saveDb(fresh);
      return null;
    }
    db = loadDb();
    m = db.missions.find((x) => x.id === missionId);
    const msNow = m.plan.milestones.find((x) => x.id === ms.id);
    if (fillIdle?.length) {
      // 놀고 있는 봇 채우기: 마일스톤 판정·라운드는 건드리지 않고 해당 팀원 작업만 추가
      const extra = createLeadTasks(
        db,
        m,
        work.tasks.filter((t) => fillIdle.includes(t.assigneeId)).map((t) => ({ ...t, milestoneId: msNow.id, noTwin: true })),
        'idle_fill'
      );
      if (extra.length) {
        leadSay(db, m, '놀고 있는 팀원 추가 배정', [`**[${msNow.title}] 추가 배정**`, ...extra.map(({ task, agent }) => `- ${task.title} (@${agent.name})`)].join('\n'));
        saveDb(db);
        await flushCloudBackup(db);
        autoStartLiveMissionTasks(missionId).catch(() => {});
      }
      return { filled: extra.length };
    }
    // 팀장 취합본: 팀원(봇·개발팀) 결과물을 하나로 정리한 문서를 결과물로 등록
    if (work.synthesis && work.synthesis.trim().length >= 200) {
      const title = `[팀장 취합] ${msNow.title} (${Number(msNow.rounds || 0) + 1}차)`;
      if (!db.tasks.some((t) => t.missionId === missionId && t.title === title)) {
        const nowIso = new Date().toISOString();
        const synth = {
          id: uid('tsk'),
          missionId,
          phase: Number(m.phase) || 1,
          milestoneId: msNow.id,
          title,
          description: '팀원 결과물을 팀장이 취합·정리한 문서',
          assigneeId: m.leadAgentId || 'agent_gemini_neon',
          domain: m.domain,
          status: 'completed',
          requiresApproval: false,
          estimatedCostKRW: 0,
          dispatchPrompt: '',
          output: work.synthesis.trim(),
          executionModeUsed: `lead:${work.planner || ''}`,
          source: 'lead_synthesis',
          createdAt: nowIso,
          updatedAt: nowIso
        };
        db.tasks.unshift(synth);
        registerDeliverable(db, m, synth, { name: '총괄 팀장 (취합)' });
      }
    }
    // 팀장이 최신 대표님 결정에 맞춰 완료 기준을 갱신했다면 즉시 반영
    if (work.updatedDoneWhen && String(work.updatedDoneWhen).trim()) {
      const nextDoneWhen = String(work.updatedDoneWhen).trim().slice(0, 300);
      if (nextDoneWhen !== msNow.doneWhen) {
        // 완료 기준이 조용히 바뀌지 않도록 이전·새 기준을 활동 기록에 남김 (대표님 확인용)
        appendLog(db, '총괄 팀장', `[${m.title}] 완료 기준 갱신: "${msNow.title}" — 이전: ${String(msNow.doneWhen || '').slice(0, 160)} → 새 기준: ${nextDoneWhen.slice(0, 160)}`, 'info');
        msNow.doneWhen = nextDoneWhen;
      }
    }
    // 판정 안전장치 (12/1 사고: 날짜가 남은 측정을 완료로, 다른 프로젝트로 옮긴 일을 완료로 관문 통과)
    // 팀장이 report 첫머리에 [범위 제외]라고 명시했을 때만 (다른 마일스톤 이야기 속 '이관' 언급으로 잘못 닫지 않게)
    const dropped = /^\s*\[범위 제외\]/.test(String(work.report || ''));
    const notDue = milestoneNotDueYet(msNow);
    const gateOpts = { gateBrief: work.gateBrief, updatedDoneWhen: work.updatedDoneWhen };
    if (dropped) {
      if (msNow.gate) {
        createStageGate(db, m, msNow, { ...gateOpts, reason: '이 마일스톤은 다른 프로젝트로 옮겼거나 범위에서 뺀 일입니다. 완료가 아니라 범위 제외로 닫을지 정해 주세요.', report: work.report, outcome: 'cancel' });
        saveDb(db);
        await flushCloudBackup(db);
        return null;
      }
      msNow.status = 'cancelled';
      msNow.doneAt = new Date().toISOString();
      msNow.decisionNote = '범위 제외 (팀장 판단 · 완료 아님)';
      leadSay(db, m, '범위 제외', `"${msNow.title}"은 다른 프로젝트로 옮겼거나 범위에서 뺀 일이라 완료가 아니라 범위 제외로 닫았습니다. ${work.report}`);
      saveDb(db);
      await flushCloudBackup(db);
      return opsCycle(missionId, { depth: depth + 1 });
    }
    if (notDue && (work.milestoneDone || !work.tasks.length || Number(msNow.rounds || 0) >= MAX_MILESTONE_ROUNDS)) {
      msNow.status = 'waiting';
      msNow.waitUntil = notDue.toISOString();
      leadSay(db, m, '기한 대기', `"${msNow.title}"은 완료 기준 시각 전이라 ${kstLabel(notDue)} 이후 데이터로 판정합니다. 그 전에는 완료 처리·관문 결재를 하지 않습니다.${work.report ? ` ${work.report}` : ''}`);
      saveDb(db);
      await flushCloudBackup(db);
      return null;
    }
    // 팀장이 명시한 외부 스케줄·색인 반영 대기 시각(최대 14일 이내 미래)이면 성급한 '2번 시도 미달' 결재 대신 기한 대기로 전환
    // 같은 마일스톤에서 MAX_LEAD_WAITS번 넘게 스스로 미루면 대기 대신 평소대로 진행(작업 배정 또는 진행 방향 결재)
    const leadWaitDate = !work.milestoneDone && work.waitUntilIso ? parseLeadWaitUntil(work.waitUntilIso) : null;
    if (leadWaitDate && Number(msNow.leadWaits || 0) < MAX_LEAD_WAITS) {
      msNow.status = 'waiting';
      msNow.waitUntil = leadWaitDate.toISOString();
      msNow.manualWaitUntil = true;
      msNow.leadWaits = Number(msNow.leadWaits || 0) + 1;
      leadSay(
        db,
        m,
        '기한 대기',
        `"${msNow.title}"은 ${kstLabel(leadWaitDate)} 이후 다시 판정합니다.${work.waitReason ? ` 사유: ${work.waitReason}` : work.report ? ` ${work.report}` : ''}`
      );
      saveDb(db);
      await flushCloudBackup(db);
      return null;
    }
    if (work.milestoneDone) {
      // 쇼츠 자동 운영 프로젝트는 관문 결재 없이 다음 단계로 (단, 3번 실패한 경우는 아래에서 대표님께 올림)
      const autoGate = msNow.gate && isShortsAutopilotMission(db, m);
      if (msNow.gate && !autoGate) {
        createStageGate(db, m, msNow, { ...gateOpts, reason: '마일스톤 결과가 나와 대표님 결정이 필요합니다.', report: work.report });
        saveDb(db);
        await flushCloudBackup(db);
        return null;
      }
      msNow.status = 'done';
      msNow.doneAt = new Date().toISOString();
      leadSay(db, m, '마일스톤 완료', `"${msNow.title}" 완료.${autoGate ? ' (쇼츠 자동 운영: 관문 자동 통과)' : ''} ${work.report}`);
      saveDb(db);
      await flushCloudBackup(db);
      return opsCycle(missionId, { depth: depth + 1 });
    }
    if (Number(msNow.rounds || 0) >= MAX_MILESTONE_ROUNDS || !work.tasks.length) {
      createStageGate(db, m, msNow, { ...gateOpts, reason: `${MAX_MILESTONE_ROUNDS}번 시도했지만 완료 기준에 못 미쳤습니다. 방향을 정해 주세요.`, report: work.report, outcome: 'stuck' });
      saveDb(db);
      await flushCloudBackup(db);
      return null;
    }
    const created = createLeadTasks(db, m, work.tasks.map((t) => ({ ...t, milestoneId: msNow.id })), 'ops_cycle');
    msNow.status = 'doing';
    msNow.rounds = Number(msNow.rounds || 0) + 1;
    leadSay(db, m, '마일스톤 진행', [`**[${msNow.title}] ${msNow.rounds}차 작업 배정**`, work.report, ...created.map(({ task, agent }) => `- ${task.title} (@${agent.name})`)].filter(Boolean).join('\n'));
    saveDb(db);
    await flushCloudBackup(db);
    if (created.length) autoStartLiveMissionTasks(missionId).catch(() => {});
    return { created: created.length };
  } finally {
    opsCycleRunning.delete(missionId);
  }
}

/** 모든 작업이 끝난 미션을 팀장이 스스로 검토: 종료 보고 / 후속 작업 자동 배정 / 대표님께 구체적 요청 */
export async function leadAutoAdvance(missionId) {
  let db = loadDb();
  const mission = db.missions.find((m) => m.id === missionId);
  if (!mission) return null;
  if (isOpsMission(mission)) return opsCycle(missionId);
  const cfg = getLeadSettings(db.settings);
  missionLeadState(db, missionId).lastPlanAt = new Date().toISOString();
  saveDb(db);

  let plan = null;
  try {
    plan = await planLeadFollowUp({
      mission,
      // v3: 사실 시트(측정 시각 붙은 실측치)를 맨 앞에 — 잘려도 숫자는 남게
      digest: `${factsSheetText(buildProjectFacts(db, mission))}\n\n${buildMissionDigest(db, missionId)}`,
      agents: db.agents,
      settings: db.settings,
      teamLoad: `${buildPlanningRoster(db)}\n\n${ASSIGNMENT_RULES}\n${devPolicyRules(db.settings)}`
    });
  } catch (err) {
    const fresh = loadDb();
    appendLog(fresh, '총괄 팀장', `"${mission.title}" 후속 추진 검토 실패: ${err.message}`, 'warning');
    saveDb(fresh);
    return null;
  }
  if (!plan) return null;

  db = loadDb();
  const m = db.missions.find((x) => x.id === missionId);
  if (!m) return null;
  const st = missionLeadState(db, missionId);
  const lines = [`**[팀장 후속 추진] ${m.title}**`, plan.report || ''];
  let started = false;
  if (plan.goalStatus === 'continue' && plan.nextTasks.length) {
    const created = createLeadTasks(db, m, plan.nextTasks);
    if (created.length) {
      st.autoRounds = Number(st.autoRounds || 0) + 1;
      started = true;
      lines.push(
        '',
        `팀장 전결로 후속 작업 ${created.length}건을 배정해 바로 시작합니다 (자율 라운드 ${st.autoRounds}/${cfg.maxAutoRounds}). 끝나면 다시 보고드리겠습니다.`,
        ...created.map(({ task, agent }) => `- ${task.title} (@${agent.name})`)
      );
    }
  } else if (plan.goalStatus === 'done') {
    st.closedAt = new Date().toISOString();
    lines.push('', '원래 지시는 마무리된 것으로 판단해 이 업무의 자동 후속 추진을 멈춥니다. 더 원하시는 게 있으면 말씀해 주세요.');
  }
  if (plan.ceoRequests.length) {
    lines.push('', '**대표님께 요청드립니다**', ...plan.ceoRequests.map((r) => `- ${r}`));
  }
  const text = lines.filter((l, i) => l || i > 1).join('\n');
  const st2 = missionLeadState(db, missionId);
  rememberFact(db, { kind: 'result', missionId, text: `팀장 판단(${plan.goalStatus}): ${plan.report}`, source: 'lead_followup' });
  leadMessage(
    db,
    missionId,
    started ? '후속 추진' : plan.ceoRequests.length ? '대표님 조치 요청' : '업무 마무리',
    text,
    plan.ceoRequests.length ? 'approval' : 'plan'
  );
  st2.lastReportAt = new Date().toISOString();
  appendLog(db, '총괄 팀장', `"${m.title}" 후속 추진 검토: ${plan.goalStatus}${started ? ' → 후속 작업 배정' : ''}`, 'info');
  saveDb(db);
  await flushCloudBackup(db);
  leadTelegram(db, `${started ? '후속 추진' : '검토 결과'}: ${m.title}`, text.replace(/\*\*/g, ''), `plan:${missionId}:${st2.lastPlanAt}`);
  if (started) autoStartLiveMissionTasks(missionId).catch(() => {});
  return plan;
}

/** 정기 점검: 누락된 보고 · 오래된 결재 · 멈춘 봇 팀원 · 실패한 코드 반영을 찾아 먼저 보고하고, 끝난 업무는 다음 단계를 스스로 추진 */
export async function runLeadFollowUp({ manual = false } = {}) {
  const db = loadDb();
  ensureLeadDefaults(db);
  const cfg = getLeadSettings(db.settings);
  if (!cfg.enabled && !manual) return { actions: [] };
  const cooling = new Set(getAiProviderHealth().cooldowns.map((c) => c.provider));
  const allAiCooling = ['gemini', 'groq', 'openrouter'].every((p) => cooling.has(p));
  const followUps = collectFollowUps(db);
  db.leadState.lastFollowUpAt = new Date().toISOString();
  saveDb(db);
  const actions = [];

  for (const f of followUps) {
    const missing = f.items.find((i) => i.type === 'report_missing');
    if (missing) {
      const rep = await leadReportAfterRun(f.missionId, missing.taskIds);
      if (rep) actions.push(`누락 보고 제출: ${f.title}`);
      else {
        const d = loadDb();
        missionLeadState(d, f.missionId).lastReportAt = new Date().toISOString();
        saveDb(d);
      }
    }

    const reminders = f.items.filter((i) => i.type !== 'report_missing');
    if (reminders.length) {
      const fresh = loadDb();
      const st = missionLeadState(fresh, f.missionId);
      const nowIso = new Date().toISOString();
      for (const r of reminders) st.reminded[r.key] = nowIso;
      const text = [`**[팀장 정기 점검] ${f.title}**`, ...reminders.map((r) => `- ${r.text}`)].join('\n');
      leadMessage(fresh, f.missionId, '정기 점검', text, 'approval');
      appendLog(fresh, '총괄 팀장', `"${f.title}" 점검 알림 ${reminders.length}건`, 'info');
      saveDb(fresh);
      leadTelegram(fresh, `점검: ${f.title}`, text.replace(/\*\*/g, ''), `followup:${f.missionId}:${reminders.map((r) => r.key).join(',')}`);
      actions.push(`점검 알림 ${reminders.length}건: ${f.title}`);
    }

    if (f.autoPlan && !allAiCooling) {
      const plan = await leadAutoAdvance(f.missionId);
      if (plan) actions.push(`후속 추진 검토(${plan.goalStatus}): ${f.title}`);
    }
  }
  if (actions.length) {
    const d = loadDb();
    flushCloudBackup(d).catch(() => {});
  }
  return { actions };
}
