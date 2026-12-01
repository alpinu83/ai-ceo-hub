// routes/shorts.js: 유튜브 쇼츠 자동 제작 연결 API
//  - /api/shorts/hook/* : shorts-factory(GitHub Actions) 전용, 헤더 x-shorts-token = SHORTS_HOOK_TOKEN
//  - /api/shorts*       : 대표님 화면용 (CEO 관리자 키)
import { flushCloudBackup, loadDb, sanitizeStateForClient, saveDb } from '../store.js';
import { safeEqual } from './auth.js';
import { autoPickCandidates, notifyAutoPicks, claimJobs, ensureShorts, findShortsMission, ingestCandidates, notifyCandidates, parseShortsScript, parseWeeklyScript, pickCandidate, queueShortsJob, recordJobResult, shortsHookToken, kickShortsFactory, SHORTS_FORMATS, ceoViewProfile } from '../hub/shorts.js';
import { computeShortsGoal, maybeCreateWeeklyLongform, recordChannelStats, shortsWeeklySettings } from '../hub/shorts-lead.js';
import { autoStartLiveMissionTasks } from '../hub/missions.js';

function hookAuth(c) {
  const token = shortsHookToken();
  if (!token) return c.json({ error: '서버에 SHORTS_HOOK_TOKEN이 설정되지 않았습니다.' }, 503);
  if (!safeEqual(c.req.header('x-shorts-token'), token)) return c.json({ error: '쇼츠 제작기 토큰이 맞지 않습니다.' }, 401);
  return null;
}

