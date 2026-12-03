// hub/ceo-chat.js: server.js에서 분리 (공유 로직)
import { handleDevDesignDecision, resolveDevPolicyRoute } from './dev-policy.js';
import { sendTelegramApprovalCard } from '../telegram.js';
import { handleTodoCallback, sendInboxTelegram } from './ceo-inbox.js';
import { handleShortsCallback } from './shorts.js';
import { ASSIGNMENT_RULES, buildPlanningRoster, ensureLeadDefaults, escapeTelegramHtml, findScopeViolations, isForbiddenCodeTask, isStandingOrder, markCeoActivity, rebalanceAssignments, rememberFact, addLeadNote } from '../lead-engine.js';
import { appendLog, appendMessage, flushCloudBackup, loadDb, saveDb, uid } from '../store.js';
import { buildDispatchPrompt, classifyChatDirective, companyContextFor, generateTeamChatReplies } from '../orchestrator.js';
import { applyApprovalDecisionInDb, autoStartLiveMissionTasks, createMissionInDb } from './missions.js';
import { getMissionRepoCfg, handleCodeDecision, isCodeApproval } from './code-pipeline.js';
import { handleNotifyCommand } from './notify.js';
import { handleOutsourceTelegramCallback, handleOutsourceTelegramCommand } from './outsourcing-bridge.js';
import { handleDeliverableReviewDecision, handleStageGateDecision } from './lead-ops.js';
import { buildApprovalDeliverable } from './deliverables.js';
import { handleSystemImprovementDecision } from './system-audit.js';
import { createOutsourcingRequest, getOutsourcingSettings } from '../outsourcing.js';
import { agyLeadAvailable, agyLeadName, leadDeskStatus, queueLeadChat } from '../lead-desk.js';
import { notifyOutsourceCreated } from './task-results.js';
import { issueTelegramLogin } from '../routes/auth.js';

export function getTelegramCallbacks() {
  return {
    getSettings: () => loadDb().settings,
    onAutoRegisterChatId: async (chatId) => {
      const db = loadDb();
      db.settings.telegram = db.settings.telegram || { botToken: '', chatId: '', pollingEnabled: true };
      db.settings.telegram.chatId = String(chatId).trim();
      appendLog(db, '텔레그램 봇', `CEO Chat ID(${chatId})를 /start로 자동 등록했습니다.`, 'success');
      saveDb(db);
      await flushCloudBackup(db);
    },
    onDecision: async (aprId, decision, note) => {
      const res = applyApprovalDecisionInDb(aprId, decision, note);
      const cleanNote = note === 'Telegram 모바일 원터치 결재' ? '' : note;
      if (res.ok && res.approval?.kind === 'dev_design') {
        await handleDevDesignDecision(res.approval, decision, cleanNote);
      } else if (res.ok && res.approval?.kind === 'stage_gate') {
        await handleStageGateDecision(res.approval, decision, cleanNote);
      } else if (res.ok && res.approval?.kind === 'deliverable_review') {
        await handleDeliverableReviewDecision(res.approval, decision, cleanNote);
      } else if (res.ok && res.approval?.kind === 'system_improvement') {
        // 텔레그램 원터치 승인도 웹 결재와 똑같이 개발팀 배정·고정 지침 반영
        await handleSystemImprovementDecision(res.approval, decision, cleanNote);
      } else if (res.ok && isCodeApproval(res.db, res.approval)) {
        res.codeApply = decision === 'approved';
        handleCodeDecision(res.approval.id, decision).catch((err) => {
          const fresh = loadDb();
          appendLog(fresh, 'IT 유지보수팀', `"${res.approval.title}" 실코드 처리 오류: ${err.message}`, 'warning');
          saveDb(fresh);
        });
      }
      return res;
    },
    onStatus: async () => {
      const db = loadDb();
      const pending = db.approvals.filter((a) => a.status === 'pending').length;
      const activeMissions = db.missions.filter((m) => m.status !== 'completed').length;
      const activeAgents = db.agents.filter((a) => a.active).length;
      return [
        `<b>${db.settings.companyName} 현황 보고</b>`,
        `• 활성 AI 팀원: ${activeAgents}명`,
        `• 진행 중 업무: ${activeMissions}건`,
        `• CEO 결재 대기: <b>${pending}건</b>`,
        ``,
        `명령어: /login (웹 1회용 로그인) · /todo (대표님 할 일) · /approvals · /doc (결재 성과품 파일) · /order 지시내용 · /out (협업 현황) · /away 3 (PC 자리비움, Aside 건너뜀) · /office · /route`,
        `자유 대화: 그냥 메시지를 보내면 총괄 팀장이 답하고, 지시면 실제 업무로 등록합니다. (#업무명 으로 채널 지정, #전체 로 해제)`,
        `알림: /notify 상태 · /report on|off · /quiet 23:00-08:00 · /quiet off`
      ].join('\n');
    },
    onLogin: async () => {
      const issued = issueTelegramLogin();
      if (issued.ok && !issued.unlocked) {
        const db = loadDb();
        appendLog(db, '보안 · 로그인', '대표님이 텔레그램 /login 으로 1회용 로그인 코드·링크를 발급했습니다.', 'info');
        saveDb(db);
      }
      return issued.message;
    },
    onChat: async (text) => handleTelegramChat(text),
    onNotifyCommand: async (cmd, arg) => handleNotifyCommand(cmd, arg),
    onOutsourceCommand: async (cmd, arg) => handleOutsourceTelegramCommand(cmd, arg),
    onOutsourceCallback: async (action, id) => handleOutsourceTelegramCallback(action, id),
    onShortsCallback: async (action, id) => handleShortsCallback(action, id),
    onTodo: async () => sendInboxTelegram(loadDb()),
    onTodoCallback: async (action, id) =>
      handleTodoCallback(action, id, {
        sendApprovalCards: async () => {
          const db = loadDb();
          const map = Object.fromEntries(db.agents.map((a) => [a.id, a.name]));
          for (const apr of db.approvals.filter((a) => a.status === 'pending').slice(0, 5)) await sendTelegramApprovalCard(db.settings, apr, map[apr.agentId] || apr.agentId).catch(() => {});
        }
      }),
    onDeliverable: async (aprId) => buildApprovalDeliverable(loadDb(), aprId),
    onListPending: async () => {
      const db = loadDb();
      const map = Object.fromEntries(db.agents.map((a) => [a.id, a.name]));
      return db.approvals
        .filter((a) => a.status === 'pending')
        .map((approval) => ({ approval, agentName: map[approval.agentId] || approval.agentId }));
    },
    onOrder: async (directive) => {
      const { mission, tasks } = await createMissionInDb({ directive, domain: 'business' });
      return { title: mission.title, taskCount: tasks.length };
    }
  };
}

