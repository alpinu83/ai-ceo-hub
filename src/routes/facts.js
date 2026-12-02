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
  // 사용법 (앱인토스 매일 측정 예):
  //   POST /api/facts/msn_3f42d39c/metrics
  //   헤더: x-ceo-key: <CEO 키>  또는  Authorization: Bearer <MCP 토큰>
  //   본문: { "source": "앱인토스 콘솔 (Aside 측정)", "metrics": [
  //     { "key": "ait_dau", "value": 12, "asOf": "2026-12-02T01:30:00Z" },
  //     { "key": "ait_impressions", "value": 340 },
  //     { "key": "ait_revenue_day", "value": 180 },
  //     { "key": "ait_revenue_month", "value": 420 },
  //     { "key": "ait_natural_inflow", "value": 37, "note": "앱별: 1분 습관 20 / 오늘 지출 17" } ] }
  //   표준 key(ait_*)는 label·unit을 생략해도 facts.js KNOWN_METRIC_LABELS 이름으로 표시.
  //   '월 수익' 목표는 ait_revenue_month 최신값으로 현재값이 자동 갱신됨 (값은 원, 숫자로).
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