export function registerShortsRoutes(app) {
  // 제작기 → 서버: 뉴스 후보 전달 (매일 아침·저녁)
  app.post('/api/shorts/hook/candidates', async (c) => {
    const denied = hookAuth(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    const added = ingestCandidates(db, body.items, body.batch || '');
    // 자동 운영: 정기 수집(아침·저녁)이면 팀장이 관심도 상위 후보를 바로 골라 대본 작업 시작
    const auto = body.batch === 'scheduled' ? autoPickCandidates(db) : [];
    saveDb(db);
    await flushCloudBackup(db);
    if (added.length && body.notify !== false) await notifyCandidates(db, added);
    if (auto.length) {
      await notifyAutoPicks(db, auto);
      autoStartLiveMissionTasks(auto[0].mission.id).catch(() => {});
    }
    return c.json({ ok: true, added: added.length, autoPicked: auto.length, total: ensureShorts(db).candidates.length });
  });

  // 제작기 → 서버: 만들 작업 가져가기
  app.post('/api/shorts/hook/claim', async (c) => {
    const denied = hookAuth(c);
    if (denied) return denied;
    const db = loadDb();
    const jobs = claimJobs(db, 2);
    if (jobs.length) {
      saveDb(db);
      await flushCloudBackup(db);
    }
    return c.json({ ok: true, jobs });
  });

  // 제작기 → 서버: 제작·업로드 결과
  app.post('/api/shorts/hook/jobs/:id/result', async (c) => {
    const denied = hookAuth(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    const res = await recordJobResult(db, c.req.param('id'), body);
    if (!res.ok) return c.json({ error: res.error }, res.status || 400);
    saveDb(db);
    await flushCloudBackup(db);
    return c.json({ ok: true, status: res.job.status });
  });

  // 제작기 → 서버: 채널 통계(구독자·조회수) → 수익화 목표 진행률
  app.post('/api/shorts/hook/stats', async (c) => {
    const denied = hookAuth(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    const res = recordChannelStats(db, body);
    if (!res.ok) return c.json({ error: res.error }, 400);
    saveDb(db);
    await flushCloudBackup(db);
    return c.json({ ok: true, goal: res.goal });
  });

  // 대표님: 후보·제작 현황
  app.get('/api/shorts', (c) => {
    const db = loadDb();
    const sh = ensureShorts(db);
    const mission = findShortsMission(db);
    return c.json({
      missionId: mission?.id || null,
      hookConfigured: Boolean(shortsHookToken()),
      candidates: sh.candidates.slice(0, 30),
      jobs: sh.jobs.slice(0, 20),
      lastCollectedAt: sh.lastCollectedAt || null,
      goal: computeShortsGoal(db),
      weekly: { ...shortsWeeklySettings(db), lastWeek: sh.weekly?.lastWeek || null },
      formats: SHORTS_FORMATS.map((f) => ({ id: f.id, name: f.name })),
      ceoView: ceoViewProfile(db)
    });
  });

  // 대표님: 대표님 관점 문구 · 주간 정리 요일/시각 바꾸기
  app.put('/api/shorts/settings', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = loadDb();
    db.settings.shorts = db.settings.shorts && typeof db.settings.shorts === 'object' ? db.settings.shorts : {};
    if (typeof body.ceoView === 'string') db.settings.shorts.ceoView = body.ceoView.replace(/\s+/g, ' ').trim().slice(0, 400);
    if (body.weekly && typeof body.weekly === 'object') {
      const cur = db.settings.shorts.weekly || {};
      const day = Number(body.weekly.day);
      db.settings.shorts.weekly = {
        enabled: body.weekly.enabled === undefined ? cur.enabled !== false : Boolean(body.weekly.enabled),
        day: Number.isInteger(day) && day >= 0 && day <= 6 ? day : (cur.day ?? 6),
        time: /^\d{2}:\d{2}$/.test(String(body.weekly.time || '')) ? body.weekly.time : cur.time || '10:00'
      };
    }
    saveDb(db);
    await flushCloudBackup(db);
    return c.json({ ok: true, ceoView: ceoViewProfile(db), weekly: shortsWeeklySettings(db) });
  });

  // 대표님: 주간 정리 긴 영상을 지금 기획 (요일·시간 기다리지 않고)
  app.post('/api/shorts/weekly/run', async (c) => {
    const db = loadDb();
    const res = maybeCreateWeeklyLongform(db, new Date(), { force: true });
    if (!res) return c.json({ error: '쇼츠 프로젝트가 없습니다.' }, 400);
    saveDb(db);
    await flushCloudBackup(db);
    if (res.skipped) return c.json({ ok: false, skipped: true, error: '이번 주 정리할 이슈가 2건 미만이거나 대본 담당이 없습니다.' }, 409);
    autoStartLiveMissionTasks(res.mission.id).catch(() => {});
    return c.json({ ok: true, taskId: res.task.id, topics: res.topics.length, state: sanitizeStateForClient(db) });
  });

  // 대표님: 후보 선택 → 대본 작업
  app.post('/api/shorts/candidates/:id/pick', async (c) => {
    const db = loadDb();
    const res = pickCandidate(db, c.req.param('id'));
    if (!res.ok) return c.json({ error: res.error }, 400);
    saveDb(db);
    await flushCloudBackup(db);
    autoStartLiveMissionTasks(res.mission.id).catch(() => {});
    return c.json({ ok: true, taskId: res.task.id, state: sanitizeStateForClient(db) });
  });

  // 대표님: 이번 뉴스 후보 그만 고르기 (남은 new 후보를 건너뛰고 다음 단계에 집중)
  app.post('/api/shorts/candidates/dismiss', async (c) => {
    const db = loadDb();
    const sh = ensureShorts(db);
    let dismissed = 0;
    for (const cand of sh.candidates) {
      if (cand.status === 'new') {
        cand.status = 'skipped';
        dismissed += 1;
      }
    }
    saveDb(db);
    await flushCloudBackup(db);
    return c.json({ ok: true, dismissed, state: sanitizeStateForClient(db) });
  });

  // 대표님: 제작 보류·실패 작업 다시 시도 (대본을 고쳤으면 다시 읽음)
  app.post('/api/shorts/jobs/:id/retry', async (c) => {
    const db = loadDb();
    const sh = ensureShorts(db);
    const job = sh.jobs.find((j) => j.id === c.req.param('id'));
    if (!job) return c.json({ error: '제작 작업을 찾을 수 없습니다.' }, 404);
    if (job.status === 'uploaded') return c.json({ error: '이미 업로드된 작업입니다.' }, 409);
    const task = db.tasks.find((t) => t.id === job.taskId);
    const script = job.script || (job.kind === 'weekly' ? parseWeeklyScript : parseShortsScript)(task?.output || '');
    if (!script) return c.json({ error: '대본에서 제작용 JSON 블록을 읽지 못했습니다. 대본을 수정 지시로 돌려주세요.' }, 400);
    job.script = script;
    job.status = 'queued';
    job.error = '';
    job.attempts = 0;
    job.updatedAt = new Date().toISOString();
    saveDb(db);
    await flushCloudBackup(db);
    kickShortsFactory(db.settings).catch(() => {});
    return c.json({ ok: true, state: sanitizeStateForClient(db) });
  });

  // 테스트·수동용: 결재 없이 승인된 대본을 바로 대기열에 넣기는 막고, 승인된 대본 작업만 재등록 허용
  app.post('/api/shorts/tasks/:id/queue', async (c) => {
    const db = loadDb();
    const task = db.tasks.find((t) => t.id === c.req.param('id'));
    if (!task?.shorts) return c.json({ error: '쇼츠 대본 작업이 아닙니다.' }, 400);
    if (task.status !== 'completed') return c.json({ error: '결재 승인된 대본만 제작할 수 있습니다.' }, 400);
    const job = queueShortsJob(db, task);
    saveDb(db);
    await flushCloudBackup(db);
    if (job?.status === 'queued') kickShortsFactory(db.settings).catch(() => {});
    return c.json({ ok: true, job });
  });
}
