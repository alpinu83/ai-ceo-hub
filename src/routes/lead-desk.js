// routes/lead-desk.js: 팀장 업무함 HTTP (AGY 팀장 감시기 · Gemini 앱은 MCP 도구 사용)
import { LEAD_WORKERS, buildLeadPacket, claimLeadJob, leadDeskStatus, listLeadJobs, refreshLeadJobs, submitLeadJob, summarizeLeadJob, touchLeadWorker } from '../lead-desk.js';
import { loadDb, saveDb } from '../store.js';
import { outsourceAuthOk } from '../hub/outsourcing-bridge.js';
import { publicBaseUrl } from '../outsourcing.js';
import { heartbeatSignature, jsonWithEtag, saveAfterPoll, wantsBrief } from './outsourcing.js';

export function registerLeadDeskRoutes(app) {
  // 대기 중인 팀장 판단 목록 (worker=agy_lead 이면 근무 신호로 기록)
  // 대역폭(12/3): 근무 신호는 메모리에 매번 기록(근무 판정 3분 기준은 그대로), 디스크 저장은 실제 변화가 있거나 5분에 한 번,
  // 응답은 ETag/304 (근무 시각 agyLastSeenAt·geminiAppLastSeenAt만 ETag 계산에서 뺌)
  app.get('/api/lead-jobs', (c) => {
    const db = loadDb();
    if (!outsourceAuthOk(c, db)) return c.json({ error: '인증 필요 (x-ceo-key 또는 Authorization: Bearer MCP토큰)' }, 401);
    const worker = String(c.req.query('worker') || '');
    const model = String(c.req.query('model') || '').trim();
    const isWorker = Boolean(LEAD_WORKERS[worker]);
    const key = `lead:${worker}`;
    const before = isWorker ? heartbeatSignature(db.agentConnections?.[key]) : '';
    if (isWorker) touchLeadWorker(db, worker, 'poll', { model });
    // 담당 재배정·만료처럼 실제로 바뀐 게 있으면 바로 저장
    const jobsChanged = refreshLeadJobs(db);
    const list = listLeadJobs(db, isWorker ? worker : '');
    if (isWorker) saveAfterPoll(db, key, { changed: jobsChanged || heartbeatSignature(db.agentConnections?.[key]) !== before });
    else if (jobsChanged) saveDb(db);
    const base = publicBaseUrl();
    const status = leadDeskStatus(db);
    const body = {
      count: list.length,
      status,
      jobs: list.map(summarizeLeadJob),
      howTo: `잡기: POST ${base}/api/lead-jobs/{id}/claim {"worker":"agy_lead"} → 요청서(packet)의 답안 형식대로 JSON 작성 → POST ${base}/api/lead-jobs/{id}/submit {"worker":"agy_lead","result":{...}}`
    };
    const { agyLastSeenAt, geminiAppLastSeenAt, ...stableStatus } = status;
    return jsonWithEtag(c, body, { ...body, status: stableStatus });
  });

  app.get('/api/lead-jobs/:id', (c) => {
    const db = loadDb();
    if (!outsourceAuthOk(c, db)) return c.json({ error: '인증 필요' }, 401);
    const j = (db.leadJobs || []).find((x) => x.id === c.req.param('id'));
    if (!j) return c.json({ error: '팀장 판단 요청을 찾을 수 없습니다.' }, 404);
    return c.json({ job: summarizeLeadJob(j), packet: buildLeadPacket(j) });
  });

  app.post('/api/lead-jobs/:id/claim', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    if (!outsourceAuthOk(c, db, body)) return c.json({ error: '인증 필요' }, 401);
    try {
      const j = claimLeadJob(c.req.param('id'), String(body.worker || ''));
      // 요청서를 이미 받은 작업자는 ?brief=1 (또는 본문 {"brief":true})로 전문 재전송 생략
      if (wantsBrief(c, body)) return c.json({ ok: true, job: summarizeLeadJob(j), leaseUntil: j.leaseUntil, brief: true });
      return c.json({ ok: true, job: summarizeLeadJob(j), leaseUntil: j.leaseUntil, packet: buildLeadPacket(j) });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, err.status || 400);
    }
  });

  app.post('/api/lead-jobs/:id/submit', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    if (!outsourceAuthOk(c, db, body)) return c.json({ error: '인증 필요' }, 401);
    try {
      const j = await submitLeadJob(c.req.param('id'), { worker: String(body.worker || ''), result: body.result });
      return c.json({ ok: true, job: summarizeLeadJob(j) });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, err.status || 400);
    }
  });
}
