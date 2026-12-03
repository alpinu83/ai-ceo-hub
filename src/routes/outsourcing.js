// routes/outsourcing.js: server.js에서 분리 (HTTP 라우트)
import { assignRequest, buildPacket, cancelRequest, claimRequest, createOutsourcingRequest, describeRouting, findRequest, listRequests, passRequest, publicBaseUrl, requestCeoAction, resolveTarget, resumeRequest, setRequestEffort, submitResult, summarizeRequest } from '../outsourcing.js';
import { buildMissionDigest } from '../lead-engine.js';
import { appendLog, flushCloudBackup, loadDb, sanitizeStateForClient, saveDb } from '../store.js';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../hub/env.js';
import { getMissionRepoCfg, isCodeTask } from '../hub/code-pipeline.js';
import { isCeoRequest, outsourceAuthOk, requestConsultForApproval, updateOutsourceRouting } from '../hub/outsourcing-bridge.js';
import { notifyOutsourceCreated, outsourceTask } from '../hub/task-results.js';
import crypto from 'node:crypto';

// ---- 대역폭(12/3): PC 감시기 폴링 공용 도우미 (routes/lead-desk.js도 사용) ----
// 감시기는 1분마다 목록을 묻는데 대부분 바뀐 게 없음 → ETag/304로 본문 없이 답하고,
// 근무 시각(lastSeenAt)만 바뀐 폴링은 디스크 저장을 5분에 한 번으로 몰아서 함.
// loadDb()는 메모리 캐시를 그대로 돌려주므로 근무 판정(3분 기준)·화면은 매 폴링 최신 시각을 봄.
const HEARTBEAT_SAVE_MS = 5 * 60 * 1000;
const heartbeatSavedAt = new Map();

/** 접속 기록에서 시각(lastSeenAt)을 뺀 나머지 (이게 바뀌면 바로 저장) */
export function heartbeatSignature(conn) {
  const { lastSeenAt, ...rest } = conn && typeof conn === 'object' ? conn : {};
  return JSON.stringify(rest);
}

/** 폴링 뒤 저장: 시각 말고 바뀐 게 있거나(changed) 마지막 저장이 5분 넘었을 때만 saveDb */
export function saveAfterPoll(db, key, { changed = false } = {}) {
  const now = Date.now();
  if (!changed && now - (heartbeatSavedAt.get(key) || 0) < HEARTBEAT_SAVE_MS) return false;
  saveDb(db);
  heartbeatSavedAt.set(key, now);
  return true;
}

