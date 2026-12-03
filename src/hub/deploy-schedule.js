// hub/deploy-schedule.js: CEO Office(Render) 배포를 하루 1회(자정, 한국 시간)로 묶고, 급할 때는 설정의 "지금 배포"로 바로 배포
// 12/3 대표님: 배포마다 백업·재시작으로 전송량이 쌓이므로 머지는 바로 하되 배포는 자정에 한 번. 긴급하면 수동 배포.
//  - Render 서비스의 Auto-Deploy는 꺼 두고, 배포는 Render Deploy Hook(RENDER_DEPLOY_HOOK_URL, 비밀값)으로만 실행
//  - 지금 버전(RENDER_GIT_COMMIT)과 GitHub main을 비교해 쌓인 커밋이 있을 때만 배포
//  - 자정에 배포할 게 없으면 하루 1회 클라우드 백업만 (store.js dailyBackupIfDue)
import { appendLog, dailyBackupIfDue, loadDb, saveDb } from '../store.js';
import { getGithubRepoConfig } from '../it-devops.js';

export const SELF_REPO = 'alpinu83/ai-ceo-hub';
const KST = 9 * 3600 * 1000;
const PENDING_CACHE_MS = 10 * 60 * 1000;
const RETRIGGER_GUARD_MS = 5 * 60 * 1000;
let pendingCache = null;
let timer = null;

const hookUrl = () => String(process.env.RENDER_DEPLOY_HOOK_URL || '').trim();
const runningCommit = () => String(process.env.RENDER_GIT_COMMIT || '').trim();

/** 다음 자정(한국 시간) ms */
export function nextKstMidnight(now = Date.now()) {
  return Math.floor((now + KST) / 86400000) * 86400000 - KST + 86400000;
}

/** 지금 버전 이후 main에 쌓인 커밋 (10분 캐시) */
export async function pendingDeploy(db, { fresh = false } = {}) {
  const running = runningCommit();
  if (!fresh && pendingCache && Date.now() - pendingCache.at < PENDING_CACHE_MS && pendingCache.running === running) return pendingCache.value;
  const cfg = getGithubRepoConfig(db?.settings, { repo: SELF_REPO });
  let value = { running: running.slice(0, 7), ahead: null, commits: [], error: '' };
  if (!running) value.error = '지금 버전 정보 없음 (로컬 실행)';
  else if (!cfg?.enabled || !cfg.token) value.error = 'GitHub 토큰 없음';
  else {
    try {
      const res = await fetch(`https://api.github.com/repos/${cfg.repo}/compare/${encodeURIComponent(running)}...main`, {
        headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ai-ceo-hub' },
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) throw new Error(`GitHub API ${res.status}`);
      const data = await res.json();
      // 머지 커밋(부모 2개)은 빼고 실제 수정 커밋 제목만
      const commits = (Array.isArray(data.commits) ? data.commits : []).filter((c) => (c.parents || []).length < 2);
      value = {
        running: running.slice(0, 7),
        ahead: Number(data.ahead_by) || 0,
        commits: commits
          .slice(-10)
          .reverse()
          .map((c) => ({ sha: String(c.sha || '').slice(0, 7), title: String(c.commit?.message || '').split('\n')[0].slice(0, 100), at: c.commit?.committer?.date || '' })),
        error: ''
      };
    } catch (err) {
      value.error = String(err.message || err).slice(0, 120);
    }
  }
  pendingCache = { at: Date.now(), running, value };
  return value;
}

/** 설정 화면용 배포 상태 */
export function deployStatus(db) {
  const st = db?.settings?.deployState || {};
  return {
    hookConfigured: Boolean(hookUrl()),
    schedule: '매일 00:00 (한국 시간)',
    nextAt: new Date(nextKstMidnight()).toISOString(),
    lastTriggeredAt: st.lastTriggeredAt || null,
    lastTriggeredBy: st.lastTriggeredBy || '',
    lastReason: st.lastReason || '',
    lastResult: st.lastResult || '',
    lastBackup: st.lastBackup || null
  };
}

/** 배포 실행 (Render Deploy Hook). by: 'ceo' | 'schedule' */
export async function triggerDeploy({ by = 'ceo', reason = '' } = {}) {
  const url = hookUrl();
  if (!url) return { ok: false, error: '배포 훅(RENDER_DEPLOY_HOOK_URL)이 설정되지 않았습니다.' };
  const db = loadDb();
  const last = Date.parse(db.settings?.deployState?.lastTriggeredAt || '') || 0;
  if (Date.now() - last < RETRIGGER_GUARD_MS) return { ok: false, error: '방금 배포를 요청했습니다. 몇 분 뒤 다시 확인해 주세요.' };
  let result = '';
  try {
    const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(20000) });
    result = res.ok ? 'requested' : `HTTP ${res.status}`;
  } catch (err) {
    result = String(err.message || err).slice(0, 80);
  }
  const fresh = loadDb();
  fresh.settings = fresh.settings || {};
  fresh.settings.deployState = {
    ...(fresh.settings.deployState || {}),
    lastTriggeredAt: new Date().toISOString(),
    lastTriggeredBy: by,
    lastReason: String(reason).slice(0, 200),
    lastResult: result
  };
  appendLog(
    fresh,
    by === 'ceo' ? 'CEO' : '배포 일정',
    `CEO Office 배포 요청 (${by === 'ceo' ? '대표님 수동' : '자정 정기'}): ${result === 'requested' ? '요청됨' : result}${reason ? ` · ${String(reason).slice(0, 120)}` : ''}`,
    result === 'requested' ? 'info' : 'warning'
  );
  saveDb(fresh);
  pendingCache = null;
  return result === 'requested' ? { ok: true } : { ok: false, error: `배포 요청 실패: ${result}` };
}

/** 자정 작업: 쌓인 커밋이 있으면 배포(종료 직전 백업 포함), 없으면 하루 1회 백업만 */
export async function runMidnightJob() {
  const db = loadDb();
  const p = await pendingDeploy(db, { fresh: true });
  if (hookUrl() && p.ahead > 0) {
    return triggerDeploy({ by: 'schedule', reason: `쌓인 수정 ${p.ahead}건` });
  }
  const backup = await dailyBackupIfDue();
  const db2 = loadDb();
  db2.settings = db2.settings || {};
  db2.settings.deployState = { ...(db2.settings.deployState || {}), lastBackup: { at: new Date().toISOString(), result: backup } };
  saveDb(db2);
  return { ok: true, backup };
}

export function startDeployScheduler() {
  if (timer) clearTimeout(timer);
  const wait = Math.max(1000, nextKstMidnight() - Date.now());
  timer = setTimeout(() => {
    timer = null;
    runMidnightJob()
      .catch((err) => console.warn('midnight deploy job failed:', err.message))
      .finally(() => startDeployScheduler());
  }, wait);
  timer.unref?.();
}