export async function processCeoChat(text, reqMissionIdRaw = '', { channel = 'web', quickOrder = false } = {}) {
  const db = loadDb();
  const reqMissionId = String(reqMissionIdRaw || '').trim();
  const mission =
    reqMissionId && reqMissionId !== 'all'
      ? db.missions.find((m) => m.id === reqMissionId) || null
      : null;
  const missionTasks = mission ? db.tasks.filter((t) => t.missionId === mission.id) : [];

  const ceoMsg = appendMessage(db, {
    missionId: mission?.id || '',
    senderId: 'ceo',
    senderName: `${db.settings.ceoName || '대표님'} (CEO)`,
    senderRole: '최종 지시 · 결재권자',
    senderShortCode: 'CEO',
    senderAccent: '#171614',
    targetAgentId: null,
    statusText: quickOrder ? '바로 지시' : '회의실 발언',
    type: 'ceo_chat',
    text: channel === 'telegram' ? `${text}\n(텔레그램)` : text
  });
  if (mission) markCeoActivity(db, mission.id);
  ensureLeadDefaults(db);
  db.leadState.lastCeoMissionId = mission?.id || '';
  db.leadState.lastCeoAt = new Date().toISOString();
  const quickIntent = quickOrder ? detectQuickOrderIntent(text, { hasExplicitMission: Boolean(mission) }) : null;
  let memoryNote = '';
  if (isStandingOrder(text) && (!quickIntent || quickIntent.mode === 'policy')) {
    // 업무 채널에서 말한 지침은 그 업무에만, 전체 채널에서 말한 지침은 회사 전체에 고정
    rememberFact(db, { kind: 'directive', missionId: mission?.id || '', pinned: true, text: `대표님 상시 지침: ${text}`, source: channel });
    memoryNote = mission
      ? `이 발언을 "${mission.title}" 업무의 고정 지침으로 저장해, 이 업무의 모든 작업·제안에 항상 적용합니다.`
      : '이 발언을 회사 기억(고정 지침)에 저장해 앞으로 모든 AI 팀원에게 적용합니다.';
  }
  saveDb(db);

  // CEO orders in the meeting room become real work (tasks → auto-run → PR/approval), not just chat replies
  let intake = { note: '' };
  try {
    intake = await intakeChatDirective(text, mission?.id || '', { quickOrder });
  } catch (err) {
    console.warn('chat directive intake failed:', err.message);
  }

  let db2 = loadDb();
  const mission2 = intake.missionId ? db2.missions.find((m) => m.id === intake.missionId) || mission : mission;
  if (intake.taskIds?.length && mission) {
    rememberFact(db2, { kind: 'directive', missionId: intake.missionId || mission?.id || '', text: `CEO 지시: ${text}`, source: channel });
    if (intake.missionId) markCeoActivity(db2, intake.missionId);
    saveDb(db2);
  }
  const liveLeadNote =
    /(팀장|감시기|hydrogen|하이드로젠|neon|네온|모델)/i.test(text)
      ? (() => {
          const st = leadDeskStatus(db2);
          return `[현재 팀장 실시간 상태] ${st.onDutyLabel}${st.agyModel ? ` (감시기 보고 모델: ${st.agyModel})` : ''} · 대기 ${st.open}건 · 오늘 처리 ${st.doneToday}건`;
        })()
      : '';
  const actionNote = [
    liveLeadNote,
    intake.note || '',
    intake.taskIds?.length ? '작업이 끝나면 총괄 팀장이 결과를 자동으로 보고합니다(회의실·텔레그램).' : '',
    memoryNote
  ]
    .filter(Boolean)
    .join(' ');
  const replies = await generateTeamChatReplies({
    userMessage: text,
    mission: mission2,
    tasks: mission2 ? db2.tasks.filter((t) => t.missionId === mission2.id) : missionTasks,
    agents: db2.agents,
    recentMessages: db2.messages || [],
    settings: db2.settings,
    actionNote
  });
  db2 = loadDb();

  // 팀장 답: Gemini API 즉답 대신 AGY 팀장 업무함으로 (답이 오면 lead-desk-bridge가 회의실에 올림)
  const createdWork = Boolean(intake.taskIds?.length || intake.outsourceId || intake.startMissionId || ['policy', 'system_dev'].includes(intake.mode));
  for (const r of replies) {
    if (!r.leadChat) continue;
    delete r.leadChat;
    const agyOn = agyLeadAvailable(db2);
    Object.assign(r, { senderName: agyLeadName(db2), senderRole: '총괄 팀장 · AGY', senderShortCode: 'AG' });
    if (createdWork) continue; // 새 업무·지침 등록은 팀장이 작전 계획·작업으로 이어서 처리
    const kst = new Date(Date.now() + 9 * 3600000);
    const today = `${kst.getUTCFullYear()}년 ${kst.getUTCMonth() + 1}월 ${kst.getUTCDate()}일 ${kst.getUTCHours()}시 (한국 시간)`;
    const chTasks = (mission2 ? db2.tasks.filter((t) => t.missionId === mission2.id) : [])
      .filter((t) => !['completed', 'rejected'].includes(t.status))
      .slice(0, 10)
      .map((t) => `- [${t.status}] ${t.title}`)
      .join('\n');
    const thread = (db2.messages || [])
      .filter((m) => !mission2?.id || !m.missionId || m.missionId === mission2.id)
      .slice(-12)
      .map((m) => `${m.senderName}: ${String(m.text || '').slice(0, 800)}`)
      .join('\n');
    const memo = companyContextFor(mission2?.id || '', { compact: true });
    queueLeadChat(db2, {
      system: [
        '당신은 CEO Office의 총괄 팀장(AGY)입니다. 대표님이 회의실에서 한 말에 답합니다.',
        `오늘은 ${today}입니다. 보유 기간·나이·남은 기간 같은 날짜 계산은 반드시 이 날짜로 하세요.`,
        '한국어 2~6문장으로 핵심만. [시스템 조치]에 적힌 일만 "했다/등록했다"고 말하고, 하지 않은 일을 했다고 하지 마세요.',
        '세율·법 조항·금액처럼 틀리면 손해가 나는 내용은 근거가 확실할 때만 쓰고, 아니면 "확인이 필요합니다"라고 쓰세요.',
        '대표님이 준 금액·날짜·명의는 그대로 쓰고 바꾸지 마세요. 필요한 정보가 빠졌으면 무엇이 필요한지 물어보세요.'
      ].join('\n'),
      prompt: [
        `[채널] ${mission2?.title || '전체 채널'}`,
        `[시스템 조치] ${actionNote || '없음 (이번 발언으로 등록된 업무 없음)'}`,
        `[열린 작업]\n${chTasks || '(없음)'}`,
        memo ? `[회사 기억]\n${memo.slice(0, 3000)}` : '',
        `[최근 대화]\n${thread || '(없음)'}`,
        `[대표님 방금 발언]\n${text}`
      ]
        .filter(Boolean)
        .join('\n\n'),
      refs: { missionId: mission2?.id || '', ceoMessageId: ceoMsg?.id || '', channel }
    });
    r.text = `${r.text} ${agyOn ? 'AGY 팀장에게 넘겼습니다. 보통 몇 분 안에 이 자리에 답이 올라옵니다.' : 'AGY 팀장 감시기가 지금 꺼져 있어, 켜지면 바로 답합니다.'}`;
    r.statusText = 'AGY 팀장에게 전달';
  }

  const savedReplies = replies.map((r) => appendMessage(db2, r));
  appendLog(
    db2,
    '회의실',
    `CEO 메시지에 ${savedReplies.map((r) => r.senderName).join(', ')} 응답.${intake.note ? ` [업무 반영] ${intake.note}` : ''}`,
    'info'
  );
  saveDb(db2);
  flushCloudBackup(db2).catch(() => {});

  if (intake.startMissionId) {
    autoStartLiveMissionTasks(intake.startMissionId).catch(() => {});
  }

  return {
    ceoMessage: ceoMsg,
    replies: savedReplies,
    intake: {
      mode: intake.mode || '',
      note: intake.note || '',
      taskIds: intake.taskIds || [],
      missionId: intake.missionId || '',
      outsourceId: intake.outsourceId || ''
    },
    memoryNote,
    missionId: mission2?.id || ''
  };
}