/** 조건부 GET: stable(폴링마다 바뀌는 시각을 뺀 값)으로 ETag를 만들고, If-None-Match가 같으면 304(본문 없음) */
export function jsonWithEtag(c, body, stable = body) {
  const etag = `W/"${crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16)}"`;
  const inm = c.req.header('if-none-match') || '';
  const norm = (s) => String(s || '').trim().replace(/^W\//i, '');
  if (inm && inm.split(',').some((p) => p.trim() === '*' || norm(p) === norm(etag))) {
    return c.body(null, 304, { ETag: etag, 'Cache-Control': 'no-cache' });
  }
  c.header('ETag', etag);
  c.header('Cache-Control', 'no-cache');
  return c.json(body);
}

/** claim 응답에서 요청서(packet) 전문 생략: ?brief=1 또는 본문 {"brief":true} (요청서를 이미 받은 작업자용) */
export function wantsBrief(c, body = {}) {
  return /^(1|true|yes)$/i.test(String(c.req.query('brief') ?? body?.brief ?? ''));
}


export function registerOutsourcingRoutes(app) {
  // ---- 외부 AI 협업 · 자문 창구 (Antigravity · Aside · 기타 AI) ----
  app.get('/api/outsourcing', (c) => {
    const db = loadDb();
    if (!outsourceAuthOk(c, db)) return c.json({ error: '인증 필요 (x-ceo-key 또는 ?token=MCP토큰)' }, 401);
    const status = String(c.req.query('status') || 'active');
    const worker = String(c.req.query('worker') || '');
    const effort = String(c.req.query('effort') || '');
    const list = listRequests(db, { status, worker, effort });
    // 작업자 감시기가 자기 몫을 조회하면 근무 신호로 기록 (기존 오류 상태는 보존하고 성공 실행/claim 시에만 해제)
    // 메모리에는 매번 기록하고, 디스크 저장은 시각 말고 바뀐 게 있을 때나 5분에 한 번만 (saveAfterPoll)
    if (['aside', 'antigravity', 'gemini'].includes(worker)) {
      if (!db.agentConnections || typeof db.agentConnections !== 'object') db.agentConnections = {};
      const key = `worker:${worker}`;
      const prev = db.agentConnections[key] || {};
      const next = { ...prev, lastSeenAt: new Date().toISOString(), lastAction: 'poll' };
      db.agentConnections[key] = next;
      saveAfterPoll(db, key, { changed: heartbeatSignature(prev) !== heartbeatSignature(next) });
    }
    // 응답 본문에는 폴링마다 바뀌는 시각이 없음 → 본문 전체로 ETag (담당 넘김 시각이 지나 target이 바뀌면 새 ETag)
    return jsonWithEtag(c, {
      count: list.length,
      routing: describeRouting(db.settings),
      requests: list.map((r) => ({ ...summarizeRequest(r), target: resolveTarget(db.settings, r) })),
      howTo: `요청서 전문: GET ${publicBaseUrl()}/api/outsourcing/{id}/packet · 시작: POST .../{id}/claim · 제출: POST .../{id}/submit`
    });
  });

  // PC 협업 감시기 실행 상태·오류 보고 (무음 실패 방지: agy.exe 미설치·비정상 종료·0건 미착수 등을 서버 텔레메트리에 기록)
  app.post('/api/outsourcing/watcher-status', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    if (!outsourceAuthOk(c, db, body)) return c.json({ error: '인증 필요' }, 401);
    const worker = String(body.worker || c.req.query('worker') || '').trim().toLowerCase();
    if (!['aside', 'antigravity', 'gemini'].includes(worker)) {
      return c.json({ ok: false, error: '지원하지 않는 worker입니다.' }, 400);
    }
    if (!db.agentConnections || typeof db.agentConnections !== 'object') db.agentConnections = {};
    const key = `worker:${worker}`;
    const prev = db.agentConnections[key] || {};
    const nowIso = new Date().toISOString();
    const ok = body.ok !== false && !body.error;
    const cleanErr = ok ? '' : String(body.error || '감시기 실행 실패').replace(/\s+/g, ' ').trim().slice(0, 240);
    const reqIds = Array.isArray(body.requestIds)
      ? body.requestIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 5)
      : prev.lastRunIds || [];
    const next = {
      ...prev,
      lastSeenAt: nowIso,
      lastAction: String(body.action || (ok ? 'run_ok' : 'run_error')).slice(0, 40),
      lastError: cleanErr,
      lastErrorAt: ok ? '' : nowIso,
      // 다음 폴링이 lastAction을 'poll'로 덮어써도 점검 텔레메트리가 실패 종류를 보이도록 따로 보관
      lastErrorAction: ok ? '' : String(body.action || 'run_error').slice(0, 40),
      lastExitCode: Number.isFinite(Number(body.exitCode)) ? Number(body.exitCode) : prev.lastExitCode ?? null,
      lastRunIds: reqIds,
      ...(typeof body.cliFound === 'boolean' ? { cliFound: body.cliFound } : {})
    };
    db.agentConnections[key] = next;
    // 동일 오류는 15분 내 중복 로그 생략
    if (!ok && cleanErr) {
      const sameRecent = prev.lastError === cleanErr && prev.lastErrorAt && Date.now() - Date.parse(prev.lastErrorAt) < 15 * 60 * 1000;
      if (!sameRecent) {
        // 공용 appendLog 사용: 로그 화면이 읽는 timestamp 필드·100건 상한을 다른 로그와 맞춤
        if (!Array.isArray(db.logs)) db.logs = [];
        appendLog(
          db,
          worker === 'antigravity' ? 'AGY 감시기' : `${worker} 감시기`,
          `협업 감시기 실행 오류${reqIds.length ? ` (${reqIds.join(', ')})` : ''}: ${cleanErr}`,
          'warning'
        );
      }
    }
    saveDb(db);
    return c.json({ ok: true, connection: next });
  });

  app.get('/api/outsourcing/:id', (c) => {
    const db = loadDb();
    if (!outsourceAuthOk(c, db)) return c.json({ error: '인증 필요' }, 401);
    const req = findRequest(db, c.req.param('id'));
    if (!req) return c.json({ error: '협업 요청을 찾을 수 없습니다.' }, 404);
    return c.json({ request: req, packet: buildPacket(db, req) });
  });

  app.get('/api/outsourcing/:id/packet', (c) => {
    const db = loadDb();
    if (!outsourceAuthOk(c, db)) return c.text('인증 필요 (x-ceo-key 헤더 또는 ?token=MCP토큰)', 401);
    const req = findRequest(db, c.req.param('id'));
    if (!req) return c.text('협업 요청을 찾을 수 없습니다.', 404);
    return c.body(buildPacket(db, req), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
  });

  app.post('/api/outsourcing', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 협업을 요청할 수 있습니다.' }, 401);
    const db = loadDb();
    let req;
    if (body.approvalId && (body.kind === 'consult' || !body.kind)) {
      const apr = db.approvals.find((a) => a.id === body.approvalId);
      if (!apr) return c.json({ error: '결재 안건을 찾을 수 없습니다.' }, 404);
      req = requestConsultForApproval(db, apr, 'CEO');
    } else if (body.taskId) {
      const task = db.tasks.find((t) => t.id === body.taskId);
      if (!task) return c.json({ error: '업무를 찾을 수 없습니다.' }, 404);
      const mission = db.missions.find((m) => m.id === task.missionId);
      const collab = body.worker === 'agy_aside';
      const kind = collab ? 'code' : ['task', 'code', 'browser', 'research'].includes(body.kind) ? body.kind : mission && getMissionRepoCfg(db.settings, mission) && isCodeTask(task, db.agents.find((a) => a.id === task.assigneeId)) ? 'code' : 'task';
      req = outsourceTask(db, task, {
        kind,
        worker: collab ? 'antigravity' : ['antigravity', 'aside', 'gemini', 'any'].includes(body.worker) ? body.worker : kind === 'code' ? 'antigravity' : kind === 'browser' ? 'aside' : 'any',
        reason: String(body.reason || '대표님이 외부 AI에 직접 맡김').slice(0, 400),
        createdBy: 'CEO'
      });
      if (collab && req) {
        req.pinnedWorker = 'antigravity';
        req.codeWorkflow = 'agy_then_aside';
      }
    } else {
      const title = String(body.title || '').trim();
      const goal = String(body.goal || '').trim();
      if (!title || goal.length < 10) return c.json({ error: '제목과 해야 할 일(10자 이상)을 입력해 주세요.' }, 400);
      const mission = body.missionId ? db.missions.find((m) => m.id === body.missionId) : null;
      const repoCfg = mission ? getMissionRepoCfg(db.settings, mission) : null;
      // "AGY 수정 + Aside 검수" 협업은 코드 수정 요청으로 만듦
      const collab = body.worker === 'agy_aside';
      const kind = collab ? 'code' : ['task', 'code', 'consult', 'browser', 'research'].includes(body.kind) ? body.kind : 'task';
      const made = createOutsourcingRequest(db, {
        kind,
        title,
        goal,
        deliverable: body.deliverable || '',
        missionId: mission?.id || '',
        reason: String(body.reason || '대표님 직접 요청').slice(0, 400),
        worker: collab ? 'antigravity' : ['antigravity', 'aside', 'gemini', 'any'].includes(body.worker) ? body.worker : 'any',
        pinnedWorker: collab ? 'antigravity' : '',
        codeWorkflow: collab ? 'agy_then_aside' : '',
        repo: kind === 'code' || kind === 'task' ? repoCfg?.repo || '' : '',
        branch: repoCfg?.branch || 'main',
        siteUrl: mission?.siteUrl || '',
        context: mission ? buildMissionDigest(db, mission.id, 3000) : '',
        createdBy: 'CEO'
      });
      req = made.request;
      if (['antigravity', 'aside', 'gemini'].includes(body.worker)) req.pinnedWorker = body.worker;
      if (made.created) notifyOutsourceCreated(db, req);
    }
    saveDb(db);
    await flushCloudBackup(db);
    return c.json({ request: req, state: sanitizeStateForClient(db) });
  });

  app.get('/api/outsourcing/setup/antigravity', (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 볼 수 있습니다 (토큰 포함).' }, 401);
    const db = loadDb();
    const base = publicBaseUrl();
    const token = db.settings?.mcpToken || '';
    let skill = '';
    try {
      skill = fs.readFileSync(path.join(ROOT_DIR, '.agents', 'skills', 'ceo-outsourcing', 'SKILL.md'), 'utf8');
    } catch {
      skill = '';
    }
    const mcpJson = { mcpServers: { 'ceo-office': { serverUrl: `${base}/api/mcp`, headers: { Authorization: `Bearer ${token}` } } } };
    const prompt = [
      'CEO Office 협업 창구를 이 Antigravity에 연결해줘. 아래 4가지를 순서대로 하고 결과를 알려줘.',
      '',
      '1) MCP 서버 등록: 전역 설정 파일 ~/.gemini/config/mcp_config.json (Windows는 %USERPROFILE%\\.gemini\\config\\mcp_config.json)을 열어 mcpServers에 아래 "ceo-office" 항목을 추가해줘. 파일이 없으면 만들고, 이미 있는 다른 서버 설정은 그대로 둬. 저장 후 MCP 서버 목록을 새로고침해서 ceo-office의 도구(list_outsourcing_requests 등)가 보이는지 확인해줘.',
      '```json',
      JSON.stringify(mcpJson, null, 2),
      '```',
      '',
      '2) 스킬 설치: ~/.gemini/config/skills/ceo-outsourcing/SKILL.md 파일을 아래 내용 그대로 만들어줘.',
      '```markdown',
      skill.trim(),
      '```',
      '',
      '3) 모델 계층 (Carbon > Neon > Hydrogen): Settings > Models > Orchestrator Settings에서 Orchestrator Model을 Gemini 4 Carbon, Executor Model을 Gemini 4 Hydrogen으로 설정해줘. 내가 직접 해야 하는 화면 설정이면 방법만 알려줘.',
      '',
      '4) 자동 실행: 30분마다 아래 지시를 실행하는 Automation(/automation)을 만들어줘. 모델은 고를 수 있으면 Orchestrator(Carbon), 없으면 가장 높은 등급(Carbon 또는 Pro)으로. 처리할 게 없으면 짧게 끝내도록 해줘.',
      '   지시: "ceo-outsourcing 스킬로 CEO Office 협업 처리해줘. 너(Carbon)는 계획·판단·최종 검토만 하고, 여러 파일 구현·원인 추적 같은 중간 난이도 일은 Gemini 4 Neon 하위 에이전트에, 자료 조사·검색·단순 수정·테스트 실행은 Gemini 4 Hydrogen 하위 에이전트에 맡겨. 하위 에이전트를 부를 때 모델 이름을 지시에 적어."',
      '',
      '주의: 위 토큰은 비밀번호와 같으니 다른 곳에 출력하거나 저장소에 커밋하지 마.'
    ].join('\n');
    return c.json({ prompt, mcpJson, base });
  });

  app.post('/api/outsourcing/route', async (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 바꿀 수 있습니다.' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    const routing = updateOutsourceRouting(db, body);
    saveDb(db);
    await flushCloudBackup(db);
    return c.json({ routing, state: { ...sanitizeStateForClient(db), outsourcingRouting: routing } });
  });

  app.post('/api/outsourcing/:id/need-ceo', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    if (!outsourceAuthOk(c, db, body)) return c.json({ error: '인증 필요' }, 401);
    try {
      const req = await requestCeoAction(c.req.param('id'), {
        worker: body.worker,
        action: body.action,
        detail: body.detail,
        why: body.why,
        steps: body.steps,
        links: body.links,
        choices: body.choices,
        afterDone: body.afterDone || body.after_done
      });
      return c.json({ ok: true, request: summarizeRequest(req) });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.post('/api/outsourcing/:id/resume', async (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 재개할 수 있습니다.' }, 401);
    const body = await c.req.json().catch(() => ({}));
    try {
      resumeRequest(c.req.param('id'), body.note || '', body.worker || '');
      const db = loadDb();
      return c.json({ ok: true, state: { ...sanitizeStateForClient(db), outsourcingRouting: describeRouting(db.settings) } });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.post('/api/outsourcing/:id/effort', async (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 지정할 수 있습니다.' }, 401);
    const body = await c.req.json().catch(() => ({}));
    try {
      setRequestEffort(c.req.param('id'), body.effort || 'auto');
      const db = loadDb();
      return c.json({ ok: true, state: { ...sanitizeStateForClient(db), outsourcingRouting: describeRouting(db.settings) } });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.post('/api/outsourcing/:id/assign', async (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 지정할 수 있습니다.' }, 401);
    const body = await c.req.json().catch(() => ({}));
    try {
      assignRequest(c.req.param('id'), body.worker || 'auto');
      const db = loadDb();
      return c.json({ ok: true, state: { ...sanitizeStateForClient(db), outsourcingRouting: describeRouting(db.settings) } });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.post('/api/outsourcing/:id/claim', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    if (!outsourceAuthOk(c, db, body)) return c.json({ error: '인증 필요' }, 401);
    try {
      const worker = String(body.worker || c.req.query('worker') || 'any');
      const req = claimRequest(c.req.param('id'), worker);
      const freshDb = loadDb();
      if (['aside', 'antigravity', 'gemini'].includes(worker)) {
        if (!freshDb.agentConnections || typeof freshDb.agentConnections !== 'object') freshDb.agentConnections = {};
        const prev = freshDb.agentConnections[`worker:${worker}`] || {};
        freshDb.agentConnections[`worker:${worker}`] = { ...prev, lastSeenAt: new Date().toISOString(), lastAction: 'claim', lastError: '', lastErrorAt: '', lastErrorAction: '' };
        saveDb(freshDb);
      }
      // 요청서를 이미 받아 둔 작업자(감시기 선다운로드·요청서 안의 HTTPS 안내)는 brief로 전문 재전송 생략
      if (wantsBrief(c, body)) return c.json({ ok: true, request: summarizeRequest(req), brief: true });
      return c.json({ ok: true, request: summarizeRequest(req), packet: buildPacket(freshDb, req) });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 409);
    }
  });

  app.post('/api/outsourcing/:id/submit', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    if (!outsourceAuthOk(c, db, body)) return c.json({ error: '인증 필요' }, 401);
    try {
      const req = await submitResult(c.req.param('id'), {
        worker: body.worker || 'manual',
        summary: body.summary || '',
        document: body.document || body.result || '',
        prUrl: body.prUrl || body.pr_url || ''
      });
      return c.json({ ok: true, request: summarizeRequest(req), state: isCeoRequest(c) ? sanitizeStateForClient(loadDb()) : undefined });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.post('/api/outsourcing/:id/pass', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    if (!outsourceAuthOk(c, db, body)) return c.json({ error: '인증 필요' }, 401);
    try {
      const req = passRequest(c.req.param('id'), {
        worker: body.worker || '',
        to: body.to || 'auto',
        reason: body.reason || ''
      });
      return c.json({ ok: true, request: summarizeRequest(req), target: resolveTarget(loadDb().settings, req) });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.post('/api/outsourcing/:id/cancel', async (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 취소할 수 있습니다.' }, 401);
    try {
      const req = cancelRequest(c.req.param('id'), 'CEO');
      const db = loadDb();
      const task = req.taskId ? db.tasks.find((t) => t.id === req.taskId) : null;
      if (task && task.status === 'outsourced') {
        task.status = 'queued';
        task.updatedAt = new Date().toISOString();
        task.outsourceDeclined = true;
        delete task.outsourceId;
      }
      saveDb(db);
      return c.json({ ok: true, state: sanitizeStateForClient(db) });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });
}
