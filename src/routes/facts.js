// routes/facts.js — 프로젝트 사실 시트 조회·실측치 입력, 정기 보고 수동 실행 (v3 1-D·1-E)
import { appendLog, flushCloudBackup, loadDb, saveDb } from '../store.js';
import { isCeoRequest, outsourceAuthOk } from '../hub/outsourcing-bridge.js';
import { applyGoalFromFacts, buildProjectFacts, collectProjectFacts, factsSheetText, upsertMissionMetrics } from '../hub/facts.js';
import { runProjectReports } from '../hub/project-report.js';

export function registerFactsRoutes(app) {
  // 사실 시트 조회 (?refresh=1 이면 서치콘솔·블로그 RSS 등 바로 새로 받기)
  app.get('/api/facts/:missionId', async (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 조회할 수 있습니다.' }, 401);
    const db = loadDb();
    const mission = db.missions.find((m) => m.id === c.req.param('missionId'));
    if (!mission) return c.json({ error: '프로젝트를 찾을 수 없습니다.' }, 404);
    if (c.req.query('refresh') === '1') {
      await collectProjectFacts(db, mission, { force: true }).catch(() => 0);
      saveDb(db);
    }
    const sheet = buildProjectFacts(db, mission);
    return c.json({ sheet, text: factsSheetText(sheet) });
  });

  // 실측치 입력 (Aside 매일 측정 루틴 등): body = [{key,label,value,unit,asOf,source}] 또는 { metrics:[...], source, goalMetricKey }
  app.post('/api/facts/:missionId/metrics', async (c) => {
    const body = await c.req.json().catch(() => null);
    const db = loadDb();
    if (!isCeoRequest(c) && !outsourceAuthOk(c, db, body && !Array.isArray(body) ? body : {})) return c.json({ error: '인증이 필요합니다 (CEO 키 또는 MCP 토큰).' }, 401);
    const mission = db.missions.find((m) => m.id === c.req.param('missionId'));
    if (!mission) return c.json({ error: '프로젝트를 찾을 수 없습니다.' }, 404);
    const metrics = Array.isArray(body) ? body : Array.isArray(body?.metrics) ? body.metrics : null;
    if (!metrics || !metrics.length) return c.json({ error: 'metrics 배열이 필요합니다.' }, 400);
    if (body && !Array.isArray(body) && typeof body.goalMetricKey === 'string') {
      mission.goal = mission.goal && typeof mission.goal === 'object' ? mission.goal : {};
      mission.goal.metricKey = body.goalMetricKey.trim().slice(0, 60);
    }
    const accepted = upsertMissionMetrics(mission, metrics.slice(0, 30), { source: (body && !Array.isArray(body) && body.source) || '외부 입력' });
    const goalUpdated = applyGoalFromFacts(mission);
    appendLog(db, '사실 시트', `"${mission.title}" 실측치 ${accepted}건 반영${goalUpdated ? ` · 목표 현재값 ${mission.goal.current} 자동 갱신` : ''}`, 'info');
    saveDb(db);
    await flushCloudBackup(db);
    return c.json({ ok: true, accepted, goalUpdated, goal: mission.goal || null, sheet: buildProjectFacts(db, mission) });
  });

  // 정기 보고 지금 바로 작성 (확인·시험용)
  app.post('/api/project-reports/run', async (c) => {
    if (!isCeoRequest(c)) return c.json({ error: 'CEO만 실행할 수 있습니다.' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const results = await runProjectReports({ force: true, missionId: String(body?.missionId || '') });
    return c.json({ ok: true, results });
  });
}