/** Telegram 자유 대화가 어느 업무 채널로 갈지: "#업무명 메시지"로 지정, 없으면 최근에 대화한 업무(24시간 이내) */
export function resolveTelegramChannel(db, rawText) {
  ensureLeadDefaults(db);
  let text = String(rawText || '').trim();
  let missionId = '';
  const tag = text.match(/^#(\S+)\s*([\s\S]*)$/);
  if (tag) {
    const key = tag[1].toLowerCase();
    text = tag[2].trim();
    if (['전체', 'all', '새업무', 'new'].includes(key)) {
      db.leadState.telegramMissionId = '';
      return { missionId: '', text, explicit: true };
    }
    const m = db.missions.find((x) => !x.isRoutineHub && String(x.title || '').toLowerCase().replace(/\s+/g, '').includes(key));
    if (m) {
      db.leadState.telegramMissionId = m.id;
      return { missionId: m.id, text, explicit: true };
    }
  }
  const pinnedId = db.leadState.telegramMissionId;
  if (pinnedId && db.missions.some((m) => m.id === pinnedId)) missionId = pinnedId;
  else if (
    db.leadState.lastCeoMissionId &&
    db.missions.some((m) => m.id === db.leadState.lastCeoMissionId) &&
    Date.now() - new Date(db.leadState.lastCeoAt || 0).getTime() < 24 * 3600 * 1000
  ) {
    missionId = db.leadState.lastCeoMissionId;
  }
  return { missionId, text, explicit: false };
}

export async function handleTelegramChat(rawText) {
  const db = loadDb();
  const ch = resolveTelegramChannel(db, rawText);
  saveDb(db);
  const titleOf = (id) => db.missions.find((m) => m.id === id)?.title || '';
  if (!ch.text) {
    return ch.missionId
      ? `이제부터 <b>${escapeTelegramHtml(titleOf(ch.missionId))}</b> 채널로 대화합니다.`
      : '이제부터 전체 채널로 대화합니다. 새 지시는 새 업무로 등록됩니다.';
  }
  const res = await processCeoChat(ch.text, ch.missionId, { channel: 'telegram' });
  const fresh = loadDb();
  const label = res.missionId ? fresh.missions.find((m) => m.id === res.missionId)?.title || '' : '';
  const lines = [`<i>채널: ${escapeTelegramHtml(label || '전체')}</i>`];
  for (const r of res.replies) lines.push(`<b>${escapeTelegramHtml(r.senderName)}</b>: ${escapeTelegramHtml(String(r.text || '').slice(0, 1500))}`);
  if (res.intake?.note) lines.push('', `✅ ${escapeTelegramHtml(res.intake.note)}`);
  if (res.memoryNote) lines.push(`🧠 ${escapeTelegramHtml(res.memoryNote)}`);
  return lines.join('\n');
}

export const MAJOR_DECISION_RE = /결제|송금|계약|광고비|예약\s*확정|최종\s*예약|실제\s*발송|대외\s*발송/;

const SYSTEM_DEV_TOPIC_RE =
  /(ceo\s*office|ai-ceo-hub|홈\s*화면|협업\s*큐|루틴|회의실|결재\s*(알림|알람|푸시|팝업|버튼|화면|탭|버그|오류)|팀장|감시기|조직도|바로\s*지시|알림|알람|푸시|팝업|hydrogen|하이드로젠|neon|네온|모델|시스템|화면|버튼|ui|버그|오류)/i;
// 버그·오류 같은 일반 증상어는 넣지 않음: "세금 계산기 버그 고쳐줘"처럼 사업 프로젝트 버그가 ai-ceo-hub로 잘못 가는 것 방지
const SYSTEM_STRONG_TOPIC_RE =
  /(ceo\s*office|ai-ceo-hub|홈\s*화면|협업\s*큐|감시기|조직도|바로\s*지시|알림|알람|푸시|팝업|hydrogen|하이드로젠|neon|네온)/i;
const BUSINESS_PROJECT_TOPIC_RE =
  /(쇼츠|shorts|유튜브|구국열사|네이버\s*블로그|엔지니어의\s*돈\s*계산|세금|세무|연말정산|korea-tax|계산기|토스|미니앱|돈벌)/i;
const EXPLICIT_POLICY_RE = /(기억해|기억하고|명심해|앞으로|앛으로|이제부터|지금부터|절대|잊지\s*마|하지\s*마|하지\s*말|금지|이관)/;
const SYSTEM_INSPECT_RE = /(확인해|확인\s*(?:좀|부탁|바람|요망|필요|[(（])|점검해|체크해|살펴봐|봐봐|있는\s*것\s*같|있는거\s*같|맞는지|는지\s*확인|건지|왜\s|원인|실제로)/i;
const SYSTEM_CODE_FIX_RE = /(고쳐|수정해|바꿔|개선해|추가해|제거해|없애|해결해|안\s*보이|잘려|넘쳐|버그|오류|이상하게)/i;
const QUICK_PURE_QUESTION_RE = /(진행\s*상황|현황|몇\s*개|몇\s*건|어때|어떻게\s*됐|뭐야|무슨\s*모델|알려\s*줘|[?？]\s*$)/;
const QUICK_ACTION_VERB_RE = /(해줘|해주세요|해라|하자|해봐|진행|수정|고쳐|바꿔|확인해|점검해|추가|삭제|취소|중단|올려|발행|게시|넘겨)/;
// 12/3: "Trip.com 어필리에이트 프로젝트 생성 … 허위 문구 절대 금지 …"처럼 새 프로젝트를 만들라는 지시가
// 본문의 '절대·금지' 때문에 영구 고정 지침(회사 기억)으로만 저장되고 프로젝트는 생기지 않던 문제 → 지침보다 먼저 가려냄
const NEW_PROJECT_RE = /(?:신규|새)\s*프로젝트\s*(?:를\s*)?(?:생성|개설|만들|시작)|프로젝트\s*(?:를\s*)?(?:생성|개설)/;
const NEW_PROJECT_NEG_RE = /(?:생성|개설|만들|시작)(?:은|는)?\s*(?:하지\s*마|하지\s*말|지\s*마|지\s*말|보류|취소|금지)/;

/**
 * 바로 지시 의도 5종 분류:
 * - new_project: 새 프로젝트 생성 지시 ("○○ 프로젝트 생성", "신규 프로젝트 생성 지시") → 프로젝트 바로 생성 (본문에 '절대·금지'가 있어도 지침으로 빼지 않음)
 * - policy: 영구·반복 지침 ("앞으로 ~", "절대 ~ 금지", "기억해 ~") → 고정 지침 저장
 * - system_dev: CEO Office 시스템·감시기·UI·팀장 모델 점검/수정 → 개발팀(Aside/AGY) 직행 (고정 지침 미저장)
 * - question: 단순 질문·현황 확인 → 사실 답변만 (고정 지침·작업 미생성)
 * - project_task: 특정 프로젝트 실행 개입
 */
export function detectQuickOrderIntent(text = '', { hasExplicitMission = false } = {}) {
  const t = String(text || '').trim();
  if (!t) return { mode: 'question', devAction: '' };
  if (!hasExplicitMission && NEW_PROJECT_RE.test(t) && !NEW_PROJECT_NEG_RE.test(t)) return { mode: 'new_project', devAction: '' };
  const isSystemDev =
    !hasExplicitMission &&
    SYSTEM_DEV_TOPIC_RE.test(t) &&
    (SYSTEM_INSPECT_RE.test(t) || SYSTEM_CODE_FIX_RE.test(t)) &&
    (!BUSINESS_PROJECT_TOPIC_RE.test(t) || SYSTEM_STRONG_TOPIC_RE.test(t));
  if (EXPLICIT_POLICY_RE.test(t) && isStandingOrder(t)) return { mode: 'policy', devAction: '' };
  if (isSystemDev) {
    const devAction = SYSTEM_INSPECT_RE.test(t) && !/고쳐|수정해|바꿔|개선해|추가해|제거해|없애|해결해/.test(t) ? 'inspect' : 'code';
    return { mode: 'system_dev', devAction };
  }
  if (isStandingOrder(t)) return { mode: 'policy', devAction: '' };
  if (!hasExplicitMission && QUICK_PURE_QUESTION_RE.test(t) && !QUICK_ACTION_VERB_RE.test(t)) {
    return { mode: 'question', devAction: '' };
  }
  return { mode: 'project_task', devAction: '' };
}

/** 바로 지시(전체 시스템)가 기존 프로젝트·시스템 유지보수 미션 중 어디에 개입해야 하는지 자동 탐색 */
function resolveQuickOrderMission(db, text) {
  const active = (db.missions || []).filter((m) => m.status !== 'completed' && !m.isRoutineHub);
  if (!active.length) return null;
  const t = String(text || '').toLowerCase();
  // 1) 미션 제목 키워드가 직접 언급된 경우
  for (const m of active) {
    const title = String(m.title || '').toLowerCase();
    const tokens = title.split(/[\s·,/()[\]-]+/).filter((w) => w.length >= 2);
    if (tokens.some((w) => t.includes(w))) return m;
  }
  // 2) 도메인·시스템 키워드 매칭
  if (/(쇼츠|shorts|유튜브|구국열사)/i.test(t)) {
    const m = active.find((x) => /쇼츠|shorts/i.test(`${x.title} ${x.directive || ''}`));
    if (m) return m;
  }
  if (/(세금|세무|연말정산|korea-tax|계산기)/i.test(t)) {
    const m = active.find((x) => /tax|세금|계산기/i.test(`${x.title} ${x.siteUrl || ''} ${x.githubRepo || ''}`));
    if (m) return m;
  }
  if (/(돈벌|미니앱|토스|수익화)/i.test(t)) {
    const m = active.find((x) => /돈벌/i.test(x.title || ''));
    if (m) return m;
  }
  if (/(네이버\s*블로그|엔지니어의\s*돈\s*계산)/i.test(t)) {
    const m = active.find((x) => /블로그|엔지니어/i.test(x.title || ''));
    if (m) return m;
  }
  if (/(ceo\s*office|홈\s*화면|루틴|회의실|결재|팀장|감시기|조직도|외주|협업|바로\s*지시|시스템|화면|버튼|ui|버그|오류|복구)/i.test(t)) {
    const m = active.find((x) => x.domain === 'it_ops' || /ai-ceo-hub/i.test(x.githubRepo || '') || /ceo\s*office/i.test(x.title || ''));
    if (m) return m;
  }
  return null;
}

/** 바로 지시로 새 프로젝트(또는 단발 업무)를 만들고 팀장 작전 계획을 시작 */
async function createQuickOrderProject(text) {
  // 12/2: "프로젝트명 [부동산 Search] ..."처럼 새 일을 지시했는데 "프로젝트를 골라 다시 지시"로 돌려보내던 문제 → 새 업무로 등록
  const named = text.match(/프로젝트\s*(?:명|이름)?\s*[:：]?\s*\[([^\]\n]{2,40})\]/) || text.match(/^\s*\[([^\]\n]{2,40})\]/);
  // 12/3: 첫 줄이 "Trip.com 어필리에이트 프로젝트 생성"이면 "Trip.com 어필리에이트"를 프로젝트 이름으로
  const firstLine = String(text.split('\n')[0] || '').replace(/\s*(?:신규|새)?\s*프로젝트\s*(?:를\s*)?(?:생성|개설)?\s*(?:지시|해줘|하자|요청)?\s*$/, '').trim();
  const lineTitle = !named && /프로젝트/.test(String(text.split('\n')[0] || '')) && firstLine.length >= 2 && firstLine.length <= 40 ? firstLine : '';
  const asProject = /프로젝트/.test(text);
  const lifeTopic = /(부동산|이사|아파트|전세|매매|대출|육아|여행|건강|병원|가족)/.test(text);
  const created = await createMissionInDb({ title: named ? named[1].trim() : lineTitle, directive: text, domain: lifeTopic ? 'life' : 'business', mode: asProject ? 'project' : 'one_off' });
  const logDb = loadDb();
  appendLog(logDb, '바로 지시', `새 ${asProject ? '프로젝트' : '업무'} 등록: ${created.mission.title}`, 'info');
  saveDb(logDb);
  return {
    mode: 'project_task',
    note: `새 ${asProject ? '프로젝트' : '업무'} "${created.mission.title}"로 등록했습니다${created.tasks.length ? ` (작업 ${created.tasks.length}개 배정)` : ' (팀장이 작전 계획을 세웁니다)'}.`,
    missionId: created.mission.id,
    taskIds: created.tasks.map((t) => t.id),
    startMissionId: created.mission.id
  };
}

