// hub/opinion-panel.js — 의견 패널 (v3 2단계, 12/2 대표님 결정)
// 피클·Cue·부이·인스팅스는 실행 담당이 아니라 여러 시각의 의견을 주는 패널. 같은 질문을 활성 봇에 동시에 묻고,
// 마감(기본 120분) 또는 전원 응답 시 팀장이 관점별로 취합. 늦거나 빠진 봇이 있어도 일이 멈추지 않음(늦은 답은 결과로만 저장).
import { appendLog, flushCloudBackup, loadDb, saveDb, uid } from '../store.js';
import { buildDispatchPrompt, writePanelSynthesis } from '../orchestrator.js';
import { isLeadPending } from '../lead-desk.js';
import { leadSay } from './missions.js';
import { registerDeliverable } from './task-results.js';

export const PANEL_BOT_IDS = ['agent_pickle', 'agent_cue', 'agent_vooy', 'agent_instinct'];
const DONE = new Set(['completed', 'rejected', 'cancelled', 'blocked']);

/** 패널을 취합할 때가 됐는지 (전원 응답 또는 마감 경과) — 순수 함수 */
export function panelReady(panel, tasks = [], now = Date.now()) {
  if (!panel || panel.status !== 'open') return false;
  const mine = tasks.filter((t) => (panel.taskIds || []).includes(t.id));
  if (mine.length && mine.every((t) => DONE.has(t.status))) return true;
  return now >= Date.parse(panel.deadlineAt || 0);
}

/** 이 마일스톤에 열려 있는 패널이 있는지 (라운드당 1개 제한) */
export function hasOpenPanel(db, missionId, milestoneId = '') {
  return (db.opinionPanels || []).some((p) => p.missionId === missionId && p.status === 'open' && (p.milestoneId || '') === (milestoneId || ''));
}

