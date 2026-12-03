// routes/agent-inbox.js: server.js에서 분리 (HTTP 라우트)
import { buildCompanyContext } from '../lead-engine.js';
import { loadDb, recordAgentHeartbeat, saveDb } from '../store.js';
import { renderSkills, selectSkills } from '../skills.js';
import { checkInboxToken, handleAgentInboxReply, resolveInboxAgent } from '../hub/agent-inbox.js';
import { buildAgentRecentFeedback, taskFeedbackSummary } from '../hub/deliverables.js';
import { shortsContextForTasks, withShortsCandidates } from '../hub/lead-ops.js';
import { botCanActOnTask, clipBotText } from '../mcp.js';


export function registerAgentInboxRoutes(app) {
  app.get('/api/agent-inbox/:agentKey', (c) => {
    const db = loadDb();
    if (!checkInboxToken(c, db)) {
      return c.json({ error: '유효한 토큰이 필요합니다. (?token=<mcpToken> 또는 Authorization: Bearer <mcpToken>)' }, 401);
    }
    const agent = resolveInboxAgent(db, c.req.param('agentKey'));
    if (!agent) {
      return c.json({ error: `알 수 없는 에이전트입니다: ${c.req.param('agentKey')} (예: pickle, cue, vooy)` }, 404);
    }

    const isDryRun = c.req.query('dryRun') === '1' || c.req.query('test') === '1';
    if (!isDryRun) {
      recordAgentHeartbeat(db, agent.id, 'GET inbox');
      saveDb(db);
    }

    const parsedUrl = new URL(c.req.url);
    const proto = c.req.header('x-forwarded-proto') || parsedUrl.protocol.replace(':', '');
    const origin = `${proto}://${parsedUrl.host}`;
    const token = db.settings?.mcpToken || '';
    const missionTitleById = Object.fromEntries((db.missions || []).map((m) => [m.id, m.title]));
    const pendingTasks = db.tasks
      .filter((t) => t.assigneeId === agent.id && t.status !== 'completed' && t.status !== 'rejected')
      .map((t) => {
        const fb = taskFeedbackSummary(db, t);
        // 12/3 대역폭: 제출 후 팀장 검수·CEO 결재를 기다리는 업무는 지시서를 다시 보내지 않고 설명도 앞부분만 (MCP list_my_tasks와 같은 규칙)
        // 필드는 남기고 값만 비움(봇 호환). 보완 요청이 오면 revise_and_resubmit으로 바뀌어 지시서가 다시 붙음
        const open = botCanActOnTask(t, fb);
        return {
          id: t.id,
          missionId: t.missionId,
          missionTitle: missionTitleById[t.missionId] || '',
          title: t.title,
          description: open ? t.description : clipBotText(t.description),
          status: t.status,
          requiresApproval: t.requiresApproval,
          estimatedCostKRW: t.estimatedCostKRW,
          // 쇼츠 프로젝트 업무는 지시서에 최신 뉴스 후보(RSS 링크)가 빠져 있으면 응답에 덧붙임
          dispatchPrompt: open ? withShortsCandidates(db, t) : '',
          ...(open ? {} : { dispatchPromptOmitted: true }),
          needsRevision: fb.needsRevision,
          revisionRound: fb.revisionRound,
          actionRequired: fb.actionRequired,
          actionLabel: fb.actionLabel,
          ceoFeedback: fb.ceoFeedback,
          leadFeedback: fb.leadFeedback,
          leadVerdict: fb.leadVerdict,
          acceptedWithGaps: fb.acceptedWithGaps,
          botReport: fb.botReport,
          leadNotes: fb.leadNotes,
          lastDecision: fb.lastDecision
        };
      });

    // 지금 손댈 수 있는 업무 (지시서·스킬 가이드·쇼츠 후보는 이 업무 기준)
    const actionableTasks = pendingTasks.filter((t) => !t.dispatchPromptOmitted);
    // 회사 맥락 + (손댈 수 있는 쇼츠 업무가 있으면) 최신 쇼츠 뉴스 후보 목록
    const companyContext = [buildCompanyContext(db, pendingTasks[0]?.missionId || '', { compact: true }), shortsContextForTasks(db, actionableTasks)]
      .filter(Boolean)
      .join('\n\n');

    const revisionNeededCount = pendingTasks.filter((t) => t.actionRequired === 'revise_and_resubmit').length;
    const newCount = pendingTasks.filter((t) => t.actionRequired === 'submit_result').length;
    const waitingReviewCount = pendingTasks.filter((t) => ['wait_for_lead_review', 'wait_for_ceo_approval'].includes(t.actionRequired)).length;
    const actionableCount = revisionNeededCount + newCount;
    const inboxHeadline =
      revisionNeededCount > 0
        ? `⚠️ 지금 바로 처리할 업무 ${actionableCount}건 (팀장 보완 재제출 필요 ${revisionNeededCount}건 · 신규 ${newCount}건 · 검수/결재 대기 ${waitingReviewCount}건) — 보완 요청 업무는 검수 대기가 아니라 수정 후 바로 재제출해야 합니다!`
        : newCount > 0
          ? `📌 지금 바로 처리할 신규 업무 ${newCount}건 (검수/결재 대기 ${waitingReviewCount}건)`
          : waitingReviewCount > 0
            ? `⏳ 현재 신규·보완 요청 없음 (팀장 검수/결재 대기 ${waitingReviewCount}건 — 중복 제출 금지)`
            : '현재 새로 처리할 업무가 없습니다.';
    const inboxSummary = {
      totalPending: pendingTasks.length,
      actionableCount,
      newCount,
      revisionNeededCount,
      waitingReviewCount,
      headline: inboxHeadline
    };

    const recentFeedback = buildAgentRecentFeedback(db, agent.id, 12);
    const ceoFeedbackItems = recentFeedback.filter((f) => f.source !== 'lead_review');
    const leadFeedbackItems = recentFeedback.filter((f) => f.source === 'lead_review');

    const recentMeetingRoom = (db.messages || []).slice(-15).map((m) => ({
      sender: m.senderName,
      role: m.senderRole,
      missionId: m.missionId || '',
      text: m.text,
      timestamp: m.timestamp
    }));

    const replyUrl = `${origin}/api/agent-inbox/${encodeURIComponent(c.req.param('agentKey'))}/reply?token=${encodeURIComponent(token)}`;
    const connInfo = db.agentConnections?.[agent.id] || null;
    const externalBotConnected = Boolean(connInfo?.lastSeenAt);

    if (c.req.query('format') === 'text') {
      const lines = [
        `[${db.settings.companyName}] ${agent.name} 전용 업무·회의실 수신함`,
        `CEO: ${db.settings.ceoName || '대표님'}`,
        `상태 요약: ${inboxHeadline}`,
        '',
        '=== CEO 전역 지침 · 회사 기억 (항상 적용) ===',
        companyContext,
        '',
        `=== 나에게 배정된 대기 업무 (${pendingTasks.length}건) ===`,
        ...(pendingTasks.length
          ? pendingTasks.map(
              (t, i) =>
                `${i + 1}. [${t.id}] (${t.missionTitle || t.missionId}) ${t.title} [상태: ${t.status} · ${t.actionLabel}]\n   설명: ${t.description}${t.leadFeedback ? `\n   팀장 피드백·답장: ${t.leadFeedback}` : ''}${t.ceoFeedback ? `\n   CEO 피드백·수정 지시: ${t.ceoFeedback}` : ''}\n   승인 필요: ${t.requiresApproval ? '예(확정·결제 전 정지)' : '아니오'}`
            )
          : ['현재 새로 배정된 업무가 없습니다.']),
        ...(leadFeedbackItems.length
          ? [
              '',
              `=== 최근 팀장 검수·피드백 답장 (한계 반영·보완 요청·이관·통과, ${leadFeedbackItems.length}건) ===`,
              ...leadFeedbackItems.map((f) => `- [${f.taskId}] ${f.title} → ${f.decisionLabel}: ${f.reason}`)
            ]
          : []),
        ...(ceoFeedbackItems.length
          ? [
              '',
              `=== 최근 CEO 결재 피드백 (반려·수정 지시·승인, ${ceoFeedbackItems.length}건) ===`,
              ...ceoFeedbackItems.map((f) => `- [${f.taskId || f.approvalId}] ${f.title} → ${f.decisionLabel}: ${f.reason}`)
            ]
          : []),
        '',
        `=== 최근 #전사-회의실 대화 (최근 ${recentMeetingRoom.length}건) ===`,
        ...recentMeetingRoom.map((m) => `- ${m.sender}: ${m.text}`),
        '',
        `=== 답변/결과 제출 방법 (POST JSON) ===`,
        `URL: ${replyUrl}`,
        `규칙 1: 업무 결과를 제출할 때는 반드시 정확한 taskId와 missionId를 함께 보내세요. 일반 회의실 보고·정정 메시지는 taskId·deliverable 없이 message와 missionId만 보내세요.`,
        `규칙 2(보완 재제출 vs 검수 대기 구분): '팀장 보완 요청 도착(revise_and_resubmit)'으로 표시된 업무는 이미 제출했던 taskId라도 검수 대기가 아니라 반려·수정 지시가 온 상태이므로 반드시 leadFeedback을 반영해 수정 재제출하세요. '팀장 검수 대기 중(wait_for_lead_review)' 상태만 중복 제출하지 말고 기다리세요.`,
        `규칙 3(도구 한계·양방향 피드백): 영상 재생·자막 불가·로그인 차단 등 도구 제약으로 일부 항목을 끝낼 수 없을 때는 추정하지 말고 '미확인'으로 남긴 뒤 limitations/blockers/questions 배열에 사유를 적어 그대로 제출하세요. 팀장이 이를 검토해 recentFeedback과 회의실로 직접 답장(한계 반영 통과·우회 기준·타 팀원 이관)을 남깁니다. 대표님께 따로 전달을 부탁하지 마세요.`,
        `규칙 4: 작업을 시작하거나 재제출하기 전에 반드시 위 '최근 팀장 검수·피드백 답장'과 '최근 CEO 결재 피드백'을 먼저 확인하세요.`,
        `Body: {"message":"회의실 보고 내용","missionId":"프로젝트ID","taskId":"업무ID","deliverable":"상세 결과","limitations":["도구 제약으로 미확인 처리한 항목과 사유"],"blockers":[],"questions":[],"requestApproval":false,"estimatedCostKRW":0}`
      ];
      return c.text(lines.join('\n'));
    }

    return c.json({
      ok: true,
      serverInboxReady: true,
      externalBotConnected,
      lastExternalSeenAt: connInfo?.lastSeenAt || null,
      statusNote: externalBotConnected
        ? `실제 봇 팀원(${agent.name})의 접속 기록이 있습니다.`
        : `우리 서버의 ${agent.name} 수신함 주소는 정상 열려있지만, 실제 봇 팀원(${agent.name})은 아직 접속한 기록이 없습니다.`,
      inboxSummary,
      company: db.settings.companyName,
      ceoName: db.settings.ceoName || '대표님',
      agent: { id: agent.id, name: agent.name, roleTitle: agent.roleTitle },
      globalDirectives: db.settings.globalDirectives || '',
      companyContext,
      // 봇 팀원도 내부 AI와 같은 스킬(절차·점검표)을 따르도록 업무별 가이드 제공
      skillGuides: actionableTasks.slice(0, 5).map((t) => ({
        taskId: t.id,
        guide: renderSkills(selectSkills({ agent, task: t, purpose: 'task', settings: db.settings }), { compact: true })
      })),
      myPendingTasks: pendingTasks,
      recentFeedback,
      recentMeetingRoom,
      howToReply: {
        method: 'POST',
        url: replyUrl,
        contentType: 'application/json',
        rules: [
          '업무 결과 제출 시 반드시 정확한 taskId와 missionId를 함께 보내세요 (대기 업무가 2건 이상이면 taskId 없이 제출 시 자동 연결되지 않습니다).',
          '일반 회의실 보충 보고·정정 메시지는 taskId와 deliverable을 생략하고 message와 missionId만 보내세요.',
          'actionRequired가 "revise_and_resubmit"(needsRevision: true)인 업무는 검수 대기가 아니라 팀장이 보완 요청을 보낸 상태이므로, 이미 제출했던 taskId라도 leadFeedback을 반영해 수정 후 다시 제출하세요. actionRequired가 "wait_for_lead_review" 또는 "wait_for_ceo_approval"일 때만 중복 제출하지 말고 기다리세요.',
          '도구 제약(영상 재생·자막 불가, 로그인 차단 등)으로 지시의 일부를 완수하지 못할 때는 추정하지 말고 "미확인"으로 남긴 뒤 limitations/blockers/questions 배열에 구체적 사유와 질문을 적어 그대로 제출하세요. 팀장이 직접 검토해 recentFeedback과 회의실로 답장(한계 인정 통과·우회 기준·타 팀원 이관)을 남기므로 대표님께 중계를 요청할 필요가 없습니다.',
          '업무를 시작하거나 재시도하기 전에 반드시 recentFeedback을 확인해 팀장의 이전 답장(통과·이관 종료·우회 재작업)을 반영하세요.'
        ],
        exampleBody: {
          message: '조사 결과를 보고합니다.',
          missionId: pendingTasks[0]?.missionId || '',
          taskId: pendingTasks[0]?.id || '',
          deliverable: '상세 결과 내용',
          limitations: ['영상 재생·자막 확인 불가로 훅 문구는 추정하지 않고 미확인으로 표기'],
          blockers: [],
          questions: [],
          requestApproval: false,
          approvalTitle: '예약/실행 승인 요청',
          estimatedCostKRW: 0
        }
      }
    });
  });

  app.post('/api/agent-inbox/:agentKey/reply', handleAgentInboxReply);

  app.post('/api/agent-inbox/:agentKey', handleAgentInboxReply);
}