export async function intakeChatDirective(text, missionId, { quickOrder = false } = {}) {
  const db = loadDb();
  const hasExplicitMission = Boolean(missionId && db.missions.some((m) => m.id === missionId));
  let mission = hasExplicitMission ? db.missions.find((m) => m.id === missionId) || null : null;

  // 스마트 바로 지시: 영구 지침 / 시스템 개발팀 점검·수정 / 단순 질문 / 프로젝트 개입을 정확히 분리
  if (quickOrder) {
    const intent = detectQuickOrderIntent(text, { hasExplicitMission });
    if (intent.mode === 'policy' && !hasExplicitMission) {
      // processCeoChat에서 isStandingOrder(text)로 이미 pinned 저장되므로 중복 저장 없이 깔끔히 안내
      appendLog(db, '바로 지시', `영구 고정 지침 반영: ${text.slice(0, 140)}`, 'info');
      saveDb(db);
      return {
        mode: 'policy',
        note: '영구 고정 지침(회사 기억)에 반영했습니다. 앞으로 모든 프로젝트·팀장 판단에 적용됩니다.'
      };
    }
    if (intent.mode === 'new_project' && !hasExplicitMission) return createQuickOrderProject(text);
    if (intent.mode === 'question' && !hasExplicitMission) {
      return {
        mode: 'question',
        note: '단순 질문으로 처리해 고정 지침이나 새 작업을 만들지 않고 상태만 확인했습니다.'
      };
    }
    if (intent.mode === 'system_dev' && getOutsourcingSettings(db.settings).enabled) {
      const hubMission = db.missions.find((m) => /ai-ceo-hub/i.test(m.githubRepo || '') || /ceo\s*office/i.test(m.title || '')) || null;
      const isCode = intent.devAction === 'code';
      const devRoute = isCode ? resolveDevPolicyRoute(db.settings, { title: text, description: text }) : null;
      const title = `[바로 지시 · ${isCode ? '시스템 수정' : '시스템 점검'}] ${text.replace(/\s+/g, ' ').trim().slice(0, 64)}`;
      const goal = [
        `대표님이 홈 화면 "바로 지시"로 CEO Office 시스템 ${isCode ? '수정' : '점검·확인'}을 요청하셨습니다.`,
        '',
        `## 대표님 원문`,
        text,
        '',
        '## 처리 원칙',
        '- 표면 문구·명칭만 대충 바꾸지 말고, 실제 실행 설정(PC 감시기·서버 로직·라이브 상태)과 UI 문구를 함께 확인하세요.',
        isCode
          ? devRoute.route === 'design_first'
            ? '- 위험·구조 변경 건으로 분류됐습니다. 먼저 설계서만 제출해 대표님 확인을 받은 뒤 구현을 진행하세요.'
            : '- 코드 수정이 필요하면 최신 origin/main 기준 PR을 열어 테스트 통과 후 제출하세요.'
          : '- 먼저 실제 원인과 현재 상태를 사실 기준으로 확인해 보고하고, 코드 수정이 필요하면 바로 PR까지 연결하세요.'
      ].join('\n');
      const { request, created } = createOutsourcingRequest(db, {
        kind: isCode ? 'code' : 'task',
        worker: isCode ? devRoute.worker : 'aside',
        pinnedWorker: isCode ? devRoute.pinnedWorker : 'aside',
        codeWorkflow: isCode ? devRoute.codeWorkflow : '',
        ...(isCode && devRoute.deliverable ? { deliverable: devRoute.deliverable } : {}),
        missionId: hubMission?.id || '',
        repo: 'alpinu83/ai-ceo-hub',
        branch: 'main',
        siteUrl: 'https://ai-ceo-hub.onrender.com',
        title,
        goal,
        reason: isCode
          ? `대표님 바로 지시 → 개발 지침(${devRoute.caseLabel} · ${devRoute.routeLabel})`
          : '대표님 바로 지시 → 개발팀(Aside 실측·점검) 직행',
        createdBy: 'CEO'
      });
      if (isCode) request.devCase = devRoute.kase;
      if (created) notifyOutsourceCreated(db, request);
      const routeSummary = isCode ? devRoute.routeLabel : 'Aside 점검·실측';
      appendLog(db, '바로 지시', `개발팀 직행(${request.id}, ${routeSummary}): ${text.slice(0, 120)}`, 'info');
      saveDb(db);
      await flushCloudBackup(db);
      return {
        mode: 'system_dev',
        outsourceId: request.id,
        missionId: hubMission?.id || '',
        note: `고정 지침에 넣지 않고 개발 지침(${routeSummary})에 따라 원문 그대로 전달했습니다.`
      };
    }
    if (!mission) {
      mission = resolveQuickOrderMission(db, text);
    }
  }

  const tasks = mission ? db.tasks.filter((t) => t.missionId === mission.id) : [];
  const rejected = mission
    ? db.approvals
        .filter((a) => a.missionId === mission.id && a.status === 'rejected' && a.taskId)
        .sort((a, b) => String(b.decidedAt || '').localeCompare(String(a.decidedAt || '')))
    : [];
  const repoLinked = Boolean(mission && getMissionRepoCfg(db.settings, mission));

  const cls = await classifyChatDirective({
    text,
    mission,
    tasks,
    agents: db.agents,
    settings: db.settings,
    rejectedTitles: rejected.slice(0, 3).map((a) => a.title),
    repoLinked,
    planningRoster: buildPlanningRoster(db),
    assignmentRules: ASSIGNMENT_RULES
  });
  if (cls.kind !== 'directive') {
    if (quickOrder) {
      return {
        mode: 'question',
        missionId: mission?.id || '',
        note: '실행 지시가 아닌 확인·질문으로 판단해 고정 지침이나 새 작업을 만들지 않았습니다.'
      };
    }
    return { mode: 'question', note: '' };
  }
  if (Array.isArray(cls.tasks) && cls.tasks.length && mission) {
    const before = cls.tasks.length;
    cls.tasks = cls.tasks.filter((t) => !findScopeViolations(mission, `${t.title} ${t.description || ''}`).length && !isForbiddenCodeTask(mission, t));
    if (cls.tasks.length < before) appendLog(db, '총괄 팀장', `회의실 지시 중 업무 범위 밖·코드 금지 단계 작업 ${before - cls.tasks.length}건 제외`, 'info');
  }
  if (Array.isArray(cls.tasks) && cls.tasks.length) {
    const rb = rebalanceAssignments(db, cls.tasks);
    cls.tasks = rb.tasks;
    if (rb.changes.length) appendLog(db, '총괄 팀장', `회의실 지시 배정 보정: ${rb.changes.join(' / ')}`.slice(0, 600), 'info');
  }

  // 바로 지시(전체 시스템)인데 특정 프로젝트도 매칭되지 않은 경우: 상시 지침일 때만 고정, 아니면 개발팀/확인 안내
  if (!mission && quickOrder) {
    if (isStandingOrder(text)) {
      appendLog(db, '바로 지시', `전체 시스템 고정 지침 반영: ${text.slice(0, 140)}`, 'info');
      saveDb(db);
      return {
        mode: 'policy',
        note: '전체 시스템 고정 지침(회사 기억)에 반영했습니다 (별도 업무 미생성).'
      };
    }
    return createQuickOrderProject(text);
  }

  // No project selected (일반 회의실/텔레그램 전체 채널): new work item, decomposed and auto-run
  if (!mission) {
    const created = await createMissionInDb({ directive: text, domain: 'business' });
    return {
      mode: 'project_task',
      note: `새 업무 "${created.mission.title}"로 등록해 ${created.tasks.length}개 작업으로 나눠 배정하고 자동 실행을 시작했습니다.`,
      missionId: created.mission.id,
      taskIds: created.tasks.map((t) => t.id)
    };
  }

  const fresh = loadDb();
  const m = fresh.missions.find((x) => x.id === mission.id);
  const agentMap = Object.fromEntries(fresh.agents.map((a) => [a.id, a]));
  const fallbackWorker = fresh.agents.find((a) => a.active && a.tier !== 'lead') || fresh.agents[0];
  const now = new Date().toISOString();
  const phase = Number(m.phase) || 1;
  const parts = [];
  const taskIds = [];

  // 1회성 점검·작업 요청은 고정 지침에 넣지 않고, 상시/반복 지침(isStandingOrder)일 때만 프로젝트 고정 지침 저장
  if (quickOrder && isStandingOrder(text)) {
    rememberFact(fresh, { kind: 'directive', missionId: m.id, pinned: true, text: `대표님 바로 지시: ${text}`, source: 'quick_order' });
  }

  if (cls.reopenRejected && rejected[0]) {
    const t = fresh.tasks.find((x) => x.id === rejected[0].taskId);
    if (t) {
      const ag = agentMap[t.assigneeId];
      t.status = ag?.connectionMode === 'bridge' ? 'awaiting_bridge' : 'queued';
      t.description = `${t.description}\n[CEO 회의실 지시] ${text}`;
      addLeadNote(t, 'ceo', `대표님 회의실 지시: ${text}`);
      t.updatedAt = now;
      delete t.codeBundleId;
      if (ag) t.dispatchPrompt = buildDispatchPrompt(ag, t, m);
      taskIds.push(t.id);
      parts.push(`반려됐던 "${t.title}" 재작업 시작(@${ag?.name || '담당'})`);
    }
  }

  const existingTitles = new Set(
    fresh.tasks.filter((t) => t.missionId === m.id && t.status !== 'completed' && t.status !== 'rejected').map((t) => t.title)
  );
  for (const spec of cls.tasks || []) {
    if (!spec?.title || existingTitles.has(spec.title)) continue;
    let assigneeId = spec.assigneeId;
    if (spec.isCodeChange && repoLinked && agentMap.agent_it_dev?.active) assigneeId = 'agent_it_dev';
    const picked = agentMap[assigneeId];
    const ag = picked && picked.tier !== 'lead' ? picked : fallbackWorker;
    const desc = `${spec.description || spec.title}\n[CEO ${quickOrder ? '바로 지시' : '회의실'} 원문] ${text}`;
    const task = {
      id: uid('tsk'),
      missionId: m.id,
      phase,
      title: spec.title,
      description: desc,
      assigneeId: ag.id,
      domain: spec.isCodeChange ? 'it_ops' : m.domain,
      status: ag.connectionMode === 'bridge' ? 'awaiting_bridge' : 'queued',
      requiresApproval: MAJOR_DECISION_RE.test(`${spec.title} ${spec.description}`),
      estimatedCostKRW: 0,
      dispatchPrompt: '',
      output: '',
      executionModeUsed: '',
      source: quickOrder ? 'quick_order' : 'meeting_room',
      createdAt: now,
      updatedAt: now
    };
    task.dispatchPrompt = buildDispatchPrompt(ag, task, m);
    fresh.tasks.unshift(task);
    existingTitles.add(task.title);
    taskIds.push(task.id);
    parts.push(`"${m.title}"에 작업 "${task.title}"(@${ag.name}) 바로 추가${spec.isCodeChange && repoLinked ? ' → 코드 PR 결재 연계' : ''}`);
  }

  if (!taskIds.length) {
    if (quickOrder && isStandingOrder(text)) {
      saveDb(fresh);
      await flushCloudBackup(fresh);
      return { mode: 'policy', note: `"${m.title}" 고정 지침에 바로 반영했습니다 (별도 업무 미생성).`, missionId: m.id };
    }
    return { mode: 'question', note: '', missionId: m.id };
  }
  m.status = 'in_progress';
  appendLog(fresh, quickOrder ? '바로 지시 개입' : '회의실 지시 반영', `${m.title}: ${parts.join(' / ')}`, 'info');
  saveDb(fresh);
  await flushCloudBackup(fresh);
  return {
    mode: 'project_task',
    note: `${parts.join(' / ')} — 바로 개입해 자동 실행을 시작했습니다.`,
    missionId: m.id,
    startMissionId: m.id,
    taskIds
  };
}