/** 활성 패널 봇들에게 같은 질문을 동시에 보냄. db를 바꾸기만 하고 저장은 호출한 쪽이 함 */
export function askOpinionPanel(db, mission, question, { deadlineMin = 120, milestoneId = '', source = 'lead' } = {}) {
  const q = String(question || '').trim().slice(0, 1500);
  if (!mission || !q) return null;
  const bots = PANEL_BOT_IDS.map((id) => (db.agents || []).find((a) => a.id === id && a.active && !a.retired)).filter(Boolean);
  if (!bots.length) return null;
  if (!Array.isArray(db.opinionPanels)) db.opinionPanels = [];
  const now = new Date();
  const panel = {
    id: uid('pnl'),
    missionId: mission.id,
    milestoneId: milestoneId || '',
    question: q,
    taskIds: [],
    status: 'open',
    source,
    deadlineAt: new Date(now.getTime() + Math.max(10, Number(deadlineMin) || 120) * 60000).toISOString(),
    createdAt: now.toISOString()
  };
  const deadlineKst = new Date(Date.parse(panel.deadlineAt) + 9 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');
  for (const ag of bots) {
    const task = {
      id: uid('tsk'),
      missionId: mission.id,
      phase: Number(mission.phase) || 1,
      title: ('[의견 패널] ' + q.split('\n')[0].slice(0, 70) + ' · ' + ag.name).slice(0, 140),
      description: '[의견 패널 질문] ' + q + '\n\n같은 질문을 다른 팀원도 받았습니다. 서로 보지 말고 당신의 관점·경험으로 답하세요. 근거(출처·수치·사례)를 함께 적고, 모르는 건 모른다고 쓰세요. 결론 1줄 + 근거 3개 이내.\n[마감] ' + deadlineKst + ' (KST) 전에 보내 주세요.',
      assigneeId: ag.id,
      domain: mission.domain,
      status: ag.connectionMode === 'bridge' || ag.connectionMode === 'mcp' ? 'awaiting_bridge' : 'queued',
      requiresApproval: false,
      category: 'opinion',
      needsCeo: 'none',
      panelId: panel.id,
      source: 'opinion_panel',
      estimatedCostKRW: 0,
      dispatchPrompt: '',
      output: '',
      executionModeUsed: '',
      ...(milestoneId ? { milestoneId } : {}),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString()
    };
    task.dispatchPrompt = buildDispatchPrompt(ag, task, mission, db);
    db.tasks.unshift(task);
    panel.taskIds.push(task.id);
  }
  db.opinionPanels.unshift(panel);
  db.opinionPanels = db.opinionPanels.slice(0, 60);
  appendLog(db, '총괄 팀장', '"' + mission.title + '" 의견 패널 시작(' + bots.map((b) => b.name).join(', ') + '): ' + q.slice(0, 80), 'info');
  leadSay(db, mission, '의견 패널', '같은 질문을 ' + bots.map((b) => '@' + b.name).join(' ') + '에게 동시에 물었습니다. 마감(' + deadlineKst + ')까지 들어온 의견을 관점별로 정리해 드리겠습니다.\n> ' + q.slice(0, 300));
  return panel;
}

/** 운영 틱(1분)마다: 취합할 패널을 팀장이 정리 */
export async function runOpinionPanels() {
  let db = loadDb();
  const ready = (db.opinionPanels || []).filter((p) => panelReady(p, db.tasks || [])).slice(0, 2);
  for (const p0 of ready) {
    const mission = db.missions.find((m) => m.id === p0.missionId);
    const answers = (p0.taskIds || []).map((id) => {
      const t = db.tasks.find((x) => x.id === id);
      const ag = t ? db.agents.find((a) => a.id === t.assigneeId) : null;
      return { name: ag?.name || t?.assigneeId || '팀원', output: t && t.status === 'completed' ? t.output : '' };
    });
    if (!mission) {
      p0.status = 'closed';
      saveDb(db);
      continue;
    }
    if (!answers.some((a) => a.output)) {
      p0.status = 'closed';
      p0.closedAt = new Date().toISOString();
      leadSay(db, mission, '의견 패널', '"' + p0.question.slice(0, 60) + '" 의견 패널은 마감까지 응답이 없어 닫았습니다.');
      saveDb(db);
      continue;
    }
    let out;
    try {
      out = await writePanelSynthesis({ mission, panel: p0, answers, agents: db.agents, settings: db.settings });
    } catch (err) {
      if (isLeadPending(err)) continue; // 팀장 업무함에서 정리 중
      console.warn('opinion panel synthesis failed:', err.message);
      continue;
    }
    db = loadDb();
    const p = (db.opinionPanels || []).find((x) => x.id === p0.id);
    const m = db.missions.find((x) => x.id === p0.missionId);
    if (!p || !m || p.status !== 'open') continue;
    const answered = answers.filter((a) => a.output).map((a) => a.name);
    const missing = answers.filter((a) => !a.output).map((a) => a.name);
    const text = [
      '## 의견 패널 취합: ' + p.question.slice(0, 120),
      '응답: ' + (answered.join(', ') || '-') + (missing.length ? ' · 미응답: ' + missing.join(', ') : ''),
      '',
      out.synthesis,
      out.consensus?.length ? '\n**공통 의견**\n' + out.consensus.map((x) => '- ' + x).join('\n') : '',
      out.disagreements?.length ? '\n**갈리는 의견**\n' + out.disagreements.map((x) => '- ' + x).join('\n') : '',
      out.recommendation ? '\n**팀장 권고** ' + out.recommendation : ''
    ]
      .filter(Boolean)
      .join('\n');
    const nowIso = new Date().toISOString();
    const synth = {
      id: uid('tsk'),
      missionId: m.id,
      phase: Number(m.phase) || 1,
      ...(p.milestoneId ? { milestoneId: p.milestoneId } : {}),
      title: '[의견 패널 취합] ' + p.question.split('\n')[0].slice(0, 80),
      description: '의견 패널 답변을 팀장이 관점별로 취합한 문서',
      assigneeId: m.leadAgentId || 'agent_gemini_neon',
      domain: m.domain,
      status: 'completed',
      requiresApproval: false,
      category: 'opinion',
      needsCeo: 'none',
      estimatedCostKRW: 0,
      dispatchPrompt: '',
      output: text,
      executionModeUsed: 'lead:' + (out.planner || ''),
      source: 'lead_synthesis',
      panelId: p.id,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    db.tasks.unshift(synth);
    registerDeliverable(db, m, synth, { name: '총괄 팀장 (의견 패널)' });
    p.status = 'done';
    p.synthesizedAt = nowIso;
    p.synthesisTaskId = synth.id;
    leadSay(db, m, '의견 패널 취합', text.slice(0, 1800));
    saveDb(db);
    await flushCloudBackup(db);
  }
}
