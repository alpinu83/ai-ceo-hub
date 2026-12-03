import { timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { loadDb, saveDb, flushCloudBackup, appendLog, recordAgentHeartbeat, uid } from './store.js';
import { notifyWebhook } from './orchestrator.js';
import { sendTelegramApprovalCard, sendTelegramReport } from './telegram.js';
import { sendWebPushNotification } from './push.js';
import { buildCompanyContext } from './lead-engine.js';
import { buildAgentRecentFeedback, enrichApprovalDeliverables, taskFeedbackSummary } from './hub/deliverables.js';
import { LEAD_WORKERS, buildLeadPacket, claimLeadJob, leadDeskStatus, listLeadJobs, submitLeadJob, summarizeLeadJob, touchLeadWorker } from './lead-desk.js';
import { createOutsourcingRequest, listRequests, summarizeRequest, claimRequest, findRequest, buildPacket, submitResult, requestCeoAction, resolveTarget, describeRouting, passRequest } from './outsourcing.js';
import { getGithubRepoConfig } from './it-devops.js';

export const MCP_TOOL_CATALOG = [
  {
    name: 'get_company_brief',
    description: '현재 CEO Office의 활성 미션, 조직도 및 대기 중인 결재 수를 조회합니다.'
  },
  {
    name: 'list_my_tasks',
    description: '특정 AI 에이전트(agent_muse, agent_cue, agent_claude 등)에게 배정된 업무와 맞춤 지시서를 조회합니다.'
  },
  {
    name: 'submit_task_result',
    description: '배정받은 업무의 결과물을 CEO Hub에 보고하고, 필요 시 자동으로 CEO 결재함에 상신합니다.'
  },
  {
    name: 'request_ceo_approval',
    description: '결제, 예약 확정, 외부 발송 등 중요 의사결정에 대해 즉시 CEO 결재 안건을 상신합니다.'
  },
  { name: 'list_outsourcing_requests', description: '외부 AI 협업·자문 요청 목록 조회 (Antigravity·Aside·Gemini 앱용)' },
  { name: 'claim_outsourcing_request', description: '협업 요청을 잡고 요청서 전문 받기' },
  { name: 'get_outsourcing_request', description: '협업 요청서 전문 조회' },
  { name: 'submit_outsourcing_result', description: '협업 결과 문서·PR 제출' },
  { name: 'request_ceo_action', description: '로그인 등 대표님 개입이 필요할 때 멈추고 알림' },
  { name: 'pass_outsourcing_request', description: '내가 못 하는 협업을 다른 작업자에게 넘기기' },
  { name: 'request_aside_review', description: '대표님 지시 시 열려 있는 GitHub PR을 사내 개발팀 Aside 검수 큐로 바로 넘기기' },
  { name: 'request_aside_task', description: '대표님 지시 시 코드 구현·로그인 브라우저 작업·설계·리서치 요청을 사내 개발팀 Aside 작업 큐로 바로 넘기기' },
  { name: 'list_lead_jobs', description: '팀장 업무함: 대기 중인 팀장 판단(검수·작전 계획) 목록' },
  { name: 'claim_lead_job', description: '팀장 판단 요청을 잡고 판단 자료·답안 형식 받기' },
  { name: 'submit_lead_job', description: '팀장 판단 결과(JSON) 제출' }
];

/**
 * Create a fresh official @modelcontextprotocol/sdk McpServer instance
 * with all CEO Office governance & delegation tools registered via Zod schemas.
 */
/**
 * request_aside_review·request_aside_task가 연결할 프로젝트(미션) 찾기.
 * 저장소가 일치하는 미션 → (ai-ceo-hub면) 제목에 'CEO Office'가 있는 미션 → 없으면 연결하지 않음(missionId '').
 * 무관한 첫 프로젝트(예: 유튜브 쇼츠)로 폴백하면 코드 PR 결재에 그 프로젝트의 성과품·지침이 딸려오므로 폴백하지 않습니다.
 */
export function findRepoMission(db, repo = '') {
  const slug = String(repo || '').trim().toLowerCase();
  if (!slug) return null;
  const missions = db?.missions || [];
  return (
    missions.find((m) => String(m.githubRepo || '').trim().toLowerCase() === slug) ||
    (/(^|\/)ai-ceo-hub$/.test(slug) ? missions.find((m) => /CEO Office/i.test(m.title || '')) : null) ||
    null
  );
}

// 쇼츠 뉴스 후보 첨부 도우미: lead-ops.js는 outsourcing-bridge.js를 거쳐 이 파일을 다시 import하므로
// 정적 import 대신 도구 호출 시점에 불러옴 (부팅 시 순환 import로 taskResultHandler가 초기화 전 접근되는 것 방지)
const loadShortsHelpers = () => import('./hub/lead-ops.js');

// 12/3 대역폭: 봇이 지금 손댈 수 없는 업무(끝난 업무, 제출 후 팀장 검수·CEO 결재 대기)에는 긴 지시서를 다시 보내지 않고 설명도 앞부분만.
// 보완 요청이 오면 actionRequired가 revise_and_resubmit으로 바뀌어 지시서가 다시 붙음. 봇 수신함(routes/agent-inbox.js)도 같은 규칙.
const BOT_WAIT_ACTIONS = new Set(['wait_for_lead_review', 'wait_for_ceo_approval']);
const BOT_CLOSED_STATUSES = new Set(['completed', 'rejected', 'cancelled', 'failed']);
export function botCanActOnTask(task, fb) {
  return Boolean(task) && !BOT_CLOSED_STATUSES.has(task.status) && !BOT_WAIT_ACTIONS.has(fb?.actionRequired);
}
export function clipBotText(s, n = 300) {
  return typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s;
}

// ---- /api/mcp 응답 gzip (12/3 대역폭) ----
// /api/mcp는 server.js의 원시 Node 핸들러가 처리해 Hono compress() 밖에 있으므로 여기서 JSON 응답만 압축.
// SDK(@hono/node-server)는 writeHead(상태, 헤더) → write(본문 조각) → end() 순서로 쓰므로, JSON이면 헤더를 미뤄 두고
// 본문을 모은 뒤 end에서 한 번에 압축. SSE(text/event-stream)·1KB 미만·이미 인코딩된 응답·gzip 미지원 클라이언트는 그대로.
// 대역폭 계측(meterNodeResponse)이 먼저 감싼 write/end 위에 얹으므로 계측은 압축 후 바이트를 셈.
export const MCP_GZIP_MIN_BYTES = 1024;
export function acceptsGzip(header = '') {
  for (const part of String(header || '').split(',')) {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    if (name !== 'gzip' && name !== '*') continue;
    const q = params.find((p) => p.startsWith('q='));
    if (!q || Number(q.slice(2)) > 0) return true;
  }
  return false;
}
const toBuf = (c, enc) =>
  Buffer.isBuffer(c) ? c : typeof c === 'string' ? Buffer.from(c, enc || 'utf8') : ArrayBuffer.isView(c) ? Buffer.from(c.buffer, c.byteOffset, c.byteLength) : Buffer.from(String(c ?? ''));
export function gzipMcpJsonResponse(req, res) {
  if (!res || !acceptsGzip(req?.headers?.['accept-encoding'])) return;
  const realWriteHead = res.writeHead;
  const realWrite = res.write;
  const realEnd = res.end;
  const realFlushHeaders = res.flushHeaders;
  let head = null; // 미뤄 둔 writeHead 인자
  let buffering = true;
  let chunks = []; // [조각, 인코딩]
  const headHeaders = () => {
    if (!head) return null;
    const h = typeof head[1] === 'string' ? head[2] : head[1];
    return h && typeof h === 'object' ? h : null;
  };
  const headerOf = (name) => {
    const h = headHeaders();
    if (h && !Array.isArray(h)) for (const k of Object.keys(h)) if (k.toLowerCase() === name) return h[k];
    return res.getHeader(name);
  };
  const isJson = () => {
    if (Array.isArray(headHeaders())) return false; // 원시 헤더 배열 형식은 손대지 않음
    const ct = String(headerOf('content-type') || '');
    return /application\/json/i.test(ct) && !/event-stream/i.test(ct);
  };
  const flushHead = () => {
    if (!head) return;
    const a = head;
    head = null;
    realWriteHead.apply(res, a);
  };
  const passThrough = () => {
    if (!buffering) return;
    buffering = false;
    flushHead();
    const pending = chunks;
    chunks = [];
    for (const [c, e] of pending) realWrite.call(res, c, e);
  };
  res.writeHead = function writeHead(...args) {
    if (!buffering) return realWriteHead.apply(res, args);
    if (head) chunks = []; // 보내기 전 응답을 다른 응답(오류 등)으로 바꾸면 앞서 모은 본문은 버림
    head = args;
    if (!isJson()) passThrough();
    return res;
  };
  res.flushHeaders = function flushHeaders(...args) {
    passThrough();
    return realFlushHeaders ? realFlushHeaders.apply(res, args) : undefined;
  };
  res.write = function write(chunk, encoding, cb) {
    if (buffering && !isJson()) passThrough();
    if (!buffering) return realWrite.call(res, chunk, encoding, cb);
    chunks.push([chunk, typeof encoding === 'string' ? encoding : undefined]);
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') process.nextTick(done);
    return true;
  };
  res.end = function end(chunk, encoding, cb) {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (!buffering) return realEnd.call(res, chunk, encoding, cb);
    buffering = false;
    const pending = chunks;
    chunks = [];
    const status = head ? Number(head[0]) : res.statusCode;
    let gz = null;
    if (isJson() && !headerOf('content-encoding') && status >= 200 && status !== 204 && status !== 304) {
      try {
        const body = Buffer.concat([...pending, ...(chunk === undefined || chunk === null ? [] : [[chunk, encoding]])].map(([c, e]) => toBuf(c, e)));
        if (body.length >= MCP_GZIP_MIN_BYTES) gz = gzipSync(body);
      } catch {
        gz = null;
      }
    }
    if (!gz) {
      // 압축하지 않음: 받은 그대로 내보냄
      flushHead();
      for (const [c, e] of pending) realWrite.call(res, c, e);
      return realEnd.call(res, chunk, encoding, cb);
    }
    const vary = (prev) => {
      const p = String(prev || '').trim();
      return !p ? 'Accept-Encoding' : /accept-encoding|\*/i.test(p) ? p : `${p}, Accept-Encoding`;
    };
    res.removeHeader('content-length');
    if (head) {
      const h = { ...(headHeaders() || {}) };
      let prevVary = res.getHeader('vary');
      for (const k of Object.keys(h)) {
        const lk = k.toLowerCase();
        if (lk === 'content-length' || lk === 'content-encoding') delete h[k];
        else if (lk === 'vary') {
          prevVary = h[k];
          delete h[k];
        }
      }
      h['content-encoding'] = 'gzip';
      h['content-length'] = gz.length;
      h.vary = vary(prevVary);
      head = typeof head[1] === 'string' ? [head[0], head[1], h] : [head[0], h];
      flushHead();
    } else {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', gz.length);
      res.setHeader('Vary', vary(res.getHeader('vary')));
    }
    return realEnd.call(res, gz, cb);
  };
}

// 서버의 업무 처리 엔진(팀장 검수·결과물 등록)으로 결과를 넘기는 훅
let taskResultHandler = null;
/** MCP 결과 제출 차단 사유 (없으면 ''): 넘어간 업무 → 안내, 남의 업무 → 거절 */
export function mcpSubmissionBlock(task, submitter) {
  if (!task || !submitter || task.assigneeId === submitter) return '';
  if ((task.supersededAssignees || []).includes(submitter)) {
    return `이 업무(${task.id})는 다른 팀원에게 넘어가 결과를 받지 않습니다. list_my_tasks로 다음 업무를 확인해 주세요.`;
  }
  return `이 업무(${task.id})는 ${submitter}에게 배정된 업무가 아닙니다.`;
}

/**
 * MCP 접속 기록: 에이전트 ID가 있으면 그 이름으로, 없으면 'mcp:anonymous'에 따로 남김.
 * 'mcp:anonymous'는 봇 접속(배정·연결 판단)에 쓰지 않고, 이름 없이 들어온 조회가 있었는지 확인하는 용도.
 */
export function recordMcpHeartbeat(db, agentId, action) {
  const id = String(agentId || '').trim();
  if (id) recordAgentHeartbeat(db, id, action);
  else recordAgentHeartbeat(db, 'mcp:anonymous', `${action} (agent_id 없음)`);
}

export function setTaskResultHandler(fn) {
  taskResultHandler = typeof fn === 'function' ? fn : null;
}

export function createCeoMcpServer() {
  const server = new McpServer({
    name: 'ai-ceo-hub-mcp',
    version: '2.0.0'
  });

  server.tool(
    'get_company_brief',
    '현재 CEO Office의 활성 미션, 조직도 및 대기 중인 결재 수를 조회합니다. 봇 팀원은 agent_id(예: agent_muse)를 넣어야 접속 기록이 본인 이름으로 남습니다.',
    {
      agent_id: z.string().optional().describe('조회하는 에이전트 ID (예: agent_muse). 넣지 않으면 이름 없는 MCP 접속으로만 기록')
    },
    async ({ agent_id = '' } = {}) => {
      const db = loadDb();
      // 12/3: 예전에는 누가 호출하든 Meta Muse 접속으로 기록해, 다른 MCP 호출이 Muse 접속처럼 보이고
      // Muse 본인의 업무 조회 여부를 판단할 수 없었음 → 호출자 ID가 있을 때만 그 이름으로 기록
      recordMcpHeartbeat(db, agent_id, 'MCP brief');
      saveDb(db);
      const { shortsContextForTasks } = await loadShortsHelpers();
      const openTasks = db.tasks.filter((t) => t.status !== 'completed' && t.status !== 'rejected');
      const activeMissions = db.missions.filter((m) => m.status !== 'completed');
      const pendingApprovals = db.approvals.filter((a) => a.status === 'pending').length;
      const data = {
        companyName: db.settings.companyName,
        ceoName: db.settings.ceoName,
        defaultCostPolicy: db.settings.defaultCostPolicy,
        // 모든 에이전트 팀원(Claude·Muse·Cue)도 내부 AI와 같은 CEO 전역 지침·회사 기억을 따르도록 공유
        globalDirectives: db.settings.globalDirectives || '',
        // 진행 중인 쇼츠 업무가 있으면 최신 쇼츠 뉴스 후보 목록도 함께
        companyContext: [buildCompanyContext(db, '', { compact: true }), shortsContextForTasks(db, openTasks)].filter(Boolean).join('\n\n'),
        pendingApprovals,
        activeMissions: activeMissions.map((m) => ({
          id: m.id,
          title: m.title,
          directive: m.directive,
          status: m.status,
          leadPlanSummary: m.leadPlanSummary
        })),
        agents: db.agents
          .filter((a) => a.active)
          .map((a) => ({
            id: a.id,
            name: a.name,
            roleTitle: a.roleTitle,
            connectionMode: a.connectionMode,
            costTier: a.costTier
          }))
      };
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  server.tool(
    'list_my_tasks',
    '특정 AI 에이전트에게 배정된 업무 목록과 지시서를 조회합니다.',
    {
      agent_id: z.string().optional().describe('에이전트 ID (예: agent_muse, agent_cue, agent_claude). 꼭 넣으세요: 없으면 모든 팀원의 업무가 섞여 오고 접속 기록도 본인 이름으로 남지 않습니다'),
      include_completed: z.boolean().optional().describe('완료된 업무 포함 여부')
    },
    async ({ agent_id, include_completed = false }) => {
      const db = loadDb();
      // agent_id 없는 조회는 봇 접속(배정 판단용)으로 치지 않고 'mcp:anonymous'에 따로 남김
      // → "봇이 대기열을 안 봤다"와 "봇이 agent_id 없이 봤다"를 구분할 수 있게 (12/3 Muse 판단 오류 재발 방지)
      recordMcpHeartbeat(db, agent_id, 'MCP tasks');
      saveDb(db);
      const tasks = db.tasks.filter((t) => {
        if (agent_id && t.assigneeId !== agent_id) return false;
        if (!include_completed && t.status === 'completed') return false;
        return true;
      });
      const { shortsContextForTasks, withShortsCandidates } = await loadShortsHelpers();
      // 12/3 대역폭: 손댈 수 없는 업무(끝남·검수/결재 대기)는 지시서 생략·설명 앞부분만, 쇼츠 뉴스 후보도 손댈 수 있는 업무 기준
      const rows = tasks.map((t) => {
        const fb = taskFeedbackSummary(db, t);
        return { t, fb, open: botCanActOnTask(t, fb) };
      });
      const shortsNewsCandidates = shortsContextForTasks(
        db,
        rows.filter((r) => r.open).map((r) => r.t)
      );
      const data = {
        count: tasks.length,
        tasks: rows.map(({ t, fb, open }) => {
          return {
            id: t.id,
            missionId: t.missionId,
            assigneeId: t.assigneeId,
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
            rejectionReason: fb.rejectionReason,
            leadFeedback: fb.leadFeedback,
            leadVerdict: fb.leadVerdict,
            acceptedWithGaps: fb.acceptedWithGaps,
            botReport: fb.botReport,
            leadNotes: fb.leadNotes,
            lastDecision: fb.lastDecision
          };
        }),
        ...(agent_id ? { recentFeedback: buildAgentRecentFeedback(db, agent_id, 12) } : {}),
        ...(shortsNewsCandidates ? { shortsNewsCandidates } : {})
      };
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  server.tool(
    'submit_task_result',
    '배정받은 업무의 결과물을 CEO Hub에 보고합니다. 도구 제약으로 일부 항목을 확인하지 못했다면 추정하지 말고 미확인으로 남긴 뒤 limitations/blockers/questions에 사유를 적어 보내세요.',
    {
      task_id: z.string().describe('업무 ID (예: tsk_...)'),
      deliverable: z.string().describe('작업 결과 본문 (마크다운)'),
      limitations: z.array(z.string()).optional().describe('도구 제약으로 확인 불가·미확인 처리한 항목과 사유 목록'),
      blockers: z.array(z.string()).optional().describe('진행을 막는 차단 요인(로그인 필요 등) 목록'),
      questions: z.array(z.string()).optional().describe('팀장에게 확인·피드백이 필요한 질문 목록'),
      requires_ceo_approval: z.boolean().optional().describe('실행 전 CEO 결재 필요 여부'),
      approval_reason: z.string().optional().describe('CEO 결재 요청 사유'),
      estimated_cost_krw: z.number().optional().describe('예상 비용 (원)'),
      agent_id: z.string().optional().describe('보고하는 에이전트 ID (예: agent_muse). 다른 팀원에게 넘어간 업무면 결과를 받지 않음')
    },
    async ({
      agent_id = '',
      task_id,
      deliverable,
      limitations = [],
      blockers = [],
      questions = [],
      requires_ceo_approval = false,
      approval_reason = '',
      estimated_cost_krw
    }) => {
      const db = loadDb();
      const task = db.tasks.find((t) => t.id === task_id);
      if (!task) {
        return {
          isError: true,
          content: [{ type: 'text', text: `업무를 찾을 수 없습니다: ${task_id}` }]
        };
      }
      // v3: 다른 팀원에게 넘어간 업무의 늦은 결과는 받지 않음 (같은 일 두 번 처리 방지)
      const submitter = String(agent_id || '').trim();
      if (submitter) {
        recordAgentHeartbeat(db, submitter, 'MCP submit');
        const sup = mcpSubmissionBlock(task, submitter);
        if (sup) {
          saveDb(db);
          return { isError: true, content: [{ type: 'text', text: sup }] };
        }
      }
      const agent = db.agents.find((a) => a.id === task.assigneeId);
      const now = new Date().toISOString();

      task.output = deliverable;
      task.executionModeUsed = 'mcp_sdk_live';
      task.updatedAt = now;
      if (typeof estimated_cost_krw === 'number') {
        task.estimatedCostKRW = estimated_cost_krw;
      }

      const cleanList = (arr) => (Array.isArray(arr) ? arr.map((x) => String(x || '').trim().slice(0, 280)).filter(Boolean).slice(0, 8) : []);
      const lims = cleanList(limitations);
      const blks = cleanList(blockers);
      const qs = cleanList(questions);
      if (lims.length || blks.length || qs.length) {
        task.botReport = {
          agentId: agent?.id || task.assigneeId || '',
          agentName: agent?.name || task.assigneeId || '',
          limitations: lims,
          blockers: blks,
          questions: qs,
          reportedAt: now
        };
      } else if (task.botReport) {
        delete task.botReport;
      }

      const shouldPause = requires_ceo_approval || task.requiresApproval;
      let approvalId = null;

      if (shouldPause) {
        task.requiresApproval = true;
        if (requires_ceo_approval) task.ceoApprovalRequested = true; // 봇이 명시적으로 대표님 결재 요청
        if (approval_reason) task.pendingApprovalReason = String(approval_reason).trim().slice(0, 320);
      }

      // 모든 업무 결과(결재 필요 포함)는 팀장 검수·재가공을 거침 (통과·재작업·상위 처리 → 필요 시 결재 상신)
      if (taskResultHandler) {
        saveDb(db);
        const handled = await taskResultHandler(task.id, deliverable, 'mcp_sdk_live').catch((err) => ({ status: 'error', error: err.message }));
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: handled.status !== 'error',
                  task_id: task.id,
                  status: handled.status,
                  approval_id: handled.approvalId || null,
                  review: handled.review || null,
                  lead_feedback: handled.leadFeedback || null,
                  note:
                    handled.status === 'review_pending'
                      ? '총괄 팀장이 결과물과 보고된 한계 사항을 검토 중입니다. 다음 list_my_tasks 호출 시 recentFeedback에서 팀장 답장을 확인하세요.'
                      : handled.status === 'queued' || handled.status === 'awaiting_bridge'
                        ? '팀장 검수에서 보완 요청: lead_feedback.botReply 또는 review.feedback을 반영해 다시 제출하세요.'
                        : handled.leadFeedback?.botReply || ''
                }
              )
            }
          ]
        };
      }

      if (shouldPause) {
        task.status = 'awaiting_approval';
        const existing = db.approvals.find((a) => a.taskId === task.id && a.status === 'pending');
        if (!existing) {
          const apr = {
            id: uid('apr'),
            missionId: task.missionId,
            taskId: task.id,
            agentId: task.assigneeId,
            title: `${task.title} (MCP 보고 승인 요청)`,
            category: (task.estimatedCostKRW || 0) > 0 ? '예약 · 결제' : 'MCP 외부 실행 승인',
            riskLevel: (task.estimatedCostKRW || 0) >= 100000 ? 'high' : 'medium',
            estimatedCostKRW: task.estimatedCostKRW || 0,
            depositKRW: 0,
            summary: approval_reason || deliverable.slice(0, 260),
            proposedAction: '승인 시 해당 에이전트의 작업 결과를 확정하고 다음 단계로 진행합니다.',
            status: 'pending',
            ceoNote: '',
            createdAt: now,
            decidedAt: null
          };
          db.approvals.unshift(apr);
          approvalId = apr.id;
          const { deliverable: mcpDeliverable } = enrichApprovalDeliverables(db, apr);
          notifyWebhook(db.settings, 'approval_requested', apr).catch(() => {});
          sendTelegramApprovalCard(db.settings, apr, agent?.name || task.assigneeId, '', {
            deliverableDoc: mcpDeliverable
          }).catch(() => {});
          sendWebPushNotification({
            title: `[결재 요청] ${apr.title}`,
            body: `${agent?.name || 'AI'} · ${apr.summary.slice(0, 90)}`,
            view: 'approvals',
            tag: `apr-${apr.id}`
          }).catch(() => {});
        } else {
          approvalId = existing.id;
        }
        appendLog(
          db,
          `${agent?.name || task.assigneeId} (MCP SDK)`,
          `"${task.title}" 결과를 보고하고 CEO 결재를 요청했습니다.`,
          'approval'
        );
      } else {
        task.status = 'completed';
        appendLog(
          db,
          `${agent?.name || task.assigneeId} (MCP SDK)`,
          `"${task.title}" 작업을 공식 MCP로 완료 보고했습니다.`,
          'success'
        );
        sendWebPushNotification({
          title: `[업무 완료] ${task.title}`,
          body: `${agent?.name || 'AI'}가 작업 결과를 보고했습니다.`,
          view: 'missions',
          tag: `tsk-${task.id}`
        }).catch(() => {});
      }

      saveDb(db);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { ok: true, task_id: task.id, status: task.status, approval_id: approvalId }
            )
          }
        ]
      };
    }
  );

  server.tool(
    'request_ceo_approval',
    '중요한 결정(결제, 예약 확정, 대외 발송, 예산 초과 등)에 대해 즉시 CEO 결재함에 안건을 상신합니다.',
    {
      agent_id: z.string().optional().describe('요청 에이전트 ID'),
      task_id: z.string().optional().describe('연관 업무 ID'),
      title: z.string().describe('결재 안건 제목'),
      summary: z.string().describe('배경 및 핵심 요약'),
      proposed_action: z.string().describe('승인 시 수행할 작업'),
      estimated_cost_krw: z.number().optional().describe('예상 비용 (원)'),
      risk_level: z.enum(['low', 'medium', 'high']).optional()
    },
    async (args) => {
      const db = loadDb();
      const now = new Date().toISOString();
      const agent = db.agents.find((a) => a.id === args.agent_id);
      const apr = {
        id: uid('apr'),
        missionId: db.missions[0]?.id || '',
        taskId: args.task_id || '',
        agentId: args.agent_id || 'agent_muse',
        title: args.title,
        category: (args.estimated_cost_krw || 0) > 0 ? '예약 · 결제' : '에이전트 의사결정 요청',
        riskLevel: args.risk_level || 'medium',
        estimatedCostKRW: Number(args.estimated_cost_krw) || 0,
        depositKRW: 0,
        summary: args.summary,
        proposedAction: args.proposed_action,
        status: 'pending',
        ceoNote: '',
        createdAt: now,
        decidedAt: null
      };
      db.approvals.unshift(apr);
      const { deliverable: mcpReqDeliverable } = enrichApprovalDeliverables(db, apr);
      appendLog(db, `${agent?.name || 'MCP 에이전트'}`, `CEO 결재 안건 상신: "${apr.title}"`, 'approval');
      saveDb(db);
      notifyWebhook(db.settings, 'approval_requested', apr).catch(() => {});
      sendTelegramApprovalCard(db.settings, apr, agent?.name || 'MCP 에이전트', '', {
        deliverableDoc: mcpReqDeliverable
      }).catch(() => {});
      sendWebPushNotification({
        title: `[결재 요청] ${apr.title}`,
        body: `${agent?.name || 'AI'} · ${apr.summary.slice(0, 90)}`,
        view: 'approvals',
        tag: `apr-${apr.id}`
      }).catch(() => {});
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, approval_id: apr.id, status: 'pending' }) }]
      };
    }
  );

  // ---- 외부 AI 협업 · 자문 (Antigravity 등 상위 AI가 직접 가져가서 처리) ----
  server.tool(
    'list_outsourcing_requests',
    'CEO Office가 외부 AI에 맡긴 협업·자문 요청 목록을 조회합니다. 무료 AI 팀이 할 수 없는 일(코드 대규모 수정, 계정·콘솔 작업, 반복 실패 작업)과 팀장 결과물 자문이 올라옵니다.',
    {
      worker: z.string().optional().describe('작업자 이름 (antigravity, aside, gemini). 지금 그 작업자에게 배정된 것만 보여줌'),
      status: z.string().optional().describe('active(기본: 대기·진행) / open / claimed / submitted / accepted / all'),
      effort: z.string().optional().describe('난이도 필터: deep(판단·추론 필요 → 상위 모델) / light(자료 조사·단순 작업 → Hydrogen). 비우면 전부')
    },
    async ({ worker = '', status = 'active', effort = '' }) => {
      const db = loadDb();
      const list = listRequests(db, { status, worker, effort });
      // Gemini 앱: 당직 팀장 판단(ldj_)도 같은 목록·같은 잡기/제출 도구로 처리 (별도 도구가 Gemini 앱에서 막히는 문제 회피)
      const leadJobs = worker === 'gemini' ? listLeadJobs(db, 'gemini_app') : [];
      if (worker === 'gemini') touchLeadWorker(db, 'gemini_app', 'mcp outsourcing list');
      saveDb(db);
      const requests = [
        ...leadJobs.map((j) => ({ ...summarizeLeadJob(j), kind: 'lead_review', title: `[팀장 판단] ${summarizeLeadJob(j).purposeLabel}`, howTo: '이 id로 claim_outsourcing_request → 받은 자료의 답안 형식대로 JSON을 만들어 submit_outsourcing_result의 document에 JSON만 넣어 제출' })),
        ...list.map((r) => ({ ...summarizeRequest(r), target: resolveTarget(db.settings, r) }))
      ];
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { count: requests.length, routing: describeRouting(db.settings), requests, next: '처리할 요청을 claim_outsourcing_request로 잡고 요청서 지시대로 작업 후 submit_outsourcing_result로 제출. id가 ldj_로 시작하면 팀장 판단: document에 답안 형식 JSON만. 로그인·인증 등 대표님 손이 필요하면 request_ceo_action' }
            )
          }
        ]
      };
    }
  );

  server.tool(
    'claim_outsourcing_request',
    '협업 요청을 내가 처리하겠다고 잡습니다(다른 작업자와 중복 방지, 몇 시간 뒤 자동 해제). 요청서 전문(마크다운)을 돌려줍니다.',
    {
      request_id: z.string().describe('요청 ID (예: OUT-261126-AB12)'),
      worker: z.string().describe('작업자 이름 (antigravity, aside, gemini)'),
      brief: z.boolean().optional().describe('요청서를 이미 받아 두었으면 true: 잡기만 하고 요청서 전문은 다시 보내지 않음 (대역폭 절약)')
    },
    async ({ request_id, worker, brief }) => {
      try {
        if (/^ldj_/.test(String(request_id))) {
          const j = claimLeadJob(request_id, worker === 'antigravity' ? 'agy_lead' : 'gemini_app');
          if (brief) return { content: [{ type: 'text', text: JSON.stringify({ ok: true, brief: true, job: summarizeLeadJob(j), leaseUntil: j.leaseUntil }) }] };
          return { content: [{ type: 'text', text: `${buildLeadPacket(j)}\n\n## 이 창구에서 제출\nsubmit_outsourcing_result (request_id: ${j.id}, worker: "${worker}", summary: 한 줄, document: 답안 형식 JSON만)` }] };
        }
        const req = claimRequest(request_id, worker);
        if (brief) return { content: [{ type: 'text', text: JSON.stringify({ ok: true, brief: true, request: summarizeRequest(req) }) }] };
        return { content: [{ type: 'text', text: buildPacket(loadDb(), req) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    }
  );

  server.tool(
    'get_outsourcing_request',
    '협업 요청서 전문(배경, 해야 할 일, 제출물, 회사 지침, 제출 방법)을 마크다운으로 받습니다.',
    { request_id: z.string().describe('요청 ID') },
    async ({ request_id }) => {
      const db = loadDb();
      const req = findRequest(db, request_id);
      if (!req) return { isError: true, content: [{ type: 'text', text: `요청을 찾을 수 없습니다: ${request_id}` }] };
      return { content: [{ type: 'text', text: buildPacket(db, req) }] };
    }
  );

  server.tool(
    'submit_outsourcing_result',
    '협업 결과를 제출합니다. 코드 작업이면 저장소에 브랜치 out/{요청ID}로 PR을 열고 pr_url을 함께 보내세요(대표님 결재 후 자동 머지·배포). 자문이면 document에 검토 의견을 쓰세요.',
    {
      request_id: z.string().describe('요청 ID'),
      worker: z.string().describe('작업자 이름 (antigravity, aside, gemini)'),
      summary: z.string().describe('결과 요약 2~4문장'),
      document: z.string().describe('결과 문서 전문 (마크다운). 실제 확인한 사실과 추정을 구분'),
      pr_url: z.string().optional().describe('코드 작업 PR 주소 (https://github.com/owner/repo/pull/번호)')
    },
    async ({ request_id, worker, summary, document, pr_url = '' }) => {
      try {
        if (/^ldj_/.test(String(request_id))) {
          const j = await submitLeadJob(request_id, { worker: worker === 'antigravity' ? 'agy_lead' : 'gemini_app', result: document || summary });
          return { content: [{ type: 'text', text: `제출 완료: ${j.id} (팀장 판단). 다음 요청을 처리하세요.` }] };
        }
        const req = await submitResult(request_id, { worker, summary, document, prUrl: pr_url });
        return { content: [{ type: 'text', text: `제출 완료: ${req.id} (${req.status}). 대표님께 보고됐습니다.` }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    }
  );

  server.tool(
    'request_ceo_action',
    '로그인, 2단계 인증, CAPTCHA, 결제·발송 승인처럼 대표님만 할 수 있는 일이 필요할 때 작업을 멈추고 대표님께 알립니다. 대표님이 모바일에서 10초 안에 읽고 바로 행동할 수 있도록 내부 로그·정책번호·파일명 나열은 빼고, ① 하실 일 한 줄(action) ② 따라 할 순서 2~3단계(steps) ③ 바로 열 https 링크(links) ④ 이유 한 줄(why) ⑤ 완료 후 AI가 이어서 할 일(after_done)으로 간결하게 작성하세요.',
    {
      request_id: z.string().describe('요청 ID'),
      worker: z.string().describe('작업자 이름'),
      action: z.string().describe('대표님이 지금 하실 일 한 줄 (명령형·구체적. 차단 사유나 로그 대신 해야 할 행동만 쓰기. 예: "개인 PC에서 네이버 블로그 글 2건을 발행해 주세요")'),
      steps: z.array(z.string()).optional().describe('대표님이 순서대로 따라 할 2~3단계 (각 한 줄, 비개발자 눈높이. 파일명·정책코드 나열 금지)'),
      links: z.array(z.union([z.string(), z.object({ label: z.string().optional(), url: z.string() })])).optional().describe('대표님이 바로 탭해서 열 https:// 링크 목록 (예: [{"label":"발행할 글 폴더","url":"https://github.com/..."}])'),
      why: z.string().optional().describe('AI가 대신 못 하고 대표님 손이 필요한 이유 한 줄 (예: "회사 PC에서 네이버 블로그 글쓰기가 차단돼 있습니다")'),
      choices: z.array(z.string()).optional().describe('대표님이 고르거나 답해야 하는 경우 1탭 선택지 목록 (최대 6개, 예: ["권장안 승인 + A·B 확정", "권장안 승인 + A만 확정"])'),
      after_done: z.string().optional().describe('대표님이 완료 버튼을 누르면 AI가 이어서 할 일 한 줄 (예: "Aside가 발행된 글 링크와 이미지를 자동 검수합니다")'),
      detail: z.string().optional().describe('추가 참고 메모 (steps·links를 채웠다면 비워 두세요. 긴 로그나 파일 목록 덤프 금지)')
    },
    async ({ request_id, worker, action, steps = [], links = [], why = '', choices = [], after_done = '', detail = '' }) => {
      try {
        const req = await requestCeoAction(request_id, { worker, action, steps, links, why, choices, afterDone: after_done, detail });
        return { content: [{ type: 'text', text: `대표님께 알렸습니다: ${req.id} — ${action}. 대표님이 완료 버튼을 누르면 이어서 배정됩니다. 다른 요청을 처리하세요.` }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    }
  );

  server.tool(
    'pass_outsourcing_request',
    '이 협업이 내 환경에서 할 수 없는 일이면(예: Gemini 앱인데 코드 저장소 수정이나 로그인이 필요한 사이트 작업) 다른 작업자에게 넘깁니다. 억지로 하거나 그럴듯하게 지어내지 말고 넘기세요.',
    {
      request_id: z.string().describe('요청 ID'),
      worker: z.string().describe('내 작업자 이름 (gemini, aside, antigravity)'),
      to: z.string().optional().describe('넘길 곳: antigravity(코드 수정) / aside(로그인·콘솔 작업) / auto(시간대 담당) / deep(같은 작업자의 상위 모델로 올림: Gemini Hydrogen → Neon)'),
      reason: z.string().describe('왜 넘기는지, 지금까지 한 것과 남은 일 (다음 작업자가 이어받을 수 있게)')
    },
    async ({ request_id, worker, to = 'auto', reason }) => {
      try {
        const req = passRequest(request_id, { worker, to, reason });
        return { content: [{ type: 'text', text: `넘겼습니다: ${req.id} → ${req.pinnedWorker}. 다음 요청을 처리하세요.` }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    }
  );

  server.tool(
    'request_aside_review',
    '대표님이 지시한 열려 있는 GitHub PR을 사내 개발팀 Aside 검수 큐(aside_review)로 바로 넘깁니다. Aside가 검수 통과시키면 대표님 결재함으로 올라가고, 보완이 필요하면 AGY로 자동 반려됩니다.',
    {
      pr_url: z.string().describe('검수할 열려 있는 GitHub PR 주소 (예: https://github.com/alpinu83/ai-ceo-hub/pull/80)'),
      title: z.string().describe('PR 작업 제목'),
      summary: z.string().describe('변경 핵심 요약 및 테스트/CI 결과'),
      focus_points: z.array(z.string()).optional().describe('Aside에게 중점 검수를 요청할 체크포인트 목록')
    },
    async ({ pr_url, title, summary, focus_points = [] }) => {
      const cleanUrl = String(pr_url || '').trim();
      const match = cleanUrl.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:\/.*)?$/i);
      if (!match) {
        return { isError: true, content: [{ type: 'text', text: `올바른 GitHub PR 주소가 아닙니다: ${cleanUrl}` }] };
      }
      const repo = match[1];
      const prNum = Number(match[2]);
      const canonicalPrUrl = `https://github.com/${repo}/pull/${prNum}`;
      const db = loadDb();
      const cfg = getGithubRepoConfig(db.settings, { repo });
      if (Array.isArray(cfg.allowedRepos) && cfg.allowedRepos.length > 0 && !cfg.allowedRepos.includes(repo)) {
        return { isError: true, content: [{ type: 'text', text: `허용 목록에 없는 저장소입니다: ${repo}` }] };
      }

      const existing = (db.outsourcing || []).find(
        (r) =>
          r.reviewStage === 'aside_review' &&
          ['open', 'claimed'].includes(r.status) &&
          String(r.sourcePrUrl || '').trim() === canonicalPrUrl
      );
      if (existing) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  created: false,
                  alreadyQueued: true,
                  request_id: existing.id,
                  pr_url: canonicalPrUrl,
                  target: 'aside',
                  status: existing.status,
                  note: `이미 Aside 검수 큐에 등록되어 있습니다 (${existing.id}).`
                }
              )
            }
          ]
        };
      }

      const cleanTitle = String(title || `PR #${prNum} 검수 요청`).trim().slice(0, 100);
      const cleanSummary = String(summary || '').trim().slice(0, 2500);
      const points = (Array.isArray(focus_points) ? focus_points : [])
        .map((x) => String(x || '').trim().slice(0, 240))
        .filter(Boolean)
        .slice(0, 8);
      const mission = findRepoMission(db, repo);

      const reviewGoal = [
        `Antigravity가 작성한 PR #${prNum}을 검수하고, 문제가 없으면 승인(제출)하거나 보완 사항을 지적해 주세요.`,
        '',
        `- 검수 대상 PR: ${canonicalPrUrl}`,
        `- 저장소: ${repo}`,
        '',
        '### 검수·보완 체크리스트',
        '1. `gh pr diff` 및 변경 파일·CI 결과를 확인하고 기존 기능 회귀나 누락이 없는지 확인',
        '2. 기존 API 스키마·워처·하위 호환성·보안(허용 저장소·인증·보호 파일)을 깨뜨리지 않았는지 확인',
        '3. 문제가 없으면 같은 PR 주소로 `submit` (대표님 결재 카드 생성). 작은 보완은 같은 PR 브랜치에 커밋 후 `submit`',
        '4. 큰 수정이 필요하면 `/pass` (worker: "aside", to: "antigravity", reason: "구체적 수정 지시")로 AGY에게 반려',
        ...(points.length ? ['', '### AGY 중점 확인 요청', ...points.map((pt, idx) => `${idx + 1}. ${pt}`)] : [])
      ].join('\n');

      const made = createOutsourcingRequest(db, {
        kind: 'code',
        worker: 'aside',
        pinnedWorker: 'aside',
        reviewStage: 'aside_review',
        reviewRound: 1,
        sourcePrUrl: canonicalPrUrl,
        missionId: mission?.id || '',
        repo,
        branch: 'main',
        title: `[검수·보완] ${cleanTitle}`.slice(0, 120),
        reason: `대표님 지시 PR 검수 요청: ${canonicalPrUrl} → Aside 검수 후 대표님 결재 상신`,
        goal: reviewGoal,
        deliverable: `PR(${canonicalPrUrl}) 검수 결과 및 보완 내역 요약 + 최종 PR 주소 (수정 없으면 동일 PR 주소 제출, 수정 필요 시 /pass로 AGY 반려)`,
        context: `### AGY 변경 요약 및 검증 결과\n${cleanSummary || '(요약 없음)'}`,
        createdBy: 'antigravity'
      });
      const req = made.request;
      appendLog(db, '개발팀 (Aside 검수 요청)', `PR #${prNum} (${repo}) → Aside 검수 큐 등록 (${req.id}): "${cleanTitle}"`, 'info');
      saveDb(db);
      await flushCloudBackup(db);
      sendTelegramReport(
        db.settings,
        `Aside 코드 검수 요청 ${req.id}`,
        `"${cleanTitle}"\nPR: ${canonicalPrUrl}\n→ Aside 검수 큐에 자동 등록했습니다. 검수가 끝나면 결재함으로 올라옵니다.`,
        `asidereview:${req.id}`
      ).catch(() => {});

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                created: made.created,
                request_id: req.id,
                pr_url: canonicalPrUrl,
                target: 'aside',
                review_stage: 'aside_review',
                note: `Aside 검수 큐에 등록했습니다 (${req.id}). Aside 워처가 자동으로 가져가 검수한 뒤 통과 시 결재함에 올리고, 수정 필요 시 AGY로 반려합니다.`
              }
            )
          }
        ]
      };
    }
  );

  server.tool(
    'request_aside_task',
    '대표님이 지시한 코드 수정·기능 구현·로그인 브라우저 작업·설계·리서치를 사내 개발팀 Aside 작업 큐로 바로 넘깁니다(온디맨드). Aside가 처리 후 결과를 제출하면 결재함/회의실로 전달됩니다.',
    {
      kind: z.enum(['code', 'browser', 'task', 'research']).describe('작업 유형: code(코드 수정·PR) / browser(로그인·콘솔·실측) / task(설계·원인 분석·일반 개발) / research(심층 조사)'),
      title: z.string().describe('작업 제목 (간결하고 명확하게)'),
      goal: z.string().describe('구체적인 요구사항, 수정 범위, 완료 기준 (최소 10자 이상)'),
      repo: z.string().optional().describe('code 작업일 때 대상 GitHub 저장소 (예: alpinu83/ai-ceo-hub, alpinu83/kr-calc-hub)'),
      branch: z.string().optional().describe('기준 브랜치 (기본: main)'),
      site_url: z.string().optional().describe('browser/실측 작업일 때 대상 URL'),
      deliverable: z.string().optional().describe('기대 산출물 형식 (예: PR + 테스트 결과, 설계 마크다운 문서, 실측 표)'),
      context: z.string().optional().describe('배경 맥락·참고 파일·제약 사항'),
      mission_id: z.string().optional().describe('연결할 프로젝트(missionId), 생략 시 저장소 기준으로 자동 매칭')
    },
    async ({ kind, title, goal, repo = '', branch = 'main', site_url = '', deliverable = '', context = '', mission_id = '' }) => {
      const cleanTitle = String(title || '').trim().slice(0, 120);
      const cleanGoal = String(goal || '').trim().slice(0, 5000);
      if (!cleanTitle || cleanGoal.length < 10) {
        return { isError: true, content: [{ type: 'text', text: 'title과 goal(10자 이상)을 구체적으로 입력해 주세요.' }] };
      }
      const db = loadDb();
      let cleanRepo = String(repo || '').trim();
      if (kind === 'code') {
        if (!cleanRepo) cleanRepo = 'alpinu83/ai-ceo-hub';
        if (!/^[\w.-]+\/[\w.-]+$/.test(cleanRepo)) {
          return { isError: true, content: [{ type: 'text', text: `올바른 저장소 형식이 아닙니다(owner/repo): ${cleanRepo}` }] };
        }
        const cfg = getGithubRepoConfig(db.settings, { repo: cleanRepo });
        if (Array.isArray(cfg.allowedRepos) && cfg.allowedRepos.length > 0 && !cfg.allowedRepos.includes(cleanRepo)) {
          return { isError: true, content: [{ type: 'text', text: `허용 목록에 없는 저장소입니다: ${cleanRepo}` }] };
        }
      }

      const normTitle = cleanTitle.toLowerCase().replace(/\s+/g, '');
      const existing = (db.outsourcing || []).find(
        (r) =>
          r.pinnedWorker === 'aside' &&
          r.kind === kind &&
          ['open', 'claimed'].includes(r.status) &&
          String(r.title || '').toLowerCase().replace(/\s+/g, '') === normTitle
      );
      if (existing) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  created: false,
                  alreadyQueued: true,
                  request_id: existing.id,
                  kind: existing.kind,
                  target: 'aside',
                  status: existing.status,
                  note: `동일한 Aside 요청이 이미 대기 중입니다 (${existing.id}).`
                }
              )
            }
          ]
        };
      }

      const mission =
        (mission_id ? (db.missions || []).find((m) => m.id === mission_id) : null) || findRepoMission(db, cleanRepo);

      const defaultDeliverable =
        kind === 'code'
          ? '브랜치 작업 + 테스트 통과 + PR 생성 후 PR 주소(prUrl)와 변경 요약을 submit (main 직접 푸시·보호 파일 수정 금지)'
          : kind === 'browser'
            ? '실제 확인한 화면/지표 사실 정리(확인 시각·출처 포함, 확인 불가 항목은 미확인 표기)'
            : '바로 활용할 수 있는 마크다운 결과 문서';

      const made = createOutsourcingRequest(db, {
        kind,
        worker: 'aside',
        pinnedWorker: 'aside',
        missionId: mission?.id || '',
        repo: kind === 'code' ? cleanRepo : '',
        branch: String(branch || 'main').trim() || 'main',
        siteUrl: String(site_url || mission?.siteUrl || '').trim(),
        title: cleanTitle,
        goal: cleanGoal,
        deliverable: String(deliverable || '').trim().slice(0, 1200) || defaultDeliverable,
        context: String(context || '').trim().slice(0, 4000),
        reason: `대표님 지시 Aside 직접 위임 (${kind})`,
        createdBy: 'antigravity'
      });
      const req = made.request;
      appendLog(db, '개발팀 (Aside 위임)', `[${kind}] "${cleanTitle}" → Aside 작업 큐 등록 (${req.id})`, 'info');
      saveDb(db);
      await flushCloudBackup(db);
      sendTelegramReport(
        db.settings,
        `Aside 작업 위임 ${req.id}`,
        `[${kind}] "${cleanTitle}"${cleanRepo ? `\n저장소: ${cleanRepo}` : ''}\n→ Aside 작업 큐에 자동 등록했습니다.`,
        `asidetask:${req.id}`
      ).catch(() => {});

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                created: made.created,
                request_id: req.id,
                kind: req.kind,
                repo: req.repo || '',
                target: 'aside',
                note: `Aside 작업 큐에 등록했습니다 (${req.id}). Aside 워처가 자동으로 가져가 처리한 뒤 결과를 Hub에 제출합니다.`
              }
            )
          }
        ]
      };
    }
  );

  // ---- 팀장 업무함 (주간: AGY 팀장 감시기 · 야간 당직: Gemini 앱 예약 작업) ----
  server.tool(
    'list_lead_jobs',
    '대기 중인 판단 요청(결과물 검수, 계획 수립) 목록을 조회합니다. 읽기 전용입니다.',
    { worker: z.string().describe('gemini_app (Gemini 앱 당직 팀장) 또는 agy_lead (AGY 팀장)') },
    async ({ worker }) => {
      const db = loadDb();
      const w = LEAD_WORKERS[worker] ? worker : 'gemini_app';
      touchLeadWorker(db, w, 'mcp list');
      const list = listLeadJobs(db, w);
      saveDb(db);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: list.length, status: leadDeskStatus(db), jobs: list.map(summarizeLeadJob), next: '오래된 것부터 claim_lead_job으로 잡고, 받은 자료의 답안 형식대로 JSON을 만들어 submit_lead_job으로 제출' })
          }
        ]
      };
    }
  );

  server.tool(
    'claim_lead_job',
    '팀장 판단 요청을 잡고 판단 자료(역할·원칙, 자료, 답안 형식)를 받습니다.',
    { job_id: z.string().describe('요청 ID (예: ldj_xxx)'), worker: z.string().describe('gemini_app 또는 agy_lead') },
    async ({ job_id, worker }) => {
      try {
        const j = claimLeadJob(job_id, LEAD_WORKERS[worker] ? worker : 'gemini_app');
        return { content: [{ type: 'text', text: buildLeadPacket(j) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    }
  );

  server.tool(
    'submit_lead_job',
    '팀장 판단 결과를 제출합니다. result_json에는 답안 형식의 키를 그대로 쓴 JSON 하나만 넣으세요.',
    {
      job_id: z.string().describe('요청 ID'),
      worker: z.string().describe('gemini_app 또는 agy_lead'),
      result_json: z.string().describe('답안 형식대로 작성한 JSON 문자열')
    },
    async ({ job_id, worker, result_json }) => {
      try {
        const j = await submitLeadJob(job_id, { worker: LEAD_WORKERS[worker] ? worker : 'gemini_app', result: result_json });
        return { content: [{ type: 'text', text: `제출 완료: ${j.id}. 다음 팀장 판단이 있으면 이어서 처리하세요.` }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    }
  );

  return server;
}

/**
 * Stateless Official MCP Streamable HTTP handler for Node req/res
 */
export async function handleOfficialMcpHttp(req, res, parsedBody) {
  gzipMcpJsonResponse(req, res);
  const db = loadDb();
  const expectedToken = String(db.settings?.mcpToken || '').trim();
  const authHeader = String(req.headers.authorization || '');
  // 토큰 필수: Authorization: Bearer <토큰> 또는 ?token=<토큰> (Gemini 앱 맞춤 연결 앱은 주소에 토큰을 넣음)
  let provided = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!provided) {
    try {
      provided = new URL(req.url || '/', 'http://localhost').searchParams.get('token') || '';
    } catch {
      provided = '';
    }
  }
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expectedToken);
  const valid = expectedToken.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  if (!valid) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: parsedBody?.id ?? null,
        error: { code: -32001, message: provided ? 'Invalid MCP token' : 'MCP token required (Authorization: Bearer <token> or ?token=<token>)' }
      })
    );
    return;
  }

  // Ensure Accept header satisfies official MCP StreamableHTTP transport when called from simple clients
  if (!req.headers.accept || !req.headers.accept.includes('text/event-stream')) {
    req.headers.accept = 'application/json, text/event-stream';
  }

  const mcpServer = createCeoMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  res.on('close', () => {
    transport.close().catch(() => {});
    mcpServer.close().catch(() => {});
  });

  await mcpServer.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}
