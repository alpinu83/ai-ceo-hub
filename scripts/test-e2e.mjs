import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const TEST_PORT = 3599;
// CI에는 AI 엔진이 없으므로 팀장 검수는 예전처럼 통과로 둠 (운영에서는 엔진 없음·오류 = 검수 보류)
process.env.CEO_HUB_REVIEW_FAIL_OPEN = process.env.CEO_HUB_REVIEW_FAIL_OPEN || '1';
const BASE = `http://127.0.0.1:${TEST_PORT}`;

// 12/3 대역폭: 서버는 POST 응답의 전체 state를 기본으로 뺌(stateOmitted). 기존 테스트는 res.state를 읽으므로
// 헤더를 따로 정하지 않은 테스트 요청에는 x-want-state: full을 붙여 예전 응답을 받음 (새 정책 자체는 아래 45번에서 rawFetch로 검증)
const rawFetch = globalThis.fetch;
globalThis.fetch = (input, opts = {}) => {
  const h = new Headers(opts.headers || {});
  if (!h.has('x-want-state') && !h.has('x-state') && !h.has('x-state-have')) h.set('x-want-state', 'full');
  return rawFetch(input, { ...opts, headers: h });
};

async function waitForServer(retries = 30) {
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server did not become healthy in time');
}

async function runTests() {
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(TEST_PORT), TELEGRAM_POLLING: 'false', SHORTS_HOOK_TOKEN: 'ci-shorts-token', CEO_HUB_REVIEW_FAIL_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer();

    // 1. Health check & static + vendor bundles
    const health = await (await fetch(`${BASE}/api/health`)).json();
    assert.equal(health.ok, true, 'health.ok should be true');

    for (const p of [
      '/',
      '/styles.css',
      '/app.js',
      '/manifest.webmanifest',
      '/sw.js',
      '/icons/icon-192.png',
      '/icons/icon-512.png',
      '/vendor/marked.umd.js',
      '/vendor/lucide.min.js'
    ]) {
      const r = await fetch(`${BASE}${p}`);
      assert.equal(r.status, 200, `GET ${p} must return 200`);
    }

    // 2. Open-source stack & deploy exports
    const oss = await (await fetch(`${BASE}/api/oss-stack`)).json();
    assert.ok(oss.builtIn.length >= 4, 'builtIn OSS stack must have >=4 entries');
    for (const exp of ['litellm', 'docker-compose', 'railway', 'render']) {
      const r = await fetch(`${BASE}/api/exports/${exp}`);
      assert.equal(r.status, 200, `Export ${exp} must return 200`);
    }

    // 3. Initial state & reset
    const resetRes = await (await fetch(`${BASE}/api/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'RESET-ALL-DATA' }) })).json();
    const mcpToken = resetRes.state.settings.mcpToken;
    assert.equal(resetRes.state.agents.length, 16, 'default org chart has 16 agents (11 core + 3 IT legacy + Aside·AGY dev team)');

    // 4. Create mission & parallel run-all
    const created = await (
      await fetch(`${BASE}/api/missions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'CI 자동화 검증 미션',
          domain: 'business',
          costPolicy: 'balanced',
          directive: '제안서 초안을 만들고 매일 아침 경쟁사 브리핑 세팅하고 식당 예약 준비해줘'
        })
      })
    ).json();
    assert.ok(created.tasks.length >= 3, 'lead should decompose directive into >=3 tasks');

    const runAll = await (
      await fetch(`${BASE}/api/missions/${created.mission.id}/run-all`, { method: 'POST' })
    ).json();
    assert.ok(runAll.ranCount >= 3, 'run-all should execute queued tasks');

    // 5. Official @modelcontextprotocol/sdk Streamable HTTP tests
    const mcpHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${mcpToken}`
    };

    const toolsRes = await (
      await fetch(`${BASE}/api/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
    ).json();
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      'get_company_brief',
      'list_my_tasks',
      'submit_task_result',
      'request_ceo_approval',
      'list_outsourcing_requests',
      'claim_outsourcing_request',
      'get_outsourcing_request',
      'submit_outsourcing_result',
      'request_ceo_action',
      'pass_outsourcing_request',
      'request_aside_review',
      'request_aside_task',
      'list_lead_jobs',
      'claim_lead_job',
      'submit_lead_job'
    ]);

    // MCP는 토큰 필수 (헤더 없음·가짜 토큰·가짜 ?token= 모두 거부, 올바른 ?token=은 통과)
    const mcpBody = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} });
    const plainHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    assert.equal((await fetch(`${BASE}/api/mcp`, { method: 'POST', headers: plainHeaders, body: mcpBody })).status, 401, 'MCP without token must be rejected');
    assert.equal((await fetch(`${BASE}/api/mcp?token=bogus`, { method: 'POST', headers: plainHeaders, body: mcpBody })).status, 401, 'MCP with wrong query token must be rejected');
    assert.equal((await fetch(`${BASE}/api/mcp`, { method: 'POST', headers: { ...plainHeaders, Authorization: 'Bearer bogus' }, body: mcpBody })).status, 401, 'MCP with wrong bearer must be rejected');
    assert.equal((await fetch(`${BASE}/api/mcp?token=${encodeURIComponent(mcpToken)}`, { method: 'POST', headers: plainHeaders, body: mcpBody })).status, 200, 'MCP with query token must work');

    const briefRes = await (
      await fetch(`${BASE}/api/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_company_brief', arguments: {} }
        })
      })
    ).json();
    const brief = JSON.parse(briefRes.result.content[0].text);
    assert.ok(brief.pendingApprovals >= 1, 'should report pending approvals via MCP');

    // 6. CEO approval decision updates status
    const pendingApr = runAll.state.approvals.find((a) => a.status === 'pending');
    assert.ok(pendingApr, 'must have a pending approval');
    const decRes = await (
      await fetch(`${BASE}/api/approvals/${pendingApr.id}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', ceoNote: 'CI 테스트 승인' })
      })
    ).json();
    assert.equal(decRes.approval.status, 'approved');
    const reDecide = await fetch(`${BASE}/api/approvals/${pendingApr.id}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approved' }) });
    assert.equal(reDecide.status, 409, 'already decided approvals are not processed twice');

    // 6-1. 홈 "대표님이 하실 일" 보류 작업 결정 API: 잘못된 값은 거부, 보류가 아닌 작업은 건너뜀(상태 그대로)
    const decideTaskId = created.tasks[0].id;
    const badDecision = await fetch(`${BASE}/api/tasks/ceo-decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskIds: [decideTaskId], action: 'nope' }) });
    assert.equal(badDecision.status, 400, 'unknown CEO decision must be rejected');
    const emptyDecision = await fetch(`${BASE}/api/tasks/ceo-decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskIds: [], action: 'retry' }) });
    assert.equal(emptyDecision.status, 400, 'CEO decision without tasks must be rejected');
    const beforeStatus = (await (await fetch(`${BASE}/api/state`)).json()).tasks.find((t) => t.id === decideTaskId)?.status;
    const notBlocked = await (
      await fetch(`${BASE}/api/tasks/ceo-decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskIds: [decideTaskId], action: 'drop', feedback: 'CI' }) })
    ).json();
    assert.equal(notBlocked.ok, true);
    assert.equal(notBlocked.done.length, 0, 'only blocked tasks can be decided');
    assert.equal(notBlocked.skipped.length, 1, 'non-blocked task is skipped');
    assert.equal(notBlocked.state.tasks.find((t) => t.id === decideTaskId)?.status, beforeStatus, 'skipped task status must not change');

    // 6-2. 외주 요청별 "AGY 수정 + Aside 검수" 협업 선택 → 코드 요청·Antigravity 지정·협업 표시
    const collabRes = await (
      await fetch(`${BASE}/api/outsourcing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'CI 협업 선택', goal: 'CI에서 협업 선택이 저장되는지 확인합니다.', kind: 'task', worker: 'agy_aside' }) })
    ).json();
    assert.equal(collabRes.request.kind, 'code', 'AGY+Aside collaboration is a code request');
    assert.equal(collabRes.request.pinnedWorker, 'antigravity', 'collaboration starts with Antigravity');
    assert.equal(collabRes.request.codeWorkflow, 'agy_then_aside', 'collaboration flag stored on request');
    const collabList = await (await fetch(`${BASE}/api/outsourcing?status=active&token=${encodeURIComponent(mcpToken)}`)).json();
    const collabRow = (collabList.requests || []).find((r) => r.id === collabRes.request.id);
    if (collabRow) assert.equal(collabRow.codeWorkflow, 'agy_then_aside', 'list exposes codeWorkflow');
    await fetch(`${BASE}/api/outsourcing/${collabRes.request.id}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

    // 6-3. 팀장 업무함: 목록·근무 상태 (CI에는 대기 일이 없어도 응답 형식 확인)
    const leadDesk = await (await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&token=${encodeURIComponent(mcpToken)}`)).json();
    assert.equal(typeof leadDesk.count, 'number', 'lead desk returns count');
    assert.equal(leadDesk.status.onDuty, 'agy_lead', 'polling as agy_lead marks AGY on duty');
    const badClaim = await fetch(`${BASE}/api/lead-jobs/ldj_none/claim?token=${encodeURIComponent(mcpToken)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'agy_lead' }) });
    assert.equal(badClaim.status, 400, 'unknown lead job claim is rejected');
    // 기존 Gemini API 팀장은 비상 대기 역할이고, 완전 휴직시켜도 실무 배정·팀장 슬롯이 깨지지 않아야 함
    const pauseLeadRes = await (
      await fetch(`${BASE}/api/agents/agent_gemini_neon`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: false })
      })
    ).json();
    assert.equal(pauseLeadRes.agent.active, false, 'legacy API lead can be paused cleanly');
    assert.ok(pauseLeadRes.agent.roleTitle.includes('비상 대기'), 'legacy API lead roleTitle must indicate standby');
    const pausedMission = await (
      await fetch(`${BASE}/api/missions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '팀장 대기 확인 테스트', directive: '경쟁 사이트 현황을 조사하고 체크리스트를 정리해 주세요.', domain: 'business' })
      })
    ).json();
    assert.equal(pausedMission.mission.leadAgentId, 'agent_gemini_neon', 'leadAgentId stays on lead slot even when legacy API lead is paused');
    assert.ok((pausedMission.tasks || []).every((t) => t.assigneeId !== 'agent_gemini_neon'), 'legacy API lead must never receive worker tasks');
    await fetch(`${BASE}/api/missions/${pausedMission.mission.id}`, { method: 'DELETE' });
    await fetch(`${BASE}/api/agents/agent_gemini_neon`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true })
    });

    // 7. Team Lead final synthesis
    const synthRes = await (
      await fetch(`${BASE}/api/missions/${created.mission.id}/synthesize`, { method: 'POST' })
    ).json();
    assert.ok(synthRes.report.length > 50, 'synthesized executive report should be non-empty');

    // 8. Live Office Chat & Team Standup tests
    const beforeQuickMissions = (await (await fetch(`${BASE}/api/state`)).json()).missions.length;
    const quickRes = await (
      await fetch(`${BASE}/api/chat/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '앞으로 모든 보고서 첫 줄에 핵심 결론을 적어줘', missionId: '', quickOrder: true })
      })
    ).json();
    assert.equal(quickRes.state.missions.length, beforeQuickMissions, 'quickOrder (전체 시스템) must NOT create a new standalone mission');
    assert.ok((quickRes.intake?.note || quickRes.memoryNote || '').length > 0, 'quickOrder must record directive/intervention note');

    const leadOnlyChat = await (
      await fetch(`${BASE}/api/chat/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '현재 진행 상황 알려줘', missionId: created.mission.id })
      })
    ).json();
    assert.equal(leadOnlyChat.replies.length, 1, 'general CEO chat without @mention should get 1 concise Team Lead reply');

    const chatRes = await (
      await fetch(`${BASE}/api/chat/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@피클 @Groq 진행 상황 공유해줘', missionId: created.mission.id })
      })
    ).json();
    assert.ok(chatRes.replies.length >= 2, 'explicit multi-@mention chat should produce multi-agent replies');

    // 8b. CEO global directives + company memory shared by every AI agent, and the Team Lead follow-up run
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const setRes = await (
      await fetch(`${BASE}/api/settings`, {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify({ globalDirectives: '테스트 지침: 끝나면 먼저 보고', leadEngine: { maxAutoRounds: 1, followUpMinutes: 15 } })
      })
    ).json();
    assert.equal(setRes.state.settings.globalDirectives, '테스트 지침: 끝나면 먼저 보고', 'global directives must be saved');
    assert.equal(setRes.state.settings.leadEngine.maxAutoRounds, 1, 'lead engine settings must be saved');
    const memAdd = await (
      await fetch(`${BASE}/api/memory`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ text: '배포 전에는 모바일 화면을 확인한다', missionId: created.mission.id })
      })
    ).json();
    assert.ok(memAdd.fact?.id, 'memory fact must be created');
    const memView = await (await fetch(`${BASE}/api/memory?missionId=${created.mission.id}`)).json();
    assert.ok(memView.context.includes('테스트 지침'), 'company context must include global directives');
    assert.ok(memView.context.includes('모바일 화면'), 'company context must include remembered facts');
    assert.ok(memView.facts.some((f) => f.kind === 'decision'), 'CEO approval decisions must be remembered');
    const memDel = await (await fetch(`${BASE}/api/memory/${memAdd.fact.id}`, { method: 'DELETE' })).json();
    assert.equal(memDel.ok, true, 'memory fact must be deletable');
    const followRes = await (await fetch(`${BASE}/api/lead/follow-up`, { method: 'POST' })).json();
    assert.equal(followRes.ok, true, 'team lead follow-up must run');

    // 8c. AI skills: catalog, task-based selection, custom skill, review settings
    const skillCat = await (await fetch(`${BASE}/api/skills`)).json();
    assert.ok(skillCat.builtin.length >= 8, 'built-in skill library must be available');
    const prevCode = await (
      await fetch(`${BASE}/api/skills/preview`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ title: '푸터 저작권 문구 추가', description: 'HTML 푸터 코드 수정', agentId: 'agent_it_dev' })
      })
    ).json();
    assert.ok(prevCode.skills.some((s) => s.id === 'code_patch'), 'code tasks must get the code_patch skill');
    assert.ok(prevCode.skills.some((s) => s.id === 'core_operating'), 'core skill always applies');
    const prevTax = await (
      await fetch(`${BASE}/api/skills/preview`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ title: '양도소득세 계산기 세율 점검' })
      })
    ).json();
    assert.ok(prevTax.skills.some((s) => s.id === 'korean_tax_accuracy'), 'tax tasks must get the tax accuracy skill');
    const customRes = await (
      await fetch(`${BASE}/api/skills/custom`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ name: '브랜드 톤', keywords: '블로그, 카피', instructions: '1. 존댓말 2. 문장은 짧게' })
      })
    ).json();
    assert.ok(customRes.skill?.id, 'custom skill must be created');
    const prevCustom = await (
      await fetch(`${BASE}/api/skills/preview`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ title: '블로그 카피 작성' }) })
    ).json();
    assert.ok(prevCustom.skills.some((s) => s.id === customRes.skill.id), 'custom skill must be selected by its keywords');
    const skillSet = await (
      await fetch(`${BASE}/api/settings`, {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify({
          skills: { reviewMode: 'always', minScore: 9 },
          leadEngine: { maxAutoRounds: 2 },
          telegram: { notify: { reports: false, quiet: { enabled: true, start: '23:00', end: '07:30' } } }
        })
      })
    ).json();
    assert.equal(skillSet.state.settings.skills.reviewMode, 'always', 'review mode must be saved');
    assert.equal(skillSet.state.settings.leadEngine.maxAutoRounds, 2, 'lead engine settings must be saved');
    assert.equal(skillSet.state.settings.telegram.notify.reports, false, 'telegram report toggle must be saved');
    assert.equal(skillSet.state.settings.telegram.notify.quiet.end, '07:30', 'quiet hours must be saved');
    await fetch(`${BASE}/api/skills/custom/${customRes.skill.id}`, { method: 'DELETE' });

    // 8d. GA4 · Search Console read-only integration: not configured by default, rejects malformed keys
    const analyticsRes = await (await fetch(`${BASE}/api/analytics`)).json();
    assert.equal(analyticsRes.status.hasKey, false, 'analytics must be unconfigured by default');
    assert.equal(analyticsRes.text, '', 'no analytics context without a key');
    const badKey = await fetch(`${BASE}/api/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ providers: { googleData: { apiKey: 'not-json', ga4PropertyId: '123' } } })
    });
    assert.equal(badKey.status, 400, 'malformed service account key must be rejected');
    const goodCfg = await (
      await fetch(`${BASE}/api/settings`, {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify({ providers: { googleData: { ga4PropertyId: '565386086', searchConsoleSite: 'https://korea-tax-cal.com/' } } })
      })
    ).json();
    assert.equal(goodCfg.state.settings.providers.googleData.ga4PropertyId, '565386086', 'GA4 property id must be saved');

    // 8e. Mission scope (focus / excluded work) is saved and shown to every AI call for that mission
    const scopeRes = await (
      await fetch(`${BASE}/api/missions/${created.mission.id}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ scope: { focus: '새 수익 파이프라인', exclude: ['korea-tax-cal', '세금계산기'] } })
      })
    ).json();
    const scoped = scopeRes.state.missions.find((m) => m.id === created.mission.id);
    assert.deepEqual(scoped.scope.exclude, ['korea-tax-cal', '세금계산기'], 'mission scope must be saved');
    const scopedCtx = await (await fetch(`${BASE}/api/memory?missionId=${created.mission.id}`)).json();
    assert.ok(scopedCtx.context.includes('하지 말 것'), 'mission scope must be in the AI context');

    // 8f. Mission goal (metric / target / deadline) is saved and becomes the yardstick in every AI call
    const goalRes = await (
      await fetch(`${BASE}/api/missions/${created.mission.id}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ goal: { objective: '첫 수익', metric: '월 수익', unit: '원', current: 0, baseline: 0, target: 1000000, deadline: '2027-03-31' } })
      })
    ).json();
    const goaled = goalRes.state.missions.find((m) => m.id === created.mission.id);
    assert.equal(goaled.goal.target, 1000000, 'mission goal must be saved');
    const goalCtx = await (await fetch(`${BASE}/api/memory?missionId=${created.mission.id}`)).json();
    assert.ok(goalCtx.context.includes('남은 차이'), 'mission goal must be in the AI context');

    const standupRes = await (
      await fetch(`${BASE}/api/missions/${created.mission.id}/standup`, { method: 'POST' })
    ).json();
    assert.ok(standupRes.turns.length >= 4, 'standup should generate multi-turn team conversation');

    // 9. Telegram webhook endpoint responds gracefully
    const tgRes = await fetch(`${BASE}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ update_id: 999 })
    });
    assert.equal(tgRes.status, 200, 'Telegram webhook should acknowledge updates with 200');

    // 9-1. 결재 성과품 묶음 (텔레그램 📎 버튼·/doc 명령이 파일로 보내는 문서)
    const { buildApprovalDeliverable } = await import('../src/hub/deliverables.js');
    const fakeDb = {
      missions: [{ id: 'msn_t', title: '테스트 업무', deliverables: [{ taskId: 'tsk_t2' }] }],
      agents: [{ id: 'agent_t', name: '기획 팀원' }],
      tasks: [
        { id: 'tsk_t1', title: '랜딩 시안', assigneeId: 'agent_t', output: '# 시안\n헤드라인 A/B' },
        { id: 'tsk_t2', title: '실행 계획서', output: '1주차: 색인 요청' }
      ],
      outsourcing: [{ id: 'OUT-T', title: '자문', approvalId: 'apr_t1', result: { by: 'aside', summary: '수정 후 승인', document: '근거 문서' } }],
      approvals: [
        { id: 'apr_t1', missionId: 'msn_t', taskId: 'tsk_t1', title: '랜딩 시안 승인', summary: '요약', proposedAction: '게시', status: 'pending' },
        { id: 'apr_t2', missionId: 'msn_t', kind: 'stage_gate', title: '관문', summary: 's', status: 'pending' },
        { id: 'apr_t3', missionId: 'msn_t', kind: 'next_phase', title: '다음 단계', summary: 's', proposedSteps: ['A', 'B'], kpi: '노출 100', status: 'pending' },
        { id: 'apr_t4', missionId: 'msn_t', title: '요약만', summary: 's', status: 'pending' }
      ]
    };
    const d1 = buildApprovalDeliverable(fakeDb, 'apr_t1');
    assert.ok(d1.markdown.includes('헤드라인 A/B') && d1.markdown.includes('근거 문서'), 'task output and outsourcing result must be bundled');
    assert.equal(d1.sectionCount, 2);
    assert.equal(d1.filename, 'deliverable-apr_t1.md');
    assert.ok(buildApprovalDeliverable(fakeDb, 'apr_t2').markdown.includes('1주차: 색인 요청'), 'stage gate must bundle mission deliverables');
    assert.ok(buildApprovalDeliverable(fakeDb, 'apr_t3').markdown.includes('노출 100'), 'next phase plan must be included');
    assert.equal(buildApprovalDeliverable(fakeDb, 'apr_t4').sectionCount, 0, 'summary-only approval has nothing to attach');
    assert.equal(buildApprovalDeliverable(fakeDb, 'nope'), null);

    // 9-2. 팀장 완료 보고 가독성 + 체크리스트 인라인 추출 + 성과품 번들 검증
    const { buildCompletionReport, extractChecklistItems } = await import('../src/lead-engine.js');
    const { buildReportDeliverableBundle } = await import('../src/hub/deliverables.js');
    const sampleShortsOutput = [
      '# 유튜브 쇼츠 제작 프로세스 내재화 기획',
      '외주 편집비 0원을 전제로 AI 3단계 파이프라인을 구축합니다.',
      '',
      '## 대표님 실행 체크리스트',
      '- [ ] 유튜브 채널 개설 및 업로드 권한 확인',
      '- [ ] AI 영상 편집 도구 계정 연결 확정',
      '- [ ] 첫 주 쇼츠 주제 3건 승인'
    ].join('\n');
    const extractedCk = extractChecklistItems(sampleShortsOutput);
    assert.equal(extractedCk.length, 3, 'should extract all 3 checklist items');

    // 9-2-1. 대표님 체크리스트 정제: 완료([x])·해당 없음·표 헤더·개발 기술 항목 제외, 대표님 핵심 항목만 최대 5건
    const { refineChecklistItems, CHECKLIST_CORE_MAX } = await import('../src/lead-engine.js');
    const noisyOutput = [
      '## 대표님 확인 · 실행 체크리스트',
      '- [x] 쇼츠 3편 실측 조회수 수집 완료',
      '- [X] 채널 기본 정보 확인 완료',
      '- ✅ 썸네일 시안 2종 제작',
      '- [ ] 전화/국내 플랫폼 확인 항목: 해당 없음',
      '- [ ] [대표님/개발팀 확인] 토스 콘솔 앱 등록 정보 최종 확인',
      '- [ ] [대표님 승인 후 실행] 첫 쇼츠 업로드 일정 확정',
      '- [ ] SSR 금지 및 CSR/SSG 구성 유지',
      '- [ ] eval 사용 금지',
      '',
      '| 검수 영역 | 필수 준수 항목 요약 |',
      '| --- | --- |',
      '| 식별키·보안·안정성 | eval/WebView/SSR 금지 |',
      '| 업로드 계정 | 유튜브 계정 2단계 인증 로그인 확인 |'
    ].join('\n');
    const refinedCk = extractChecklistItems(noisyOutput);
    const refinedJoined = refinedCk.join('\n');
    assert.ok(refinedCk.some((c) => c.includes('[대표님/개발팀 확인] 토스 콘솔 앱 등록 정보 최종 확인')), '[대표님/개발팀 확인] item must be kept');
    assert.ok(refinedCk.some((c) => c.includes('[대표님 승인 후 실행] 첫 쇼츠 업로드 일정 확정')), '[대표님 승인 후 실행] item must be kept');
    assert.ok(!/실측 조회수|채널 기본 정보|썸네일 시안/.test(refinedJoined), 'completed [x]/✅ items must be excluded');
    assert.ok(!refinedJoined.includes('해당 없음'), "'해당 없음' items must be excluded");
    assert.ok(!refinedJoined.includes('검수 영역') && !refinedJoined.includes('필수 준수 항목 요약'), 'table header row must be excluded');
    assert.ok(!/SSR 금지|eval/.test(refinedJoined), 'dev-team technical rules (SSR 금지, eval) must be excluded');
    assert.ok(refinedCk.length <= CHECKLIST_CORE_MAX && CHECKLIST_CORE_MAX === 5, 'checklist must show at most 5 core items');
    assert.ok(refinedCk[0].startsWith('[대표님'), 'CEO decision items must be sorted first');
    assert.equal(extractChecklistItems('- [x] 끝난 일\n- [X] 이미 처리됨').length, 0, 'all-completed output yields no CEO checklist');
    const legacyStored = ['검수 영역 — 필수 준수 항목 요약', '전화/국내 플랫폼 확인 항목: 해당 없음', '식별키·보안·안정성 — eval/WebView/SSR 금지', '구분 — 내용', 'N/A', '유튜브 채널 개설 및 업로드 권한 확인'];
    assert.deepEqual(refineChecklistItems(legacyStored), ['유튜브 채널 개설 및 업로드 권한 확인'], 'legacy stored checklist must be refined with the same rules');
    const manyCk = Array.from({ length: 9 }, (_, i) => `- [ ] 참고 항목 ${i + 1}번 검토`).join('\n');
    assert.equal(extractChecklistItems(manyCk, 10).length, 5, 'even large maxItems must cap at 5 core items');
    const legacyDb = {
      missions: [{ id: 'msn_l', title: '레거시 결재' }],
      agents: [],
      tasks: [{ id: 'tsk_l1', missionId: 'msn_l', title: '실측 결과', status: 'completed', output: '## 체크리스트\n- [x] 쇼츠 3편 실측 조회수 수집 완료\n- [ ] 유튜브 계정 로그인 확인' }],
      outsourcing: [],
      approvals: [{ id: 'apr_l1', missionId: 'msn_l', taskId: 'tsk_l1', title: '레거시', summary: 's', status: 'pending', checklist: ['쇼츠 3편 실측 조회수 수집 완료', '검수 영역 — 필수 준수 항목 요약', '전화/국내 플랫폼 확인 항목: 해당 없음', '유튜브 계정 로그인 확인'] }]
    };
    const { buildApprovalDeliverable: buildAprDocL, enrichApprovalDeliverables: enrichL } = await import('../src/hub/deliverables.js');
    const legacyDoc = buildAprDocL(legacyDb, 'apr_l1');
    assert.deepEqual(legacyDoc.checklist, ['유튜브 계정 로그인 확인'], 'stored legacy checklist must not re-expose completed/N.A./header items in deliverable');
    const legacyEnrich = enrichL(legacyDb, legacyDb.approvals[0]);
    assert.ok(legacyEnrich.changed, 'enrich should rewrite a noisy stored checklist');
    assert.deepEqual(legacyDb.approvals[0].checklist, ['유튜브 계정 로그인 확인'], 'enrich must refine stored apr.checklist consistently');
    const repDb = {
      missions: [{ id: 'msn_s', title: '유튜브 쇼츠', finalReport: '가이드라인 수립이 완료되었습니다.\n실행 환경 확정이 필요합니다.' }],
      agents: [{ id: 'ag_q', name: 'Qwen 3.8 (Groq)' }],
      tasks: [{ id: 'tsk_s1', missionId: 'msn_s', assigneeId: 'ag_q', title: '유튜브 쇼츠 제작 프로세스 내재화 기획', status: 'completed', output: sampleShortsOutput, updatedAt: new Date().toISOString() }],
      approvals: []
    };
    const rep = buildCompletionReport(repDb, 'msn_s', ['tsk_s1'], {
      attachedApprovalTitle: '[성과품·체크리스트 확인] 유튜브 쇼츠',
      telegramDocIncluded: true
    });
    assert.ok(rep.text.includes('☑️ 대표님 확인 · 실행 체크리스트'), 'report should include checklist heading');
    assert.ok(rep.text.includes('- [ ] 유튜브 채널 개설 및 업로드 권한 확인'), 'report should inline checklist items');
    assert.ok(rep.text.includes('결재함 첨부 완료'), 'report should mention approval attachment');
    assert.ok(rep.telegramHtml.includes('<b>📌 완료된 작업</b>') && rep.telegramHtml.includes('☐ 유튜브 채널 개설'), 'telegramHtml should format bold headings and checkboxes');
    assert.equal(rep.reviewTasks.length, 1, 'deliverable task should be flagged for CEO review');
    const bundle = buildReportDeliverableBundle(repDb, repDb.missions[0], rep.reviewTasks, rep.checklistItems);
    assert.ok(bundle && bundle.markdown.includes('유튜브 채널 개설') && bundle.markdown.includes('AI 3단계 파이프라인'), 'report deliverable bundle should include checklist and full draft');

    // 9-3. 모든 결재 유형(일반 업무·관문·다음 단계)에 성과품·체크리스트 자동 첨부 검증
    const { enrichApprovalDeliverables } = await import('../src/hub/deliverables.js');
    const univDb = {
      missions: [{ id: 'msn_u', title: '앱인토스 런칭', deliverables: [{ taskId: 'tsk_u1' }] }],
      agents: [{ id: 'ag_u', name: '전략 팀원' }],
      tasks: [
        { id: 'tsk_u1', missionId: 'msn_u', milestoneId: 'ms_1', assigneeId: 'ag_u', title: '미니앱 기획서 및 심사 시안', status: 'completed', output: '## 핵심 기획\n앱인토스 미니앱 초안\n## 체크리스트\n- [ ] 사업자 등록증 업로드\n- [ ] 토스 콘솔 심사 제출', updatedAt: new Date().toISOString() }
      ],
      outsourcing: [],
      approvals: [
        { id: 'apr_u_gate', missionId: 'msn_u', milestoneId: 'ms_1', kind: 'stage_gate', title: '[관문 결재] 기획 확정', summary: '관문 요약', status: 'pending' },
        { id: 'apr_u_next', missionId: 'msn_u', kind: 'next_phase', title: '다음 단계 제안', summary: '제안 요약', proposedDirective: '개발 착수', status: 'pending' }
      ]
    };
    const eg = enrichApprovalDeliverables(univDb, univDb.approvals[0]);
    assert.ok(eg.changed && univDb.approvals[0].taskIds.includes('tsk_u1'), 'stage_gate must auto-attach milestone deliverables');
    assert.ok(univDb.approvals[0].checklist.includes('사업자 등록증 업로드'), 'stage_gate must auto-extract checklist items');
    assert.ok(eg.deliverable.sectionCount >= 2 && eg.deliverable.markdown.includes('앱인토스 미니앱 초안'), 'deliverable bundle must include checklist + full draft');
    const en = enrichApprovalDeliverables(univDb, univDb.approvals[1]);
    assert.ok(univDb.approvals[1].taskIds.includes('tsk_u1') && en.deliverable.markdown.includes('토스 콘솔 심사 제출'), 'next_phase approval must also auto-attach mission deliverables & checklist');

    // 9-4. 코드 PR·개발 설계·시스템 개선·일반 단독 결재에는 무관한 미션 성과품(쇼츠 대본 등)을 자동 첨부하지 않고, 예전에 잘못 붙은 항목은 정리
    const shortsDraftOut =
      '## 쇼츠 대본 초안\n국회 예산안 처리 논란 쇼츠 대본 초안입니다. 장면 1~5 자막과 배경 키워드, 출처 기사 링크를 정리했습니다.\n## 체크리스트\n- [ ] 쇼츠 대본 최종 문구 대표님 확인';
    const codeAprDb = {
      missions: [{ id: 'msn_sh', title: '유튜브 쇼츠', mode: 'project', deliverables: [{ taskId: 'tsk_sh1' }, { taskId: 'tsk_sh2' }] }],
      agents: [],
      tasks: [
        { id: 'tsk_sh1', missionId: 'msn_sh', title: '쇼츠 대본 작성 1', status: 'completed', output: shortsDraftOut, updatedAt: new Date().toISOString() },
        { id: 'tsk_sh2', missionId: 'msn_sh', title: '쇼츠 대본 작성 2', status: 'completed', output: shortsDraftOut, updatedAt: new Date().toISOString() },
        { id: 'tsk_dev1', missionId: 'msn_sh', title: '코드 반영 결정 업무', status: 'completed', output: '팀 결정: 결재 카드 첨부 영역 정리', updatedAt: new Date().toISOString() }
      ],
      outsourcing: [{ id: 'OUT-PR1', taskId: '' }],
      approvals: [
        { id: 'apr_pr_new', kind: 'it_pr_merge', missionId: 'msn_sh', taskId: '', taskIds: [], prUrl: 'https://github.com/alpinu83/ai-ceo-hub/pull/901', prNumber: 901, outsourceId: 'OUT-PR1', title: '[개발팀 · Aside] PR #901', summary: '코드 PR', status: 'pending' },
        { id: 'apr_pr_old', kind: 'it_pr_merge', missionId: 'msn_sh', taskId: '', taskIds: ['tsk_sh1', 'tsk_sh2'], prUrl: 'https://github.com/alpinu83/ai-ceo-hub/pull/902', prNumber: 902, outsourceId: 'OUT-PR1', checklist: ['쇼츠 대본 최종 문구 대표님 확인'], title: '[개발팀 · AGY] PR #902', summary: '코드 PR', status: 'pending' },
        { id: 'apr_pr_bundle', kind: 'it_pr_merge', missionId: 'msn_sh', taskId: '', taskIds: ['tsk_dev1'], prUrl: 'https://github.com/alpinu83/ai-ceo-hub/pull/903', prNumber: 903, title: '[ai-ceo-hub PR #903] 팀 결정 반영', summary: '코드 번들 PR', status: 'pending' },
        { id: 'apr_design', kind: 'dev_design', category: 'dev', missionId: 'msn_sh', taskId: '', taskIds: [], title: '[개발 설계] 결재 카드', summary: '설계서', status: 'pending' },
        { id: 'apr_sysimp', kind: 'system_improvement', missionId: 'msn_sh', taskId: '', taskIds: [], title: '[시스템 개선 제안] 첨부 정리', summary: '개선 제안', status: 'pending' },
        { id: 'apr_plain', missionId: 'msn_sh', taskId: '', title: '에이전트 의사결정 요청', summary: '본문만으로 충분한 결재', status: 'pending' }
      ]
    };
    const codeApr = (id) => codeAprDb.approvals.find((a) => a.id === id);
    const prNewEnrich = enrichApprovalDeliverables(codeAprDb, codeApr('apr_pr_new'));
    assert.ok(!(codeApr('apr_pr_new').taskIds || []).some((id) => id.startsWith('tsk_sh')), 'code PR approval without taskId must not auto-attach unrelated mission outputs (shorts scripts)');
    assert.ok(!prNewEnrich.deliverable.markdown.includes('쇼츠 대본 초안'), 'code PR deliverable must not bundle unrelated shorts drafts');
    assert.ok(!buildApprovalDeliverable(codeAprDb, 'apr_pr_old').markdown.includes('쇼츠 대본 초안'), 'stale code PR deliverable must skip wrongly attached shorts drafts even before cleanup is saved');
    const prOldEnrich = enrichApprovalDeliverables(codeAprDb, codeApr('apr_pr_old'));
    assert.ok(prOldEnrich.changed, 'stale code PR approval should be rewritten');
    assert.deepEqual(codeApr('apr_pr_old').taskIds, [], 'wrongly attached shorts tasks must be removed from an external code PR approval');
    assert.ok(!(codeApr('apr_pr_old').checklist || []).some((c) => c.includes('쇼츠 대본')), 'checklist items from removed unrelated tasks must be dropped');
    enrichApprovalDeliverables(codeAprDb, codeApr('apr_pr_bundle'));
    assert.deepEqual(codeApr('apr_pr_bundle').taskIds, ['tsk_dev1'], 'code bundle PR created with explicit taskIds must keep them');
    for (const id of ['apr_design', 'apr_sysimp', 'apr_plain']) {
      enrichApprovalDeliverables(codeAprDb, codeApr(id));
      assert.equal((codeApr(id).taskIds || []).length, 0, `${id} without linked tasks must not auto-attach mission outputs`);
    }

    // 10. Async External Agent HTTPS Inbox (Pickle / Vooy real pull, flexible POST, & heartbeat tracking)
    const inboxRes = await fetch(`${BASE}/api/agent-inbox/pickle?token=${encodeURIComponent(mcpToken)}`);
    const inbox = await inboxRes.json();
    assert.equal(inboxRes.status, 200, 'agent inbox GET should return 200');
    assert.equal(inbox.ok, true);
    assert.equal(inbox.agent.id, 'agent_pickle');

    const replyRes = await fetch(`${BASE}/api/agent-inbox/pickle?token=${encodeURIComponent(mcpToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: '알렉스입니다! 식당 3곳 전화 확인 완료했습니다. 예약금 3만원 결제 전 승인 부탁드립니다.',
        requestApproval: true,
        approvalTitle: '피클(알렉스) 식당 예약 승인',
        estimatedCostKRW: 30000
      })
    });
    const replyData = await replyRes.json();
    assert.equal(replyRes.status, 200, 'agent inbox direct POST should return 200');
    assert.equal(replyData.ok, true);
    assert.ok(replyData.postedMessageId);
    assert.ok(replyData.approvalId);

    const stateAfterPickle = await (await fetch(`${BASE}/api/state`)).json();
    assert.ok(stateAfterPickle.agentConnections?.agent_pickle?.lastSeenAt, 'Pickle heartbeat must be recorded');

    // 11. Deleting a mission also deletes its meeting room messages
    const delRes = await (await fetch(`${BASE}/api/missions/${created.mission.id}`, { method: 'DELETE' })).json();
    const leftoverMsgs = (delRes.state.messages || []).filter((m) => m.missionId === created.mission.id);
    assert.equal(leftoverMsgs.length, 0, 'deleting a mission must delete its meeting room messages');

    // 12. Native Web Push VAPID public key auto-generation
    const pushKeyRes = await (await fetch(`${BASE}/api/push/public-key`)).json();
    assert.equal(pushKeyRes.ok, true, 'push public-key must return ok');
    assert.ok(pushKeyRes.publicKey && pushKeyRes.publicKey.length > 40, 'VAPID publicKey must be generated');

    // 13. 지속 프로젝트: 단계별 제안서(구버전) 없이 작전 계획 운영 사이클로만 진행, 결재는 한 번만 처리
    const projCreated = await (
      await fetch(`${BASE}/api/missions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '지속 성장 프로젝트 테스트',
          domain: 'business',
          mode: 'project',
          directive: '웹사이트 트래픽과 수익을 단계적으로 키우는 장기 전략을 실행해줘'
        })
      })
    ).json();
    assert.equal(projCreated.mission.mode, 'project', 'mission mode must be project');
    const legacyRoute = await fetch(`${BASE}/api/missions/${projCreated.mission.id}/propose-next`, { method: 'POST' });
    assert.ok(legacyRoute.status === 404 || legacyRoute.status === 405, 'legacy phase proposal endpoint is removed');
    const cycleRes = await fetch(`${BASE}/api/missions/${projCreated.mission.id}/ops-cycle`, { method: 'POST' });
    assert.equal(cycleRes.status, 200, 'ops cycle can be triggered');
    const replanRes = await fetch(`${BASE}/api/missions/${projCreated.mission.id}/replan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: '검색 노출 개선에 집중' }) });
    assert.equal(replanRes.status, 200, 'CEO can order a re-plan');
    const afterCycle = await (await fetch(`${BASE}/api/state`)).json();
    assert.ok(
      !afterCycle.approvals.some((a) => a.missionId === projCreated.mission.id && a.kind === 'next_phase'),
      'projects never create phase proposal approvals'
    );

    // 유튜브 쇼츠: 후보 수집(제작기) → 대표님 선택 → 대본 결재 → 제작 대기열 → 제작기 결과 보고
    const SH = { 'Content-Type': 'application/json', 'x-shorts-token': 'ci-shorts-token' };
    const denied = await fetch(`${BASE}/api/shorts/hook/candidates`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-shorts-token': 'wrong' }, body: '{}' });
    assert.equal(denied.status, 401, 'shorts hook rejects a wrong token');
    const shortsMission = await (
      await fetch(`${BASE}/api/missions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '유튜브 쇼츠 테스트', domain: 'business', mode: 'project', directive: '정치 뉴스 쇼츠 채널 운영' }) })
    ).json();
    const ing = await (
      await fetch(`${BASE}/api/shorts/hook/candidates`, { method: 'POST', headers: SH, body: JSON.stringify({ batch: 'ci', notify: false, items: [{ title: '국회 예산안 처리 논란', url: 'https://example.com/a', source: '예시일보', coverage: 5, kind: 'news', publishedAt: new Date().toISOString() }, { title: '국회 예산안 처리 논란', url: 'https://example.com/b' }, { title: '유튜브 영상만 있는 이슈', url: 'https://www.youtube.com/watch?v=x', kind: 'youtube', views: 999 }] }) })
    ).json();
    assert.equal(ing.added, 1, 'duplicate titles are merged');
    // 다른 채널 유튜브 영상만 있는 후보는 쓰지 않음 (기사 없으면 제외)
    const shList = await (await fetch(`${BASE}/api/shorts`)).json();
    assert.equal(shList.missionId, shortsMission.mission.id, 'shorts project is detected by title');

    // 쇼츠 업무가 봇 수신함(Cue·피클)과 MCP list_my_tasks에서 최신 뉴스 후보 블록과 실제 후보 URL을 받는지 (저장된 지시서에 없어도 응답에서 보강)
    // dryRun=1·agent_id 없는 MCP 호출로 조회해 봇 접속 기록(배정 판단에 쓰임)은 남기지 않음
    const shTokQ = `token=${encodeURIComponent(mcpToken)}`;
    const SHORTS_MARK = '[쇼츠 뉴스 후보';
    const shState0 = await (await fetch(`${BASE}/api/state`)).json();
    const shortsBotTask = shState0.tasks.find(
      (t) => t.missionId === shortsMission.mission.id && !['completed', 'rejected'].includes(t.status) && !['agent_agy', 'agent_aside'].includes(t.assigneeId)
    );
    assert.ok(shortsBotTask, 'shorts project must have an open task to hand to a bot');
    const shortsOrigAssignee = shortsBotTask.assigneeId;
    const patchShortsTask = async (assigneeId, extra = {}) =>
      (await fetch(`${BASE}/api/tasks/${encodeURIComponent(shortsBotTask.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assigneeId, ...extra }) })).json();
    // 실제 장애 사례(tsk_c60cd43e)처럼 지시문이 블록 이름만 인용하고 링크는 없는 경우
    const quotedOnlyPrompt = '업무 브리핑의 [쇼츠 뉴스 후보 — 마지막 수집 2026-11-27 18:39] 1~10번 Google News RSS 링크로 양식 A 요약표를 작성하세요.';
    const toCue = await patchShortsTask('agent_cue', { dispatchPrompt: quotedOnlyPrompt });
    assert.ok(!String(toCue.task.dispatchPrompt || '').includes('https://example.com/a'), 'stored dispatchPrompt starts without the candidate links');
    const cueShortsInbox = await (await fetch(`${BASE}/api/agent-inbox/cue?${shTokQ}&dryRun=1`)).json();
    const cueShortsRow = (cueShortsInbox.myPendingTasks || []).find((t) => t.id === shortsBotTask.id);
    assert.ok(cueShortsRow, 'shorts task must be in the Cue inbox');
    assert.ok(cueShortsRow.dispatchPrompt.startsWith(quotedOnlyPrompt) && cueShortsRow.dispatchPrompt.includes('https://example.com/a'), 'Cue inbox dispatchPrompt must carry the shorts news candidates with real URLs even when the prompt only quotes the block name');
    assert.ok(String(cueShortsInbox.companyContext || '').includes(SHORTS_MARK) && cueShortsInbox.companyContext.includes('https://example.com/a'), 'Cue inbox companyContext must carry the shorts news candidates');
    assert.ok(!cueShortsRow.dispatchPrompt.includes('youtube.com/watch?v=x'), 'video-only candidates without an article must not be handed to bots');
    const cueShortsText = await (await fetch(`${BASE}/api/agent-inbox/cue?${shTokQ}&dryRun=1&format=text`)).text();
    assert.ok(cueShortsText.includes(SHORTS_MARK) && cueShortsText.includes('https://example.com/a'), 'Cue text inbox must carry the shorts news candidates');
    const mcpShortsRes = await (
      await fetch(`${BASE}/api/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'list_my_tasks', arguments: {} } })
      })
    ).json();
    const mcpShorts = JSON.parse(mcpShortsRes.result.content[0].text);
    const mcpShortsRow = (mcpShorts.tasks || []).find((t) => t.id === shortsBotTask.id);
    assert.ok(mcpShortsRow && mcpShortsRow.dispatchPrompt.includes(SHORTS_MARK) && mcpShortsRow.dispatchPrompt.includes('https://example.com/a'), 'MCP list_my_tasks dispatchPrompt must carry the shorts news candidates');
    assert.ok(String(mcpShorts.shortsNewsCandidates || '').includes('https://example.com/a'), 'MCP list_my_tasks must expose shortsNewsCandidates when shorts tasks are listed');
    const shState1 = await (await fetch(`${BASE}/api/state`)).json();
    assert.ok(!String(shState1.tasks.find((t) => t.id === shortsBotTask.id)?.dispatchPrompt || '').includes('https://example.com/a'), 'inbox/MCP reads must not rewrite the stored dispatchPrompt');
    await patchShortsTask(shortsOrigAssignee); // 대본 작성자 선정(열린 업무 수 기준)에 영향 없도록 바로 원복

    const pick = await (await fetch(`${BASE}/api/shorts/candidates/${shList.candidates[0].id}/pick`, { method: 'POST' })).json();
    assert.ok(pick.taskId, 'picking a candidate creates a script task');
    const scriptOut = '대본\n```json\n{"title":"예산안 30초 정리","scenes":[{"text":"예산안이 또 늦어졌습니다.","keywords":"parliament"},{"text":"보도에 따르면 쟁점은 세 가지입니다.","keywords":"documents"},{"text":"제 생각은 이렇습니다.","keywords":"city night"}],"sources":["https://example.com/a"],"hashtags":["#정치"]}\n```';
    await fetch(`${BASE}/api/tasks/${pick.taskId}/report`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ output: scriptOut }) });
    const stShorts = await (await fetch(`${BASE}/api/state`)).json();
    const scriptApr = stShorts.approvals.find((a) => a.taskId === pick.taskId && a.status === 'pending');
    assert.ok(scriptApr, 'script goes to the approval box');
    await fetch(`${BASE}/api/approvals/${scriptApr.id}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approved' }) });
    const claim = await (await fetch(`${BASE}/api/shorts/hook/claim`, { method: 'POST', headers: SH, body: '{}' })).json();
    assert.equal(claim.jobs.length, 1, 'approved script becomes a render job');
    assert.equal(claim.jobs[0].script.scenes.length, 3, 'scenes parsed from the JSON block');
    // 쇼츠 대본 자동 점검: 자막 자동 끊기, 엉뚱한 배경 검색어 교체, 화면 제목 줄
    assert.ok(Array.isArray(claim.jobs[0].script.scenes[0].subs) && claim.jobs[0].script.scenes[0].subs.length >= 1, 'subs are generated when the script has none');
    assert.equal(claim.jobs[0].script.scenes[0].keywords, 'seoul skyline', '"parliament" is replaced (it returns foreign parliament footage)');
    assert.ok(Array.isArray(claim.jobs[0].script.title_lines) && claim.jobs[0].script.title_lines.length >= 1, 'title_lines are filled');
    const { parseShortsScript: parseSh, autoSubs } = await import('../src/hub/shorts.js');
    const shGood = parseSh('```json\n' + JSON.stringify({ title: '판결은 이유 아니라면서, 왜 하필 다음 날?', title_lines: ['판결은 이유 아니라면서,', '왜 하필 다음 날?'], scenes: [{ text: '판결은 탄핵 이유가 아니라면서, 왜 하필 판결 다음 날이었을까요?', subs: ['판결은 탄핵 이유가\n아니라면서,', '왜 하필 판결\n다음 날이었을까요?'], keywords: 'courthouse, court building', card: { big: '왜 다음 날?' } }, { text: '둘째 장면입니다.', keywords: 'seoul night' }, { text: '셋째 장면입니다.', keywords: 'han river' }], sources: ['https://www.youtube.com/watch?v=x', 'https://www.yna.co.kr/view/A'], hashtags: ['#정치'] }) + '\n```');
    assert.deepEqual(shGood.scenes[0].subs, ['판결은 탄핵 이유가\n아니라면서,', '왜 하필 판결\n다음 날이었을까요?'], 'hand-written subs that match the narration are kept');
    {
      const viz = parseSh('```json\n' + JSON.stringify({ title: '45조, 국회 심의는?', scenes: [
        { text: '정부 예산안은 45조 원 늘었습니다.', keywords: 'seoul city', photo: 'National Assembly Proceeding Hall', visual: { type: 'bar', title: '예산 증가', items: [{ label: '2025년', value: 38, text: '38조' }, { label: '2026년', value: 45, text: '45조', hi: true }, { label: '빈 값', value: '' }] } },
        { text: '여당과 야당의 말이 엇갈립니다.', keywords: 'seoul night', visual: { type: 'compare', left: { who: '민주당', say: '시한 내 처리', when: '11/28' }, right: { who: '국민의힘', say: '졸속 심사 안 돼' } } },
        { text: '남은 일정은 이렇습니다.', keywords: 'seoul city hall', visual: { type: 'timeline', steps: [{ when: '12/2', what: '법정 시한' }] } }
      ], sources: ['https://example.com/a'] }) + '\n```');
      assert.equal(viz.scenes[0].photo, 'National Assembly Proceeding Hall', 'photo search query is kept');
      assert.equal(viz.scenes[0].visual.type, 'bar', 'bar visual kept');
      assert.equal(viz.scenes[0].visual.items.length, 2, 'bar items without a number are dropped');
      assert.equal(viz.scenes[1].visual.left.who, '민주당', 'compare visual kept');
      assert.equal(viz.scenes[2].visual, undefined, 'a one-step timeline is dropped');
    }
    assert.equal(shGood.scenes[0].card.big, '왜 다음 날?', 'number/question card is kept');
    assert.deepEqual(shGood.sources, ['https://www.yna.co.kr/view/A'], 'YouTube links are dropped from sources');
    assert.ok(autoSubs('국민의힘은 기금 안 신규사업 79개, 20조 8천억원 대부분이 깜깜이 예산이라며 전액 삭감을 요구했습니다.').some((c) => c.includes('20조 8천억원')), 'auto subtitles keep a number and its unit together');
    // 12/1: 업로드 한도는 실패가 아니라 대기 후 재시도, 자동 운영 기본값, 자동 운영 대본 점검
    const shMod = await import('../src/hub/shorts.js');
    assert.ok(shMod.isUploadLimitError('UPLOAD_INIT_ERROR: 400 The user has exceeded the number of videos they may upload.'), 'uploadLimitExceeded is detected');
    assert.ok(!shMod.isUploadLimitError('ffmpeg 실패'), 'other errors are not treated as upload limit');
    assert.deepEqual(shMod.shortsAutopilot({ settings: {} }), { enabled: true, perBatch: 2, dailyMax: 5, autoApproveScript: true, autoGate: true }, 'shorts autopilot is on by default');
    assert.equal(shMod.shortsAutopilot({ settings: { shorts: { autopilot: { enabled: false } } } }).enabled, false, 'autopilot can be turned off');
    const autoOut = (src) => '```json\n' + JSON.stringify({ title: '판결은 이유 아니라면서, 왜 하필 다음 날?', scenes: [{ text: '판결은 탄핵 이유가 아니라면서, 왜 하필 판결 다음 날이었을까요?', keywords: 'courthouse', card: { big: '왜 다음 날?' } }, { text: '민주당은 바로 다음 날 대법원장 탄핵을 당론으로 정했습니다.', keywords: 'gavel' }, { text: '구국열사의 시각으로 보면, 시점이 너무 가깝지 않을까요?', keywords: 'seoul night', view: true }, { text: '판결은 정말 이유가 아니었을까요?', keywords: 'han river' }], sources: src, hashtags: ['#정치'] }) + '\n```';
    assert.equal(shMod.shortsAutoApproveCheck({ output: autoOut(['https://www.yna.co.kr/view/A']), shorts: {} }).ok, true, 'a checked autopilot script goes straight to rendering');
    assert.equal(shMod.shortsAutoApproveCheck({ output: autoOut([]), shorts: {} }).ok, false, 'an autopilot script without sources falls back to approval');
    const claimAgain = await (await fetch(`${BASE}/api/shorts/hook/claim`, { method: 'POST', headers: SH, body: '{}' })).json();
    assert.equal(claimAgain.jobs.length, 0, 'a claimed job is not handed out twice');
    const done = await (await fetch(`${BASE}/api/shorts/hook/jobs/${claim.jobs[0].id}/result`, { method: 'POST', headers: SH, body: JSON.stringify({ ok: true, videoId: 'abc123', privacy: 'private' }) })).json();
    assert.equal(done.status, 'uploaded', 'render result is recorded');

    // 쇼츠 팀장 자동화: 형식 순환 · 구국열사의 시각 · 전문가 흉내 점검 · 주간 정리 · 수익화 목표
    const stPick = await (await fetch(`${BASE}/api/state`)).json();
    const pickedTask = stPick.tasks.find((t) => t.id === pick.taskId);
    assert.ok(['issue', 'numbers', 'quotes', 'qa'].includes(pickedTask?.shorts?.format), 'team lead assigns a script format when a candidate is picked');
    assert.ok(String(pickedTask.description).includes('구국열사의 시각') && String(pickedTask.description).includes('전문가'), 'script brief asks for the CEO view line and forbids expert personas');
    const { parseWeeklyScript, chooseShortsFormat, personaIssues } = await import('../src/hub/shorts.js');
    const shView = parseSh('```json\n' + JSON.stringify({ title: '재원은?', format: 'qa', scenes: [{ text: '첫 장면입니다.', keywords: 'coins' }, { text: '둘째 장면입니다.', keywords: 'coins' }, { text: '여러분은 어떻게 보십니까?', keywords: 'crowd' }], view: '구국열사의 시각으로 보면, 갚을 사람을 말하지 않는 예산이라고 봅니다.', sources: ['https://www.yna.co.kr/view/B'] }) + '\n```');
    assert.equal(shView.format, 'qa', 'script format is kept');
    assert.ok(shView.scenes[shView.scenes.length - 2].view === true, 'CEO view line is inserted right before the closing question');
    assert.ok(personaIssues(['전문가로서 말씀드리면']).length === 1 && personaIssues(['기사에 따르면']).length === 0, 'expert persona phrases are flagged');
    const fmtDb = { tasks: [{ shorts: { format: 'numbers' }, createdAt: '2026-01-02' }, { shorts: { format: 'numbers' }, createdAt: '2026-01-01' }] };
    assert.notEqual(chooseShortsFormat(fmtDb, { title: '예산 20조 증가' }).id, 'numbers', 'the same format is not used three times in a row');
    const weeklyOut = '```json\n' + JSON.stringify({ kind: 'weekly', title: '이번 주 정치 정리', chapters: [{ heading: '오프닝', scenes: [{ text: '이번 주 핵심 질문입니다.', keywords: 'parliament' }] }, { heading: '예산안', scenes: [{ text: '예산안 이야기입니다.', keywords: 'coins' }] }, { heading: '마무리', scenes: [{ text: '다음 주에 뵙겠습니다.', keywords: 'han river' }] }], view: '구국열사의 시각으로 보면 말과 행동이 달랐다고 봅니다.', sources: ['https://www.yna.co.kr/view/C', 'https://youtu.be/x'] }) + '\n```';
    const wk = parseWeeklyScript(weeklyOut);
    assert.ok(wk && wk.kind === 'weekly' && wk.chapters.some((c) => c.heading === '구국열사의 시각'), 'weekly script parses and gets a CEO view chapter');
    assert.equal(wk.chapters[0].scenes[0].keywords, 'seoul skyline', 'weekly background keywords are fixed too');
    assert.deepEqual(wk.sources, ['https://www.yna.co.kr/view/C'], 'weekly sources drop YouTube links');
    assert.ok(wk.lint.some((x) => x.includes('짧음')), 'too-short weekly narration is flagged');
    const statsRes = await (await fetch(`${BASE}/api/shorts/hook/stats`, { method: 'POST', headers: SH, body: JSON.stringify({ subscriberCount: 120, viewCount: 45000, videoCount: 6 }) })).json();
    assert.equal(statsRes.goal.subs.now, 120, 'channel stats feed the monetization goal');
    assert.equal(statsRes.goal.subs.target, 500, 'stage-1 goal is 500 subscribers');
    const shGoal = await (await fetch(`${BASE}/api/shorts`)).json();
    assert.equal(shGoal.goal.views90.target, 3000000, 'stage-1 goal is 3M views in 90 days');
    const stGoal = await (await fetch(`${BASE}/api/state`)).json();
    assert.ok(!('stats' in (stGoal.shorts || {})), 'raw daily stats are not sent to the browser');
    const wkRun = await fetch(`${BASE}/api/shorts/weekly/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const wkBody = await wkRun.json();
    assert.equal(wkRun.status, 200, `weekly long-form planning should start: ${JSON.stringify(wkBody).slice(0, 200)}`);
    const wkTask = wkBody.state.tasks.find((t) => t.id === wkBody.taskId);
    assert.ok(wkTask?.shorts?.kind === 'weekly' && wkTask.requiresApproval, 'weekly script task needs CEO approval');
    assert.ok(String(wkTask.description).includes('예산안 30초 정리'), 'weekly topics include this week\'s uploaded shorts');

    // 새 후보가 0건(유일한 후보를 이미 고름)이어도 최근 수집본을 상태와 함께 피클 수신함에 폴백으로 제공
    await patchShortsTask('agent_pickle');
    const pickleShortsInbox = await (await fetch(`${BASE}/api/agent-inbox/pickle?${shTokQ}&dryRun=1`)).json();
    const pickleShortsRow = (pickleShortsInbox.myPendingTasks || []).find((t) => t.id === shortsBotTask.id);
    assert.ok(pickleShortsRow, 'shorts task must be in the Pickle inbox');
    assert.ok(
      pickleShortsRow.dispatchPrompt.includes(SHORTS_MARK) && pickleShortsRow.dispatchPrompt.includes('https://example.com/a') && pickleShortsRow.dispatchPrompt.includes('[선택됨]'),
      'with no new candidates the Pickle inbox must fall back to the recent batch with status labels'
    );
    await patchShortsTask(shortsOrigAssignee);

    // 대표님 할 일: 모든 프로젝트에서 대표님 때문에 멈춘 일
    const ceoInbox = await (await fetch(`${BASE}/api/ceo-inbox`)).json();
    const stInbox = await (await fetch(`${BASE}/api/state`)).json();
    const pendingCount = stInbox.approvals.filter((a) => a.status === 'pending').length;
    assert.ok(ceoInbox.items.filter((i) => ['approval', 'gate'].includes(i.kind)).length === pendingCount, 'every pending approval is in the CEO to-do list');
    assert.ok(ceoInbox.items.every((i, k, arr) => k === 0 || arr[k - 1].ageHours >= i.ageHours), 'oldest waiting first');

    // 외부 AI 외주 창구: 요청 → 목록 → 잡기 → 요청서 → 결과 제출 → 반영
    const outCreated = await (
      await fetch(`${BASE}/api/outsourcing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '외주 테스트 리서치', kind: 'research', goal: '테스트용 외주 요청입니다. 결과 문서를 제출해 주세요.', worker: 'any' })
      })
    ).json();
    assert.ok(/^OUT-/.test(outCreated.request?.id || ''), 'outsourcing request id should start with OUT-');
    const outId = outCreated.request.id;
    const tokQ = `token=${encodeURIComponent(mcpToken)}`;
    const outDenied = await fetch(`${BASE}/api/outsourcing`);
    assert.equal(outDenied.status, 401, 'outsourcing list must require a token');
    const outList = await (await fetch(`${BASE}/api/outsourcing?${tokQ}`)).json();
    assert.ok(outList.requests.some((r) => r.id === outId), 'open request should be listed');
    const claimed = await (
      await fetch(`${BASE}/api/outsourcing/${outId}/claim?${tokQ}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'antigravity' }) })
    ).json();
    assert.equal(claimed.ok, true, 'claim should succeed');
    assert.ok(claimed.packet.includes(outId) && claimed.packet.includes('제출 방법'), 'packet should include id and submit instructions');
    const doubleClaim = await fetch(`${BASE}/api/outsourcing/${outId}/claim?${tokQ}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'aside' }) });
    assert.equal(doubleClaim.status, 409, 'another worker must not claim a leased request');
    const submitted = await (
      await fetch(`${BASE}/api/outsourcing/${outId}/submit?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worker: 'antigravity', summary: '테스트 결과', document: '# 결과\n외주 테스트 결과 문서입니다. 확인한 사실과 추정을 구분했습니다.' })
      })
    ).json();
    assert.equal(submitted.ok, true, 'submit should succeed');
    // 라우팅·대표님 개입·재개
    const routeRes = await (await fetch(`${BASE}/api/outsourcing/route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ routing: 'antigravity' }) })).json();
    assert.equal(routeRes.routing.target, 'antigravity', 'routing should switch to antigravity');
    const out2 = await (await fetch(`${BASE}/api/outsourcing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '로그인 필요 테스트', kind: 'browser', goal: '콘솔에서 설정 상태를 확인해 주세요 (테스트).' }) })).json();
    const asideList = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=aside`)).json();
    assert.ok(!asideList.requests.some((r) => r.id === out2.request.id), 'aside must not see antigravity-routed requests');
    const agList = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=antigravity`)).json();
    assert.ok(agList.requests.some((r) => r.id === out2.request.id), 'antigravity should see its requests');
    const needCeo = await (
      await fetch(`${BASE}/api/outsourcing/${out2.request.id}/need-ceo?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worker: 'antigravity',
          action: '개인 PC에서 콘솔 로그인해 주세요',
          why: '회사 PC에서 차단되어 있습니다',
          steps: ['1. 아래 링크 열기', '2. 로그인 후 완료 버튼 누르기'],
          links: [{ label: '콘솔', url: 'https://github.com/alpinu83/ai-ceo-hub' }, 'blog.naver.com/alpinu', 'javascript:alert(1)'],
          after_done: 'Aside가 바로 확인합니다'
        })
      })
    ).json();
    assert.equal(needCeo.ok, true, 'need-ceo should succeed');
    assert.equal(needCeo.request.ceoAction.why, '회사 PC에서 차단되어 있습니다', 'ceoAction.why should be saved');
    assert.deepEqual(needCeo.request.ceoAction.steps, ['아래 링크 열기', '로그인 후 완료 버튼 누르기'], 'ceoAction.steps should be normalized');
    assert.equal(needCeo.request.ceoAction.links.length, 2, 'unsafe javascript: link should be filtered out');
    assert.equal(needCeo.request.ceoAction.links[1].url, 'https://blog.naver.com/alpinu', 'bare domain link should be normalized to https');
    assert.equal(needCeo.request.ceoAction.afterDone, 'Aside가 바로 확인합니다', 'ceoAction.afterDone should be saved');
    const inboxAfterCeo = await (await fetch(`${BASE}/api/ceo-inbox`)).json();
    const outInboxItem = inboxAfterCeo.items.find((it) => it.action?.id === out2.request.id);
    assert.ok(outInboxItem && !String(outInboxItem.title).startsWith('OUT-'), 'ceo-inbox outsource item title should not expose raw OUT- ID');
    const resumed = await (await fetch(`${BASE}/api/outsourcing/${out2.request.id}/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'aside' }) })).json();
    const out2Row = resumed.state.outsourcing.find((r) => r.id === out2.request.id);
    assert.equal(out2Row.status, 'open', 'resume should reopen the request');
    assert.equal(out2Row.pinnedWorker, 'aside', 'resume with worker should pin it');

    // 대표님 확인 대기(needs_ceo) 카드에서 담당을 바로 바꾸면 대기가 풀리고 새 담당에게 넘어감 (사유에도 표시)
    {
      const holdReq = await (await fetch(`${BASE}/api/outsourcing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '담당 변경 테스트 코드 요청', kind: 'code', goal: '대표님 확인 대기 중 담당 변경 테스트입니다.' }) })).json();
      const holdId = holdReq.request.id;
      const askCeo = (worker) =>
        fetch(`${BASE}/api/outsourcing/${holdId}/need-ceo?${tokQ}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker, action: '큰 코드 수정이라 담당 변경 필요' }) }).then((r) => r.json());
      const readHold = async () => (await (await fetch(`${BASE}/api/outsourcing/${holdId}?${tokQ}`)).json()).request;
      assert.equal((await askCeo('aside')).ok, true, 'need-ceo on code request should succeed');
      const assignRes = await (await fetch(`${BASE}/api/outsourcing/${holdId}/assign`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'agy_aside' }) })).json();
      assert.equal(assignRes.ok, true, 'assign on needs_ceo request should succeed');
      const afterAssign = await readHold();
      assert.equal(afterAssign.status, 'open', 'assign must release the needs_ceo hold');
      assert.ok(!afterAssign.ceoAction, 'assign must clear ceoAction');
      assert.equal(afterAssign.pinnedWorker, 'antigravity', 'agy_aside pins Antigravity first');
      assert.equal(afterAssign.codeWorkflow, 'agy_then_aside', 'agy_aside enables Aside review');
      assert.ok(afterAssign.reason.startsWith('대표님 담당 지정: AGY 수정 + Aside 검수'), 'card reason should show the CEO pick');
      assert.equal((await askCeo('antigravity')).ok, true, 'second need-ceo should succeed');
      await fetch(`${BASE}/api/outsourcing/${holdId}/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'aside' }) });
      const afterResume = await readHold();
      assert.equal(afterResume.status, 'open', 'resume should reopen');
      assert.equal(afterResume.pinnedWorker, 'aside', 'resume with worker should pin it');
      assert.ok(afterResume.reason.startsWith('대표님 담당 지정: Aside'), 'resume pick should update reason');
      assert.equal(afterResume.reason.split('처음 사유').length, 2, 'reason must keep one original reason without nesting');
      await fetch(`${BASE}/api/outsourcing/${holdId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    }
    await fetch(`${BASE}/api/outsourcing/route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ routing: 'auto' }) });
    // 역할 분담: 자문·리서치·문서는 Gemini 앱, 코드는 Antigravity. Gemini가 못 하는 일은 넘김
    const out3 = await (await fetch(`${BASE}/api/outsourcing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '경쟁 사이트 리서치', kind: 'research', goal: '경쟁 계산기 사이트 5곳의 기능과 광고 배치를 조사' }) })).json();
    const gmList = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=gemini`)).json();
    assert.ok(gmList.requests.some((r) => r.id === out3.request.id), 'gemini should see research requests by default');
    assert.equal(gmList.routing.byKind.code.worker, 'antigravity', 'code stays with antigravity');
    const passRes = await (
      await fetch(`${BASE}/api/mcp?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'pass_outsourcing_request', arguments: { request_id: out3.request.id, worker: 'gemini', to: 'aside', reason: '로그인이 필요한 페이지라 넘김' } } })
      })
    ).json();
    assert.ok(passRes.result && !passRes.result.isError, 'pass tool should succeed');
    const asideList2 = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=aside`)).json();
    assert.ok(asideList2.requests.some((r) => r.id === out3.request.id), 'passed request should go to aside');
    const roleSave = await (await fetch(`${BASE}/api/outsourcing/route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roles: { code: 'gemini', consult: 'aside' } }) })).json();
    assert.equal(roleSave.routing.roles.code, 'antigravity', 'gemini cannot be assigned code work');
    assert.equal(roleSave.routing.roles.consult, 'aside', 'role change should be saved');
    await fetch(`${BASE}/api/outsourcing/route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roles: { consult: 'gemini' } }) });
    // 종류별 우선순위 저장
    const prioSave = await (await fetch(`${BASE}/api/outsourcing/route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ priorities: { research: ['aside', 'gemini'], browser: ['gemini', 'aside'] }, waitMinutes: 60 }) })).json();
    assert.equal(prioSave.routing.byKind.research.worker, 'aside', 'priority 1 should be used');
    assert.deepEqual(prioSave.routing.priorities.browser, ['aside'], 'gemini cannot take browser work');
    assert.equal(prioSave.routing.waitMinutes, 60);
    await fetch(`${BASE}/api/outsourcing/route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ priorities: { research: ['gemini', 'aside', 'antigravity'], browser: ['aside', 'antigravity'] }, waitMinutes: 30 }) });
    // 난이도별 목록 (Gemini Neon/Hydrogen 예약이 나눠 처리)
    const lightList = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&effort=light`)).json();
    assert.ok(lightList.requests.every((r) => r.effort === 'light'), 'effort filter should work');
    const effRes = await (await fetch(`${BASE}/api/outsourcing/${out3.request.id}/effort`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ effort: 'deep' }) })).json();
    assert.equal(effRes.state.outsourcing.find((r) => r.id === out3.request.id)?.effort, 'deep', 'CEO can set effort');

    const afterOut = await (await fetch(`${BASE}/api/state`)).json();
    const outRow = (afterOut.outsourcing || []).find((r) => r.id === outId);
    assert.equal(outRow?.status, 'accepted', 'submitted outsourcing result should be accepted');

    // 9b. 좌측 메뉴 하단 AI 사용량 위젯: 자동 집계 · 목표 상한 · 잔여량 스냅샷 (Aside·Claude / AGY / Gemini 앱)
    const usageH = { 'Content-Type': 'application/json' };
    const usageWorkers = afterOut.subscriptionUsage?.workers || [];
    assert.deepEqual(usageWorkers.map((w) => w.id), ['aside', 'agy', 'gemini_app'], 'state.subscriptionUsage must list Aside·AGY·Gemini 앱 in order');
    const agyUsage = usageWorkers.find((w) => w.id === 'agy');
    assert.ok(agyUsage.today >= 1 && agyUsage.last5h >= 1, 'AGY outsourcing submit must be counted (today · 5h)');
    assert.equal(agyUsage.window, 'day', 'AGY default window is a KST day');
    assert.ok(agyUsage.breakdown.outsourcing >= 1, 'AGY breakdown must include outsourcing-queue work');
    assert.equal(agyUsage.limit, 15, 'AGY default daily target limit is 15');
    const asideUsage = usageWorkers.find((w) => w.id === 'aside');
    assert.equal(asideUsage.window, '5h', 'Aside (Claude) uses a 5h rolling window');
    assert.equal(asideUsage.limit, 40, 'Aside default 5h target limit is 40');
    assert.equal(asideUsage.online, true, 'Aside queue poll must mark Aside as connected');
    assert.equal(usageWorkers.find((w) => w.id === 'gemini_app').limit, 30, 'Gemini app default daily target limit is 30');

    const usageLimitsRes = await (
      await fetch(`${BASE}/api/ops/usage-limits`, { method: 'POST', headers: usageH, body: JSON.stringify({ limits: { aside: { limit: 50 }, agy: { limit: 1 } } }) })
    ).json();
    assert.equal(usageLimitsRes.ok, true, 'usage limits save should succeed');
    assert.equal(usageLimitsRes.state.settings.subscriptionLimits.aside.limit, 50, 'limits must be stored in settings.subscriptionLimits');
    assert.equal(usageLimitsRes.state.settings.subscriptionLimits.gemini_app.limit, 30, 'untouched worker keeps its default limit');
    assert.equal(usageLimitsRes.usage.workers.find((w) => w.id === 'agy').level, 'limit', 'AGY at or over its target limit must turn red');
    const usageBadLimit = await fetch(`${BASE}/api/ops/usage-limits`, { method: 'POST', headers: usageH, body: JSON.stringify({ limits: { aside: { limit: 0 } } }) });
    assert.equal(usageBadLimit.status, 400, 'invalid usage limit must be rejected');

    const usageResetAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const usageSnapRes = await (
      await fetch(`${BASE}/api/ops/usage-snapshot?${tokQ}`, { method: 'POST', headers: usageH, body: JSON.stringify({ worker: 'aside', remainingPercent: 35, resetAt: usageResetAt, note: 'CI 스냅샷' }) })
    ).json();
    assert.equal(usageSnapRes.ok, true, 'usage snapshot with MCP token should succeed');
    const asideSnapRow = usageSnapRes.usage.workers.find((w) => w.id === 'aside');
    assert.equal(asideSnapRow.snapshot?.remainingPercent, 35, 'snapshot remainingPercent must be saved');
    assert.equal(asideSnapRow.snapshot?.resetAt, usageResetAt, 'snapshot resetAt must be saved');
    assert.equal(asideSnapRow.source, 'snapshot', 'active snapshot must drive the gauge');
    assert.equal(asideSnapRow.sinceSnapshot, 0, 'no Hub work yet after the snapshot');
    assert.equal(asideSnapRow.estimatedRemainingPercent, 35, 'estimated remaining equals snapshot right after recording');
    const usageLimitedRes = await (
      await fetch(`${BASE}/api/ops/usage-snapshot`, { method: 'POST', headers: usageH, body: JSON.stringify({ worker: 'gemini', limited: true }) })
    ).json();
    const geminiLimitedRow = usageLimitedRes.usage.workers.find((w) => w.id === 'gemini_app');
    assert.equal(geminiLimitedRow.level, 'limit', 'limited snapshot must show a red gauge');
    assert.equal(geminiLimitedRow.source, 'limited', 'limited snapshot source');
    for (const badSnap of [{ worker: 'aside', remainingPercent: 150 }, { worker: 'chatgpt', remainingPercent: 10 }, { worker: 'aside' }, { worker: 'agy', resetAt: 'not-a-date' }]) {
      const r = await fetch(`${BASE}/api/ops/usage-snapshot`, { method: 'POST', headers: usageH, body: JSON.stringify(badSnap) });
      assert.equal(r.status, 400, `invalid usage snapshot must be rejected: ${JSON.stringify(badSnap)}`);
    }
    const usageStateAfter = await (await fetch(`${BASE}/api/state`)).json();
    assert.equal(usageStateAfter.subscriptionUsage.workers.find((w) => w.id === 'aside').snapshot?.remainingPercent, 35, 'snapshot must persist in /api/state');
    const usageGet = await (await fetch(`${BASE}/api/ops/usage`)).json();
    assert.equal(usageGet.ok, true, 'GET /api/ops/usage should succeed');
    assert.equal(usageGet.limits.aside.limit, 50, 'GET /api/ops/usage returns saved limits');
    // 원래대로 (뒤 테스트에 영향 없게)
    await fetch(`${BASE}/api/ops/usage-limits`, { method: 'POST', headers: usageH, body: JSON.stringify({ limits: { aside: { limit: 40 }, agy: { limit: 15 } } }) });
    for (const w of ['aside', 'gemini_app']) {
      const cleared = await (await fetch(`${BASE}/api/ops/usage-snapshot`, { method: 'POST', headers: usageH, body: JSON.stringify({ worker: w, clear: true }) })).json();
      assert.equal(cleared.ok, true, 'usage snapshot clear should succeed');
    }

    // 10. 2단계 코드 협업 (AGY 수정 + Aside 검수·보완 + 반려 재수정 루프)
    const twoStageRoute = await (
      await fetch(`${BASE}/api/outsourcing/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ routing: 'auto', codeWorkflow: 'agy_then_aside' })
      })
    ).json();
    assert.equal(twoStageRoute.routing.codeWorkflow, 'agy_then_aside', 'codeWorkflow should save as agy_then_aside');
    assert.equal(twoStageRoute.routing.byKind.code.worker, 'antigravity', 'stage 1 code worker should be antigravity');
    assert.ok(twoStageRoute.routing.byKind.code.label.includes('Aside'), 'code label should show 2-stage Aside review');

    const codeReqCreated = await (
      await fetch(`${BASE}/api/outsourcing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '2단계 코드 협업 테스트', kind: 'code', goal: '테스트 기능 추가 후 PR을 열어 주세요.', worker: 'any' })
      })
    ).json();
    const codeReqId = codeReqCreated.request.id;
    const agCodeList = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=antigravity`)).json();
    assert.ok(agCodeList.requests.some((r) => r.id === codeReqId), 'antigravity should see stage-1 code request');
    const asideBeforeCode = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=aside`)).json();
    assert.ok(!asideBeforeCode.requests.some((r) => r.id === codeReqId), 'aside must not see stage-1 code request before AGY submits');

    const agClaim = await (
      await fetch(`${BASE}/api/outsourcing/${codeReqId}/claim?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worker: 'antigravity' })
      })
    ).json();
    assert.ok(agClaim.packet.includes('1단계 코드 수정') && agClaim.packet.includes('4단계'), 'stage-1 packet must include 2-stage & 4-step rules');

    const testPrUrl = 'https://github.com/alpinu83/ai-ceo-hub/pull/999';
    const agSubmit = await (
      await fetch(`${BASE}/api/outsourcing/${codeReqId}/submit?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worker: 'antigravity',
          summary: '1차 수정 완료 및 테스트 통과',
          document: '변경 파일과 테스트 결과를 PR 본문에 남겼습니다. 1차 수정 완료 보고서입니다.',
          prUrl: testPrUrl
        })
      })
    ).json();
    assert.equal(agSubmit.ok, true, 'AGY stage-1 submit should succeed');
    assert.equal(agSubmit.request.status, 'accepted', 'stage-1 request should be accepted after handoff');
    assert.equal(agSubmit.request.reviewStage, 'handed_to_aside', 'stage-1 should record handed_to_aside');
    const reviewId = agSubmit.request.reviewRequestId;
    assert.ok(/^OUT-/.test(reviewId || ''), 'stage-2 Aside review request must be auto-created');

    const asideReviewList = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=aside`)).json();
    const reviewItem = asideReviewList.requests.find((r) => r.id === reviewId);
    assert.ok(reviewItem, 'Aside polling must immediately see stage-2 review request');
    assert.equal(reviewItem.reviewStage, 'aside_review', 'stage-2 reviewStage must be aside_review');
    assert.equal(reviewItem.sourcePrUrl, testPrUrl, 'stage-2 must carry sourcePrUrl');
    assert.equal(reviewItem.sourceOutsourceId, codeReqId, 'stage-2 must link sourceOutsourceId');

    // Aside가 수정 지시를 붙여 AGY에게 반려 (/pass)
    const rejectRes = await (
      await fetch(`${BASE}/api/outsourcing/${reviewId}/pass?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worker: 'aside', to: 'antigravity', reason: '엣지 케이스 테스트 1건 보강해 주세요.' })
      })
    ).json();
    assert.equal(rejectRes.ok, true, 'Aside /pass rejection should succeed');
    assert.equal(rejectRes.request.reviewStage, 'agy_rework', 'rejected review should enter agy_rework');
    assert.equal(rejectRes.request.reviewRound, 2, 'reviewRound should increment to 2');
    assert.equal(rejectRes.target, 'antigravity', 'rework target should be antigravity');

    // AGY가 재수정 후 다시 제출 → Aside 2차 검수로 자동 회귀
    const agReworkSubmit = await (
      await fetch(`${BASE}/api/outsourcing/${reviewId}/submit?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worker: 'antigravity',
          summary: 'Aside 지적 사항 반영 완료',
          document: '엣지 케이스 테스트 보강 후 같은 PR 브랜치에 푸시하고 npm test 통과 확인했습니다.',
          prUrl: testPrUrl
        })
      })
    ).json();
    assert.equal(agReworkSubmit.ok, true, 'AGY rework submit should succeed');
    const reviewId2 = agReworkSubmit.request.reviewRequestId;
    assert.ok(/^OUT-/.test(reviewId2 || '') && reviewId2 !== reviewId, '2nd-round Aside review request should be created');

    const asideReviewList2 = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=aside`)).json();
    const reviewItem2 = asideReviewList2.requests.find((r) => r.id === reviewId2);
    assert.equal(reviewItem2?.reviewStage, 'aside_review', '2nd-round reviewStage should be aside_review');
    assert.equal(reviewItem2?.reviewRound, 2, '2nd-round reviewRound should be 2');

    // Aside 최종 통과 제출 (prUrl 생략 시 sourcePrUrl 폴백 확인, 추가 루프 생성 금지)
    const asideFinalSubmit = await (
      await fetch(`${BASE}/api/outsourcing/${reviewId2}/submit?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worker: 'aside',
          summary: '2차 검수 완료 — 문제없음',
          document: '변경 파일, CI 테스트, 최근 PR 회귀 여부 모두 확인했고 이상 없어 최종 승인합니다.'
        })
      })
    ).json();
    assert.equal(asideFinalSubmit.ok, true, 'Aside final review submit should succeed');
    assert.equal(asideFinalSubmit.request.status, 'accepted', 'Aside final review should be accepted');
    assert.equal(asideFinalSubmit.request.reviewRequestId || '', '', 'Aside final submit must NOT loop again');

    // 원복 확인
    const backSingle = await (
      await fetch(`${BASE}/api/outsourcing/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ routing: 'auto', codeWorkflow: 'single', priorities: { code: ['antigravity', 'aside'] } })
      })
    ).json();
    assert.equal(backSingle.routing.codeWorkflow, 'single', 'codeWorkflow should switch back to single');

    // 13. 쇼츠 JSON 본문 자동 가독화 + 결재 반려·수정 지시 피드백이 봇 팀원 수신함(HTTPS/text)과 MCP에 전달되는지 검증
    const cueReply = await (
      await fetch(`${BASE}/api/agent-inbox/cue/reply?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: '쇼츠 대본 초안 제출합니다.',
          deliverable:
            '채널명: 구국열사\n\n```json\n{"title":"수능 AI 커닝, 10년 제재 확정 아냐","scenes":[{"text":"첫 장면 테스트 문장입니다.","keywords":"seoul classroom"},{"text":"둘째 장면 테스트 문장입니다.","keywords":"korea parliament"}],"sources":["https://example.com/news1"],"hashtags":["#수능","#교육"]}\n```',
          requestApproval: true,
          approvalTitle: 'Cue 쇼츠 대본 승인 테스트'
        })
      })
    ).json();
    assert.equal(cueReply.ok, true, 'Cue reply should succeed');
    assert.ok(cueReply.approvalId, 'Cue reply with requestApproval should create approval');

    // 13a. formatDeliverableOutput가 단일 라인 JSON을 읽기 좋은 마크다운 본문으로 펼쳐주는지 확인
    const { formatDeliverableOutput } = await import('../src/hub/deliverables.js');
    const prettyDoc = formatDeliverableOutput(
      '채널명: 구국열사\n\n```json\n{"title":"수능 AI 커닝, 10년 제재 확정 아냐","scenes":[{"text":"첫 장면 테스트 문장입니다.","keywords":"seoul classroom"}],"sources":["https://example.com/news1"],"hashtags":["#수능"]}\n```'
    );
    assert.ok(prettyDoc.includes('### 🎬 쇼츠 대본: 수능 AI 커닝, 10년 제재 확정 아냐 (1장면)'), 'Shorts JSON should expand into readable heading');
    assert.ok(prettyDoc.includes('1. 첫 장면 테스트 문장입니다.'), 'Shorts scenes should be listed clearly');
    assert.ok(prettyDoc.includes('**해시태그**: #수능'), 'Shorts hashtags should be included');

    // 13b. 대표님 반려 사유가 Cue 수신함(JSON + text) 및 회의실 메시지로 전달되는지 확인
    const rejectReason = '첫 장면 근거 수치를 앞세우고 톤을 더 단호하게 보완해 주세요.';
    const decideRej = await (
      await fetch(`${BASE}/api/approvals/${encodeURIComponent(cueReply.approvalId)}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'rejected', ceoNote: rejectReason })
      })
    ).json();
    assert.equal(decideRej.approval?.status, 'rejected', 'Approval rejection should succeed');

    const cueInboxJson = await (await fetch(`${BASE}/api/agent-inbox/cue?${tokQ}`)).json();
    assert.ok(
      (cueInboxJson.recentFeedback || []).some((f) => f.approvalId === cueReply.approvalId && f.decision === 'rejected' && f.reason.includes('근거 수치를 앞세우고')),
      'Cue JSON inbox must include rejection feedback and reason'
    );
    assert.ok(
      (cueInboxJson.recentMeetingRoom || []).some((m) => String(m.text || '').includes('근거 수치를 앞세우고')),
      'Cue recentMeetingRoom must include CEO rejection feedback message'
    );

    const cueInboxText = await (await fetch(`${BASE}/api/agent-inbox/cue?${tokQ}&format=text`)).text();
    assert.ok(cueInboxText.includes('최근 CEO 결재 피드백') && cueInboxText.includes('근거 수치를 앞세우고'), 'Cue text inbox must include rejection feedback');

    // 14. 봇이 결재 필요 업무를 제출하면 팀장 업무함(검수·재가공)을 반드시 거치고, 팀장의 임원 보고서(executiveSummary·refinedReport·recommendedAction)가 결재 카드와 성과품 문서에 반영되는지 검증
    const leadMission = await (
      await fetch(`${BASE}/api/missions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '팀장 재가공 결재 검증',
          directive: 'Cue가 경쟁 앱 동향을 조사해 승인 요청을 올리면 팀장이 재가공해 보고하는지 확인',
          domain: 'business'
        })
      })
    ).json();
    // Cue에게 배정된 승인 필요 업무 1건 확보
    const cueTask = leadMission.tasks[0];
    await fetch(`${BASE}/api/tasks/${encodeURIComponent(cueTask.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigneeId: 'agent_cue' })
    });
    // AGY 팀장 근무 상태 갱신 후 Cue가 결재 요청 제출 → 바로 결재함으로 직행하지 않고 review_pending으로 팀장 검토 대기
    await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`);
    const cueSubmitForLead = await (
      await fetch(`${BASE}/api/agent-inbox/cue/reply?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: cueTask.id,
          message: '경쟁 앱 3곳 가격·기능 초안 조사 완료했습니다.',
          deliverable: '초안 메모: A앱 월 9,900원, B앱 무료+광고, C앱 월 4,900원. 국내 검색 수요 상승 중.',
          requestApproval: true
        })
      })
    ).json();
    assert.equal(cueSubmitForLead.ok, true, 'Cue task submission should succeed');
    assert.equal(cueSubmitForLead.taskStatus, 'review_pending', 'Approval-required bot task must go through Team Lead review_pending first');
    assert.equal(cueSubmitForLead.approvalId, null, 'Approval card must NOT bypass Team Lead before review');

    // 팀장 업무함에서 검수 건을 잡아 양질의 재가공 보고서로 submit
    const jobsList = await (await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`)).json();
    const reviewJob = (jobsList.jobs || []).find((j) => j.purpose === 'review' && String(j.title || '').includes(cueTask.title));
    assert.ok(reviewJob, 'Team Lead desk must contain a review job for the Cue task');
    const claimReview = await (
      await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(reviewJob.id)}/claim?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worker: 'agy_lead' })
      })
    ).json();
    assert.equal(claimReview.ok, true, 'Team Lead claim should succeed');
    assert.ok(claimReview.packet.includes('executiveSummary') && claimReview.packet.includes('refinedReport'), 'Lead packet must request executiveSummary and refinedReport');

    const submitReview = await (
      await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(reviewJob.id)}/submit?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worker: 'agy_lead',
          result: {
            verdict: 'accept',
            score: 9,
            missing: [],
            feedback: '',
            executiveSummary: '경쟁 앱 3곳 분석 결과, 무료+광고 또는 월 4,900원대 구간이 가장 진입 장벽이 낮습니다. 국내 검색 수요 상승이 확인되어 MVP 착수 승인을 권고합니다.',
            refinedReport: '## 핵심 결론\n- 3개 경쟁사 가격대(무료~9,900원) 비교 결과 월 4,900원 프리미엄 모델이 최적입니다.\n\n## 팀장 검토 의견\n- 실무 초안의 핵심 가격 수치를 검증해 의사결정용으로 정리했습니다.',
            recommendedAction: '승인 권고: 월 4,900원 모델 기준으로 MVP 기획 단계 진입'
          }
        })
      })
    ).json();
    assert.equal(submitReview.ok, true, 'Team Lead review submit should succeed');

    // submitLeadJob의 비동기 200ms 핸들러(resumeReviewTask)가 결재 카드를 생성할 때까지 짧게 대기
    let refinedApr = null;
    for (let i = 0; i < 15; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      const afterLeadState = await (await fetch(`${BASE}/api/state`)).json();
      refinedApr = afterLeadState.approvals.find((a) => a.taskId === cueTask.id && a.status === 'pending') || null;
      if (refinedApr) break;
    }
    assert.ok(refinedApr, 'Approval card must be created after Team Lead accepts');
    assert.ok(refinedApr.summary.includes('월 4,900원대 구간'), 'Approval summary must use Team Lead executiveSummary');
    assert.ok((refinedApr.leadBrief || '').includes('## 핵심 결론'), 'Approval must include Team Lead refinedReport as leadBrief');
    assert.ok(refinedApr.proposedAction.includes('승인 권고'), 'Approval proposedAction must use Team Lead recommendedAction');
    assert.equal(refinedApr.leadScore, 9, 'Approval must record Team Lead review score');

    const refinedDoc = await (await fetch(`${BASE}/api/approvals/${encodeURIComponent(refinedApr.id)}/deliverable?format=json`)).json();
    assert.ok(refinedDoc.markdown.includes('총괄 팀장 재가공 보고서') && refinedDoc.markdown.includes('## 핵심 결론'), 'Deliverable markdown must include Team Lead refined report');

    // 15. Cue 등 봇 팀원에 대기 업무가 2건 이상 있을 때 taskId 누락/오류 보고가 다른 프로젝트 업무에 잘못 붙지 않는지 검증
    if (leadMission.tasks.length >= 3) {
      await fetch(`${BASE}/api/tasks/${encodeURIComponent(leadMission.tasks[1].id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeId: 'agent_cue' })
      });
      await fetch(`${BASE}/api/tasks/${encodeURIComponent(leadMission.tasks[2].id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeId: 'agent_cue' })
      });
      // taskId 없이 deliverable 제출 → 임의 업무에 붙이면 안 되고 taskAutoMatchSkipped 경고 반환
      const ambigRes = await (
        await fetch(`${BASE}/api/agent-inbox/cue/reply?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: '보충 보고입니다.', deliverable: '보충 내용' })
        })
      ).json();
      assert.equal(ambigRes.ok, true, 'Ambiguous reply should still post message safely');
      assert.equal(ambigRes.taskId, null, 'Ambiguous reply must NOT auto-attach when 2+ tasks are open');
      assert.equal(ambigRes.taskAutoMatchSkipped, true, 'Ambiguous reply must flag taskAutoMatchSkipped');
      assert.ok(Array.isArray(ambigRes.openTasks) && ambigRes.openTasks.length >= 2, 'Ambiguous reply must list openTasks for retry');

      // 존재하지 않는 taskId → 404 (다른 업무로 폴백 금지)
      const badTaskRes = await fetch(`${BASE}/api/agent-inbox/cue/reply?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 'tsk_nonexistent_999', message: '테스트', deliverable: '테스트' })
      });
      assert.equal(badTaskRes.status, 404, 'Unknown taskId must return 404 instead of attaching to another task');

      // taskId와 다른 missionId 조합 → 400 차단
      const wrongMissionRes = await fetch(`${BASE}/api/agent-inbox/cue/reply?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: leadMission.tasks[1].id, missionId: 'msn_wrong_other', message: '테스트', deliverable: '테스트' })
      });
      assert.equal(wrongMissionRes.status, 400, 'Cross-project taskId/missionId mismatch must return 400');

      // 16. 봇 도구 한계·미확인 보고 → 팀장 검수(한계 반영 통과 + botReply) → 봇 수신함(JSON/text) & 회의실 2방향 피드백 자동 전달 검증
      const benchTask = leadMission.tasks[1];
      await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`);
      const benchDeliverable = [
        '영상 재생·자막을 확인할 수 없어 훅 문구는 추정하지 않고 미확인으로 남겼습니다. 조회수 기준 6개 쇼츠 벤치마크 사례를 정리했습니다.',
        '',
        '| 순위 | 채널 | 제목 | 조회수 | 훅 문구 | 출처 URL |',
        '|---|---|---|---|---|---|',
        '| 1 | 사례A | 정치 이슈 1분 정리 | 42만 | 미확인 | https://www.youtube.com/shorts/example1 |',
        '| 2 | 사례B | 국회 속보 핵심 요약 | 31만 | 미확인 | https://www.youtube.com/shorts/example2 |',
        '| 3 | 사례C | 여론조사 추이 분석 | 27만 | 미확인 | https://www.youtube.com/shorts/example3 |',
        '| 4 | 사례D | 정책 쟁점 비교 | 19만 | 미확인 | https://www.youtube.com/shorts/example4 |',
        '| 5 | 사례E | 현장 발언 핵심 | 15만 | 미확인 | https://www.youtube.com/shorts/example5 |',
        '| 6 | 사례F | 법안 처리 전망 | 12만 | 미확인 | https://www.youtube.com/shorts/example6 |'
      ].join('\n');
      const benchSubmit = await (
        await fetch(`${BASE}/api/agent-inbox/cue/reply?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: benchTask.id,
            missionId: leadMission.mission.id,
            message: '쇼츠 벤치마크 6개 사례 제출합니다. 영상 재생·자막 확인 불가로 훅 문구는 미확인으로 표기했습니다.',
            deliverable: benchDeliverable,
            limitations: ['유튜브 영상 직접 재생·자막 추출 불가로 훅 문구는 추정 없이 미확인 처리'],
            questions: ['공개 제목·조회수 기준 6개 사례로 통과 가능한지, 별도 확인이 필요한지 피드백 부탁드립니다.']
          })
        })
      ).json();
      assert.equal(benchSubmit.ok, true, 'Partial deliverable with honest limitations should submit cleanly');
      assert.equal(benchSubmit.botReportRecorded, true, 'Server must record structured botReport');
      assert.equal(benchSubmit.taskStatus, 'review_pending', 'Substantial partial report with limitations must reach Team Lead review_pending without false non-result bounce');
      assert.ok((benchSubmit.nextStep || '').includes('recentFeedback'), 'Response nextStep must instruct bot to check recentFeedback');

      const benchJobs = await (await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`)).json();
      const benchReviewJob = (benchJobs.jobs || []).find((j) => j.purpose === 'review' && String(j.title || '').includes(benchTask.title));
      assert.ok(benchReviewJob, 'Team Lead desk must contain a review job for the partial benchmark task');
      const benchClaim = await (
        await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(benchReviewJob.id)}/claim?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worker: 'agy_lead' })
        })
      ).json();
      assert.ok(benchClaim.packet.includes('유튜브 영상 직접 재생·자막 추출 불가'), 'Lead review packet must include bot reported limitations');
      assert.ok(benchClaim.packet.includes('acceptedWithGaps') && benchClaim.packet.includes('botReply'), 'Lead review packet must include acceptedWithGaps and botReply schema fields');

      const leadBotReplyText = '영상 재생·자막 불가 한계를 반영해 훅 문구 미확인 상태로 6개 벤치마크 사례를 통과 처리했습니다. 추가 재작업은 필요 없습니다.';
      const benchLeadSubmit = await (
        await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(benchReviewJob.id)}/submit?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worker: 'agy_lead',
            result: {
              verdict: 'accept',
              score: 8,
              missing: ['영상 실제 훅 문구(도구 제약으로 미확인)'],
              feedback: '공개 메타데이터 기준 6개 사례 검증 완료',
              acceptedWithGaps: true,
              botReply: leadBotReplyText,
              executiveSummary: '조회수 기준 쇼츠 벤치마크 6개 사례를 확보했습니다. 봇 도구 제약으로 영상 훅 문구는 미확인으로 투명하게 표기해 통과 처리했습니다.',
              refinedReport: '## 핵심 결론\n- 조회수 기준 6개 쇼츠 사례 확보 완료\n\n## 리스크·확인 포인트\n- 영상 재생·자막 제약으로 훅 문구는 미확인 처리',
              recommendedAction: '완료 인정: 공개 제목·조회수 기준 벤치마크로 다음 대본 기획에 활용'
            }
          })
        })
      ).json();
      assert.equal(benchLeadSubmit.ok, true, 'Team Lead acceptedWithGaps submit should succeed');

      let cueInboxAfterLead = null;
      for (let i = 0; i < 15; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        const res = await (await fetch(`${BASE}/api/agent-inbox/cue?${tokQ}`)).json();
        if ((res.recentFeedback || []).some((f) => f.source === 'lead_review' && f.taskId === benchTask.id)) {
          cueInboxAfterLead = res;
          break;
        }
      }
      assert.ok(cueInboxAfterLead, 'Cue inbox must automatically receive Team Lead review reply in recentFeedback');
      const leadFbEntry = cueInboxAfterLead.recentFeedback.find((f) => f.source === 'lead_review' && f.taskId === benchTask.id);
      assert.equal(leadFbEntry.decision, 'lead_accepted_with_gaps', 'recentFeedback must tag acceptedWithGaps clearly');
      assert.ok(leadFbEntry.reason.includes('추가 재작업은 필요 없습니다'), 'recentFeedback must deliver Team Lead botReply verbatim');
      assert.ok(
        (cueInboxAfterLead.recentMeetingRoom || []).some((m) => String(m.text || '').includes('추가 재작업은 필요 없습니다')),
        'Meeting room must contain Team Lead direct reply to Cue'
      );
      const cueTextAfterLead = await (await fetch(`${BASE}/api/agent-inbox/cue?${tokQ}&format=text`)).text();
      assert.ok(
        cueTextAfterLead.includes('최근 팀장 검수·피드백 답장') && cueTextAfterLead.includes('추가 재작업은 필요 없습니다'),
        'Text inbox must render Team Lead feedback reply section'
      );

      // 16b. 로그인·유튜브 스튜디오·GSC/GA4 업무는 pickTwinBot이 봇 팀원 교차 조사로 복제하지 않는지 단위 검증
      const { pickTwinBot } = await import('../src/lead-engine.js');
      const mockDb = {
        agents: [
          { id: 'agent_aside', name: '개발팀 Aside', active: true },
          { id: 'agent_cue', name: 'Manus Cue', active: true },
          { id: 'agent_pickle', name: '피클', active: true }
        ],
        agentConnections: {
          agent_cue: { lastSeenAt: new Date().toISOString() },
          agent_pickle: { lastSeenAt: new Date().toISOString() }
        },
        tasks: []
      };
      assert.equal(
        pickTwinBot(mockDb, { assigneeId: 'agent_aside', title: '구국열사 유튜브 스튜디오 현재 지표 및 비공개 업로드 상태 실측 확인', description: '' }),
        null,
        'pickTwinBot must NOT clone private YouTube Studio login tasks to external bots'
      );
      assert.equal(
        pickTwinBot(mockDb, { assigneeId: 'agent_aside', title: 'PR 코드 검수 및 서치콘솔·GA4 실측 지표 점검', description: '' }),
        null,
        'pickTwinBot must NOT clone PR code / GSC / GA4 tasks to external bots'
      );

      // 17. 부이(Vooy) 반복 수집·정기 브리핑 배정 보호 + 팀장 보완 요청(revise) 시 검수 대기와 명확히 구분되는 actionRequired/inboxSummary 검증
      const { rebalanceAssignments } = await import('../src/lead-engine.js');
      const mockVooyDb = {
        agents: [
          { id: 'agent_cue', name: 'Manus Cue', active: true, provider: 'manus', tier: 'worker' },
          { id: 'agent_vooy', name: '부이 (vooy)', active: true, provider: 'vooy', tier: 'worker' },
          { id: 'agent_muse', name: 'Meta Muse', active: true, provider: 'muse', tier: 'worker' }
        ],
        agentConnections: {
          agent_cue: { lastSeenAt: new Date().toISOString() },
          agent_vooy: { lastSeenAt: new Date().toISOString() },
          agent_muse: { lastSeenAt: new Date().toISOString() }
        },
        settings: {},
        tasks: []
      };
      const rbVooy = rebalanceAssignments(mockVooyDb, [
        { title: '국내 앱 트렌드·수요 키워드 일일 정기 브리핑', description: '매일 동일 조건 반복 수집', assigneeId: 'agent_vooy' },
        { title: '연말정산 뉴스·검색 트렌드 매일 반복 수집 브리핑', description: '일일 정기 수집', assigneeId: 'agent_cue' }
      ]);
      assert.equal(rbVooy.tasks[0].assigneeId, 'agent_vooy', 'Recurring trend briefing assigned to Vooy must NOT be stolen by Cue via WEB_RE');
      assert.equal(rbVooy.tasks[1].assigneeId, 'agent_vooy', 'Daily recurring collection task should route to connected Vooy');

      const vooyTask = leadMission.tasks[2];
      await fetch(`${BASE}/api/tasks/${encodeURIComponent(vooyTask.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeId: 'agent_vooy' })
      });
      await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`);
      const vooyFirst = await (
        await fetch(`${BASE}/api/agent-inbox/vooy/reply?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: vooyTask.id,
            missionId: leadMission.mission.id,
            message: '정기 브리핑 1차 초안 제출합니다.',
            deliverable: '정기 브리핑 초안입니다. 출처 URL 2건: https://example.com/a https://example.com/b'
          })
        })
      ).json();
      assert.equal(vooyFirst.taskStatus, 'review_pending', 'Vooy first submission should enter review_pending');

      const vooyWaitingInbox = await (await fetch(`${BASE}/api/agent-inbox/vooy?${tokQ}`)).json();
      const vooyWaitingRow = (vooyWaitingInbox.myPendingTasks || []).find((t) => t.id === vooyTask.id);
      assert.equal(vooyWaitingRow?.actionRequired, 'wait_for_lead_review', 'review_pending task must show wait_for_lead_review');
      assert.equal(vooyWaitingInbox.inboxSummary?.waitingReviewCount >= 1, true, 'inboxSummary must count waitingReviewCount');

      const vooyJobs = await (await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`)).json();
      const vooyReviewJob = (vooyJobs.jobs || []).find((j) => j.purpose === 'review' && String(j.title || '').includes(vooyTask.title));
      assert.ok(vooyReviewJob, 'Team Lead desk must contain review job for Vooy task');
      await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(vooyReviewJob.id)}/claim?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worker: 'agy_lead' })
      });
      await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(vooyReviewJob.id)}/submit?${tokQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worker: 'agy_lead',
          result: {
            verdict: 'revise',
            score: 5,
            missing: ['항목별 수집 시각 누락'],
            feedback: '각 행에 수집 시각(YYYY-MM-DD HH:MM KST)을 추가해 재제출하세요.',
            botReply: '항목별 수집 시각(KST)을 추가해 바로 재제출해 주세요.'
          }
        })
      });

      let vooyRevInbox = null;
      for (let i = 0; i < 15; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        const res = await (await fetch(`${BASE}/api/agent-inbox/vooy?${tokQ}`)).json();
        const row = (res.myPendingTasks || []).find((t) => t.id === vooyTask.id);
        if (row && row.actionRequired === 'revise_and_resubmit') {
          vooyRevInbox = res;
          break;
        }
      }
      assert.ok(vooyRevInbox, 'Vooy inbox must immediately flag revise_and_resubmit after Team Lead revise');
      const vooyRevRow = vooyRevInbox.myPendingTasks.find((t) => t.id === vooyTask.id);
      assert.equal(vooyRevRow.needsRevision, true, 'Vooy revised task must set needsRevision=true');
      assert.equal(vooyRevRow.revisionRound, 1, 'Vooy revised task must report revisionRound=1');
      assert.equal(vooyRevInbox.inboxSummary.revisionNeededCount >= 1, true, 'inboxSummary must report revisionNeededCount');
      assert.ok(vooyRevInbox.inboxSummary.headline.includes('보완 재제출 필요'), 'inboxSummary headline must highlight revision needed');
      const vooyRevText = await (await fetch(`${BASE}/api/agent-inbox/vooy?${tokQ}&format=text`)).text();
      assert.ok(
        vooyRevText.includes('팀장 보완 요청 도착') && vooyRevText.includes('항목별 수집 시각(KST)'),
        'Vooy text inbox must clearly mark revision needed instead of review waiting'
      );

      // 18. MCP request_aside_review: AGY가 열려 있는 PR을 Aside 검수 큐(aside_review)로 직접 넘기고 중복 방지·잘못된 URL 차단 검증
      const mcpReviewCall = async (args) =>
        (
          await fetch(`${BASE}/api/mcp?${tokQ}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 88, method: 'tools/call', params: { name: 'request_aside_review', arguments: args } })
          })
        ).json();

      const badReviewRes = await mcpReviewCall({ pr_url: 'https://example.com/not-a-pr', title: '잘못된 PR', summary: '테스트' });
      assert.equal(badReviewRes.result?.isError, true, 'request_aside_review must reject non-GitHub PR URLs');

      const goodReviewRes = await mcpReviewCall({
        pr_url: 'https://github.com/alpinu83/ai-ceo-hub/pull/888',
        title: '테스트 Aside 검수 PR',
        summary: 'npm test 통과, 엣지케이스 확인 부탁드립니다.',
        focus_points: ['순환 참조 여부 확인', '하위 호환성 확인']
      });
      assert.ok(!goodReviewRes.result?.isError, 'request_aside_review should succeed for valid PR URL');
      const goodPayload = JSON.parse(goodReviewRes.result.content[0].text);
      assert.equal(goodPayload.ok, true);
      assert.equal(goodPayload.created, true);
      assert.equal(goodPayload.review_stage, 'aside_review');
      assert.ok(/^OUT-/.test(goodPayload.request_id || ''), 'request_aside_review must return OUT- request_id');

      const asideQueueRes = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=aside`)).json();
      const queuedReview = (asideQueueRes.requests || []).find((r) => r.id === goodPayload.request_id);
      assert.ok(queuedReview, 'Aside polling must immediately see request_aside_review item');
      assert.equal(queuedReview.reviewStage, 'aside_review');
      assert.equal(queuedReview.sourcePrUrl, 'https://github.com/alpinu83/ai-ceo-hub/pull/888');

      // 같은 PR 중복 요청 시 새로 생성하지 않고 기존 요청 반환
      const dupReviewRes = await mcpReviewCall({
        pr_url: 'https://github.com/alpinu83/ai-ceo-hub/pull/888',
        title: '테스트 Aside 검수 PR',
        summary: '중복 호출 테스트'
      });
      const dupPayload = JSON.parse(dupReviewRes.result.content[0].text);
      assert.equal(dupPayload.alreadyQueued, true, 'Duplicate request_aside_review for same PR must deduplicate');
      assert.equal(dupPayload.request_id, goodPayload.request_id, 'Duplicate call must return existing request_id');

      // 18b. MCP request_aside_task: 코드/브라우저/설계 일반 요청을 Aside 작업 큐로 직접 위임 + 검증 + 중복 방지
      const mcpTaskCall = async (args) =>
        (
          await fetch(`${BASE}/api/mcp?${tokQ}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 89, method: 'tools/call', params: { name: 'request_aside_task', arguments: args } })
          })
        ).json();

      const badTaskGoal = await mcpTaskCall({ kind: 'code', title: '짧음', goal: '짧은목표' });
      assert.equal(badTaskGoal.result?.isError, true, 'request_aside_task must reject goals shorter than 10 chars');

      const badRepoTask = await mcpTaskCall({ kind: 'code', title: '잘못된 저장소', goal: '잘못된 저장소 문자열 테스트입니다.', repo: 'not-a-valid-repo' });
      assert.equal(badRepoTask.result?.isError, true, 'request_aside_task must reject invalid owner/repo format');

      const asideCodeTaskRes = await mcpTaskCall({
        kind: 'code',
        title: 'Aside 직접 위임 코드 작업 테스트',
        goal: '대시보드 카드에 작업자별 사용량 요약 섹션을 추가하고 npm test로 검증해 PR을 열어 주세요.',
        repo: 'alpinu83/ai-ceo-hub',
        context: 'AGY 크레딧 절약을 위해 Aside가 직접 구현합니다.'
      });
      assert.ok(!asideCodeTaskRes.result?.isError, 'request_aside_task should succeed for valid code task');
      const asideCodePayload = JSON.parse(asideCodeTaskRes.result.content[0].text);
      assert.equal(asideCodePayload.ok, true);
      assert.equal(asideCodePayload.created, true);
      assert.equal(asideCodePayload.target, 'aside');
      assert.equal(asideCodePayload.repo, 'alpinu83/ai-ceo-hub');
      assert.ok(/^OUT-/.test(asideCodePayload.request_id || ''), 'request_aside_task must return OUT- id');

      const asideTaskQueue = await (await fetch(`${BASE}/api/outsourcing?${tokQ}&worker=aside`)).json();
      assert.ok((asideTaskQueue.requests || []).some((r) => r.id === asideCodePayload.request_id), 'Aside polling must immediately see request_aside_task item');

      const dupTaskRes = await mcpTaskCall({
        kind: 'code',
        title: 'Aside 직접 위임 코드 작업 테스트',
        goal: '같은 제목으로 중복 요청했을 때 기존 요청 ID를 반환해야 합니다.'
      });
      const dupTaskPayload = JSON.parse(dupTaskRes.result.content[0].text);
      assert.equal(dupTaskPayload.alreadyQueued, true, 'Duplicate request_aside_task must deduplicate');
      assert.equal(dupTaskPayload.request_id, asideCodePayload.request_id);

      // 18c. 매칭 미션이 없는 저장소로 위임하면 무관한 프로젝트(유튜브 쇼츠 등) missionId를 붙이지 않음
      const noMatchTaskRes = await mcpTaskCall({
        kind: 'code',
        title: 'Aside 위임 미션 매칭 테스트 (github.io)',
        goal: '매칭되는 프로젝트가 없는 저장소 요청은 무관한 프로젝트에 연결되지 않아야 합니다.',
        repo: 'alpinu83/alpinu83.github.io'
      });
      assert.ok(!noMatchTaskRes.result?.isError, 'request_aside_task should accept an allowed repo without a matching mission');
      const noMatchPayload = JSON.parse(noMatchTaskRes.result.content[0].text);
      const stateAfterAsideTasks = await (await fetch(`${BASE}/api/state`)).json();
      assert.ok(
        stateAfterAsideTasks.missions.some((m) => m.mode === 'project' && !m.isRoutineHub && !/CEO Office/i.test(m.title || '')),
        'fixture: unrelated project missions exist (old fallback would have attached one)'
      );
      const ghIoMission = stateAfterAsideTasks.missions.find((m) => String(m.githubRepo || '').toLowerCase() === 'alpinu83/alpinu83.github.io');
      const noMatchReq = (stateAfterAsideTasks.outsourcing || []).find((r) => r.id === noMatchPayload.request_id);
      assert.ok(noMatchReq, 'request_aside_task item must be stored');
      assert.equal(noMatchReq.missionId || '', ghIoMission?.id || '', 'request_aside_task must not fall back to an unrelated project mission');
      for (const reqId of [asideCodePayload.request_id, goodPayload.request_id]) {
        const hubReq = (stateAfterAsideTasks.outsourcing || []).find((r) => r.id === reqId);
        const hubMsn = hubReq?.missionId ? stateAfterAsideTasks.missions.find((m) => m.id === hubReq.missionId) : null;
        assert.ok(
          !hubReq?.missionId || /ai-ceo-hub/i.test(hubMsn?.githubRepo || '') || /CEO Office/i.test(hubMsn?.title || ''),
          `ai-ceo-hub request ${reqId} must link only to the repo-matched or CEO Office mission`
        );
      }

      // 19. 총괄 팀장 자율 시스템·운영 회고(system_audit) → 교훈 자동 학습 → 개선 제안 결재 카드 → 1클릭 승인 시 개발팀(AGY→Aside) 자동 배정 검증
      await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`);
      const auditTrigger = await (
        await fetch(`${BASE}/api/ops/system-audit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ windowHours: 48 })
        })
      ).json();
      assert.equal(auditTrigger.ok, true, 'Manual system-audit trigger should succeed');
      assert.equal(auditTrigger.status, 'pending', 'System audit should queue into AGY Lead desk when agy_lead is online');
      assert.ok(auditTrigger.telemetry && typeof auditTrigger.telemetry.anomalyScore === 'number', 'Telemetry must include anomalyScore');

      const auditJobs = await (await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`)).json();
      const auditJob = (auditJobs.jobs || []).find((j) => j.purpose === 'system_audit');
      assert.ok(auditJob, 'Lead desk must expose system_audit job to AGY Lead');
      const auditClaim = await (
        await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(auditJob.id)}/claim?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worker: 'agy_lead' })
        })
      ).json();
      assert.ok(
        auditClaim.packet.includes('전사 운영 텔레메트리') && auditClaim.packet.includes('improvementProposals'),
        'System audit lead packet must include operational telemetry and improvementProposals schema'
      );

      const auditSubmit = await (
        await fetch(`${BASE}/api/lead-jobs/${encodeURIComponent(auditJob.id)}/submit?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worker: 'agy_lead',
            result: {
              healthStatus: 'action_needed',
              executiveSummary: '최근 48시간 동안 부이의 보완 재제출 대기가 누적됐고 일부 로그인 업무가 봇 팀원에 남아 있습니다. 자동 재알림 및 규칙 보강을 제안합니다.',
              findings: [
                {
                  area: 'review_loop',
                  severity: 'high',
                  title: '봇 팀원 보완 재제출 대기 장기화',
                  evidence: '부이 보완 재제출 대기 1건 확인',
                  rootCause: '반려 후 봇 폴링 주기와 재제출 안내 불일치'
                }
              ],
              lessonsToRemember: ['로그인 필요 업무는 봇 팀원에 절대 배정하지 않고 Aside로 직행한다.'],
              improvementProposals: [
                {
                  title: '장기 정체 보완 요청 자동 리마인드 추가',
                  priority: 'high',
                  needsCodeChange: true,
                  targetRepo: 'alpinu83/ai-ceo-hub',
                  rationale: '보완 요청이 3시간 이상 미처리되면 대표님이 직접 확인하지 않아도 자동으로 봇 회의실 리마인드를 보냅니다.',
                  concretePlan: 'src/hub/lead-desk-bridge.js에 보완 재제출 3시간 초과 감지 및 회의실 @멘션 리마인드 추가 후 npm test 검증',
                  risk: '중복 알림 방지를 위해 업무당 12시간 쿨다운 필요'
                },
                {
                  title: '쇼츠 벤치마크 공개 메타데이터 기준 고정',
                  priority: 'medium',
                  needsCodeChange: false,
                  rationale: '봇 팀원이 재생 불가한 영상 훅 문구를 억지로 요구하지 않도록 운영 규칙을 고정합니다.',
                  concretePlan: '쇼츠 벤치마크 지시 시 공개 제목·조회수·설명란 기준으로만 완료 기준을 설정한다.'
                }
              ]
            }
          })
        })
      ).json();
      assert.equal(auditSubmit.ok, true, 'System audit submit should succeed');

      let auditAfter = null;
      let codePropApr = null;
      let rulePropApr = null;
      for (let i = 0; i < 15; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        const st = await (await fetch(`${BASE}/api/state`)).json();
        codePropApr = (st.approvals || []).find((a) => a.kind === 'system_improvement' && a.improvementProposal?.needsCodeChange && a.status === 'pending') || null;
        rulePropApr = (st.approvals || []).find((a) => a.kind === 'system_improvement' && a.improvementProposal && !a.improvementProposal.needsCodeChange && a.status === 'pending') || null;
        if (codePropApr && rulePropApr) {
          auditAfter = st;
          break;
        }
      }
      assert.ok(codePropApr && rulePropApr, 'System audit must create CEO approval cards for both code and policy proposals');
      assert.ok((codePropApr.leadBrief || '').includes('구체적 개선 방안'), 'System improvement approval must include structured leadBrief');
      assert.ok(
        (auditAfter.memory?.facts || []).some((f) => String(f.text || '').includes('로그인 필요 업무는 봇 팀원에 절대 배정하지 않고')),
        'System audit lessonsToRemember must be saved into company memory'
      );

      // 19b. 코드 개선 제안 1클릭 승인 → 사내 개발팀(AGY 구현 → Aside 검수) 자동 배정 확인
      const approveCodeProp = await (
        await fetch(`${BASE}/api/approvals/${encodeURIComponent(codePropApr.id)}/decide`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved', ceoNote: '쿨다운 12시간으로 적용해 주세요.' })
        })
      ).json();
      assert.equal(approveCodeProp.approval?.status, 'approved', 'Code improvement approval should succeed');
      const dispatchedId = approveCodeProp.approval?.dispatchedOutsourceId;
      assert.ok(/^OUT-/.test(dispatchedId || ''), 'Approved code improvement proposal must auto-dispatch a dev-team outsourcing request');
      const dispatchedReq = (approveCodeProp.state?.outsourcing || []).find((r) => r.id === dispatchedId);
      assert.equal(dispatchedReq?.kind, 'code', 'Dispatched improvement request must be kind=code');
      assert.equal(dispatchedReq?.codeWorkflow, 'agy_then_aside', 'Dispatched improvement request must use 2-stage agy_then_aside review');
      assert.ok((dispatchedReq?.goal || '').includes('쿨다운 12시간'), 'CEO note must be included in dispatched dev goal');

      // 19c. 운영 규칙 개선 제안 1클릭 승인 → 회사 고정 지침(pinned directive) 반영 확인
      const approveRuleProp = await (
        await fetch(`${BASE}/api/approvals/${encodeURIComponent(rulePropApr.id)}/decide`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved' })
        })
      ).json();
      assert.equal(approveRuleProp.approval?.status, 'approved', 'Policy improvement approval should succeed');
      assert.ok(
        (approveRuleProp.state?.memory?.facts || []).some((f) => f.pinned && String(f.text || '').includes('쇼츠 벤치마크 공개 메타데이터 기준 고정')),
        'Approved policy improvement must be saved as a pinned company directive'
      );

      const auditInspect = await (await fetch(`${BASE}/api/ops/system-audit`)).json();
      assert.equal(auditInspect.ok, true, 'GET /api/ops/system-audit should succeed');
      assert.equal(auditInspect.lastSystemAudit?.healthStatus, 'action_needed', 'lastSystemAudit must reflect completed audit');
    }

    // 20. 결재 승인 의견(ceoNote)이 고정 기억·회의실·같은 업무의 대기 중인 봇 업무·팀장 컨텍스트에 바로 반영되는지 검증
    {
      const { isStandingOrder, buildCompanyContext } = await import('../src/lead-engine.js');
      // v3: 상태 메모("이미 해놨어", "나중에 등록", "후속 진행")는 영구 지침으로 고정하지 않음
      assert.equal(isStandingOrder('콘솔 등록은 이미 해놨어'), false, 'status note (이미 해놨어) is not a standing order');
      assert.equal(isStandingOrder('정산은 나중에 등록한다'), false, 'deferral note is not a standing order');
      assert.equal(isStandingOrder('Aside가 후속 진행하면 돼'), false, 'follow-up note is not a standing order');
      assert.equal(isStandingOrder('앞으로 티스토리는 하지 마'), true, 'explicit standing order still pinned');
      assert.equal(isStandingOrder('콘솔 등록 이미 했어?'), false, 'questions are not standing orders');

      const noteMission = await (
        await fetch(`${BASE}/api/missions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'CI 결재 의견 반영 미션',
            domain: 'business',
            costPolicy: 'balanced',
            directive: '제안서 초안을 만들고 매일 아침 경쟁사 브리핑 세팅하고 식당 예약 준비해줘'
          })
        })
      ).json();
      const noteMissionId = noteMission.mission.id;
      assert.ok(noteMission.tasks.length >= 2, 'note mission needs an approval task and at least one other pending task');
      const noteTaskId = noteMission.tasks[0].id;

      const noteAprRes = await (
        await fetch(`${BASE}/api/mcp`, {
          method: 'POST',
          headers: mcpHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 120,
            method: 'tools/call',
            params: { name: 'request_ceo_approval', arguments: { task_id: noteTaskId, title: 'CI 콘솔 등록 결재', summary: '콘솔 등록 진행 여부', proposed_action: '승인 시 후속 진행' } }
          })
        })
      ).json();
      const noteAprId = JSON.parse(noteAprRes.result.content[0].text).approval_id;
      assert.ok(noteAprId, 'approval for note test must be created');

      const approvalNote = '콘솔 등록은 이미 완료해서 Aside가 후속 진행 가능, 정산은 나중에 등록';
      const noteDecide = await (
        await fetch(`${BASE}/api/approvals/${encodeURIComponent(noteAprId)}/decide`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved', ceoNote: approvalNote })
        })
      ).json();
      assert.equal(noteDecide.approval?.status, 'approved', 'approval with CEO note should succeed');
      assert.equal(noteDecide.approval?.missionId, noteMissionId, 'approval must belong to the note mission');
      const noteState = noteDecide.state;

      // 1) 고정 기억(pinned: true)
      const noteFact = (noteState.memory?.facts || []).find((f) => f.source === 'approval_note' && f.missionId === noteMissionId && String(f.text || '').includes(approvalNote));
      assert.ok(noteFact && noteFact.pinned === true, 'approved CEO note must be saved as a pinned company memory');
      assert.ok(noteFact.text.startsWith('[대표님 결재 의견]'), 'pinned CEO note must be labeled');

      // 2) 회의실 + 미완료 봇 업무(leadNotes·dispatchPrompt)
      assert.ok(
        (noteState.messages || []).some((m) => m.missionId === noteMissionId && m.statusText === '대표님 결재 의견 반영' && String(m.text || '').includes(approvalNote)),
        'approved CEO note must be posted to the meeting room'
      );
      const pendingNoteTasks = (noteState.tasks || []).filter((t) => t.missionId === noteMissionId && t.id !== noteTaskId && ['awaiting_bridge', 'queued'].includes(t.status));
      assert.ok(pendingNoteTasks.length >= 1, 'note mission must keep at least one pending task');
      for (const t of pendingNoteTasks) {
        assert.ok((t.leadNotes || []).some((n) => n.kind === 'ceo_memo' && n.text.includes(approvalNote)), `pending task "${t.title}" must get the CEO note in leadNotes`);
        assert.ok(String(t.dispatchPrompt || '').includes('콘솔 등록은 이미 완료'), `pending task "${t.title}" dispatchPrompt must include the CEO note`);
      }
      const decidedTask = noteState.tasks.find((t) => t.id === noteTaskId);
      assert.equal(decidedTask?.status, 'completed', 'approved task itself is completed');
      assert.ok(!(decidedTask.leadNotes || []).some((n) => n.kind === 'ceo_memo'), 'approved task itself must not get the propagated memo');

      // 3) 팀장 컨텍스트(compact)의 프로젝트 고정 지침에 포함
      const compactCtx = buildCompanyContext(structuredClone(noteState), noteMissionId, { compact: true });
      const pinnedBlock = compactCtx.split('\n\n').find((p) => p.includes('업무에 대한 대표님 고정 지침')) || '';
      assert.ok(pinnedBlock.includes(approvalNote), 'compact company context must include the pinned CEO approval note');
    }

    // 21. 지시 상충·중단 확인 보고는 "가정:" 자동 반려 없이 대표님 확인 대기로 가고, CEO 중단·종료 결재 의견은 모순된 재지시 없이 업무를 접는지 검증
    {
      const { detectNonResult, classifyBlocker, triageGuidance } = await import('../src/lead-engine.js');
      const conflictReport = '원래 지시(티스토리 병행·개설 안내)와 CEO 수정 지시(티스토리 중단)가 상충합니다. 어느 쪽이 유효한지 대표님 확정 전까지 보류하겠습니다. 확정된 지시를 알려 주세요.';
      const conflictNr = detectNonResult(conflictReport);
      assert.equal(conflictNr.nonResult, true, 'conflict report is not a deliverable');
      assert.equal(conflictNr.conflict, true, 'conflict report must be flagged as a directive conflict');
      assert.equal(classifyBlocker(conflictNr.reason), 'conflict', 'conflict report must not be classified as info');
      assert.ok(!triageGuidance('conflict').includes('가정:'), 'conflict guidance must not ask the bot to invent assumptions');
      // 기존 빈 거절 차단은 그대로 유지
      const emptyNr = detectNonResult('필요한 자료가 없어 작성할 수 없습니다. 자료를 알려 주세요.');
      assert.equal(emptyNr.nonResult, true, 'empty refusal is still a non-result');
      assert.ok(!emptyNr.conflict, 'empty refusal is not a directive conflict');
      assert.equal(classifyBlocker(emptyNr.reason), 'info', 'empty refusal stays info');
      assert.ok(triageGuidance('info').includes('가정:'), 'info guidance keeps the assumption rule for empty refusals');

      const cfMission = await (
        await fetch(`${BASE}/api/missions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'CI 지시 상충·중단 미션',
            domain: 'business',
            costPolicy: 'balanced',
            directive: '앱인토스 약관 동의 안내와 티스토리 개설 안내 문구를 정리해줘'
          })
        })
      ).json();
      assert.ok(cfMission.tasks.length >= 2, 'conflict mission needs at least two tasks');
      const [cfTask, stopTask] = cfMission.tasks;
      for (const t of [cfTask, stopTask]) {
        await fetch(`${BASE}/api/tasks/${encodeURIComponent(t.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assigneeId: 'agent_cue' }) });
      }

      // ① 봇이 "지시 상충으로 확인 전까지 보류"를 제출 → "가정:" 반려 없이 대표님 확인 대기(보류)
      const cfSubmit = await (
        await fetch(`${BASE}/api/agent-inbox/cue/reply?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskId: cfTask.id,
            missionId: cfMission.mission.id,
            message: '지시가 상충해 확인 전까지 보류합니다.',
            deliverable: conflictReport,
            questions: ['티스토리 개설 안내를 계속할지, 중단 지시가 유효한지 확정해 주세요.']
          })
        })
      ).json();
      assert.equal(cfSubmit.ok, true, 'conflict report should submit');
      // v3: 지시 상충 언급은 작업 보류·대표님 호출 없이 팀장 메모 + 정상 검수
      assert.notEqual(cfSubmit.taskStatus, 'blocked', 'conflict mention must not block the task by regex');
      assert.ok(!String(cfSubmit.leadBotReply || '').includes('가정:'), 'bot must not receive the "가정:" auto-rejection');
      const cfState = await (await fetch(`${BASE}/api/state`)).json();
      const cfTaskState = cfState.tasks.find((t) => t.id === cfTask.id);
      assert.ok(!(cfTaskState.leadNotes || []).some((n) => String(n.text || '').includes('가정:')), 'no "가정:" triage note on a conflict report');
      assert.ok((cfTaskState.leadNotes || []).some((n) => n.kind === 'conflict' || String(n.text || '').includes('지시 상충')), 'conflict mention is kept as a lead note');
      assert.ok(
        !(cfState.messages || []).some((m) => m.missionId === cfMission.mission.id && m.statusText === '대표님 확인 필요' && String(m.text || '').includes(cfTask.title)),
        'conflict mention must not ping the CEO'
      );

      const askApproval = async (taskId, rpcId) => {
        const res = await (
          await fetch(`${BASE}/api/mcp`, {
            method: 'POST',
            headers: mcpHeaders,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              method: 'tools/call',
              params: { name: 'request_ceo_approval', arguments: { task_id: taskId, title: 'CI 안내 문구 결재', summary: '안내 문구 확인', proposed_action: '승인 시 게시 준비' } }
            })
          })
        ).json();
        return JSON.parse(res.result.content[0].text).approval_id;
      };
      const decide = async (aprId, decision, ceoNote) =>
        (
          await fetch(`${BASE}/api/approvals/${encodeURIComponent(aprId)}/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision, ceoNote })
          })
        ).json();

      // 일반 수정 지시: 지시서 맨 앞에 최신 대표님 지시 + "최신 지시 최우선" 규칙
      const reviseNote = '앱인토스 약관 동의 문구를 먼저 확정해서 다시 올려줘';
      const reviseRes = await decide(await askApproval(stopTask.id, 130), 'revision_requested', reviseNote);
      const revisedTask = reviseRes.state.tasks.find((t) => t.id === stopTask.id);
      assert.ok(['queued', 'awaiting_bridge'].includes(revisedTask.status), 'normal revision re-queues the task');
      assert.ok(String(revisedTask.dispatchPrompt || '').startsWith('[최신 대표님 지시'), 'latest CEO directive must lead the dispatch prompt');
      assert.ok(String(revisedTask.dispatchPrompt || '').includes('최신 타임스탬프의 CEO 지시가 최우선'), 'dispatch prompt must state the latest-CEO-directive priority rule');
      assert.ok((revisedTask.leadNotes || [])[0]?.text.includes(reviseNote) && revisedTask.leadNotes[0].text.includes('최우선'), 'latest lead note carries the CEO note and priority rule');

      // ② CEO 결재 의견에 "티스토리 업무 중단/종료" → 원래 본문으로 재지시하지 않고 업무를 접음
      const stopNote = 'TOSS 광고대행 약관 동의는 완료했고 티스토리 업무는 중단하고 다른 수익모델 찾기 바람';
      const stopRes = await decide(await askApproval(stopTask.id, 131), 'revision_requested', stopNote);
      assert.equal(stopRes.approval?.status, 'revision_requested', 'stop note decision is recorded');
      const stoppedTask = stopRes.state.tasks.find((t) => t.id === stopTask.id);
      assert.equal(stoppedTask.status, 'rejected', 'CEO stop/terminate note must close the task instead of re-dispatching it');
      assert.equal(stoppedTask.ceoDecision?.stoppedByCeo, true, 'stopped task is marked as stopped by the CEO');
      assert.ok(String(stoppedTask.rejectionReason || '').includes('티스토리 업무는 중단'), 'stop reason keeps the CEO note');
      assert.ok(
        (stopRes.state.messages || []).some((m) => m.missionId === cfMission.mission.id && m.statusText === '대표님 중단 지시 반영' && String(m.text || '').includes(stopTask.title)),
        'lead must post that the task was stopped without a contradictory re-dispatch'
      );
    }

    // 23. Bandwidth Optimization: Gzip Compression + ETag/304 Conditional Polling + Vendor Cache-Control
    {
      const stateRes1 = await fetch(`${BASE}/api/state`, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(stateRes1.status, 200, 'initial /api/state returns 200');
      assert.equal(stateRes1.headers.get('content-encoding'), 'gzip', '/api/state must be gzip-compressed');
      const etag1 = stateRes1.headers.get('etag');
      assert.ok(etag1 && etag1.startsWith('W/"'), '/api/state must include weak ETag');
      assert.ok(String(stateRes1.headers.get('access-control-expose-headers') || '').toLowerCase().includes('etag'), 'CORS must expose ETag header');
      await stateRes1.json();

      // Unchanged poll with If-None-Match -> 304 Not Modified (0 bytes)
      const stateRes304 = await fetch(`${BASE}/api/state`, { headers: { 'If-None-Match': etag1 } });
      assert.equal(stateRes304.status, 304, 'unchanged /api/state must return 304 Not Modified');
      assert.equal(await stateRes304.text(), '', '304 response body must be empty');

      // Mutate state -> old ETag must return 200 with a fresh ETag
      const mutRes = await fetch(`${BASE}/api/ops/usage-limits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aside: { limit: 42 } })
      });
      assert.equal(mutRes.status, 200, 'usage limit mutation succeeds');
      const stateRes2 = await fetch(`${BASE}/api/state`, { headers: { 'If-None-Match': etag1 } });
      assert.equal(stateRes2.status, 200, 'mutated /api/state must return 200');
      const etag2 = stateRes2.headers.get('etag');
      assert.ok(etag2 && etag2 !== etag1, 'mutated /api/state must emit a new ETag');

      // Static asset ETag/304 + vendor bundle Cache-Control
      const jsRes1 = await fetch(`${BASE}/app.js`, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(jsRes1.status, 200, '/app.js returns 200');
      assert.equal(jsRes1.headers.get('content-encoding'), 'gzip', '/app.js must be gzip-compressed');
      const jsEtag = jsRes1.headers.get('etag');
      assert.ok(jsEtag, '/app.js must include ETag');
      const jsRes304 = await fetch(`${BASE}/app.js`, { headers: { 'If-None-Match': jsEtag } });
      assert.equal(jsRes304.status, 304, 'unchanged /app.js must return 304 Not Modified');

      const vendorRes = await fetch(`${BASE}/vendor/lucide.min.js`, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(vendorRes.status, 200, '/vendor/lucide.min.js returns 200');
      assert.ok(String(vendorRes.headers.get('cache-control') || '').includes('max-age='), 'vendor bundle must set long-term Cache-Control');
    }

    // 24. Cloud Backup (Gist) Deduplication, Burst Coalescing, and HTTP 403/429 Backoff
    {
      const storeMod = await import('../src/store.js');
      assert.equal(storeMod.parseGistRetryMs('45', 0), 45000, 'Retry-After seconds header is respected');
      assert.equal(storeMod.parseGistRetryMs('9999', 0), 600000, 'Retry-After is capped at 10 minutes');
      assert.equal(storeMod.parseGistRetryMs(null, 0), 60000, 'backoff step 0 defaults to 60s');
      assert.equal(storeMod.parseGistRetryMs(null, 1), 120000, 'backoff step 1 doubles to 120s');
      assert.equal(storeMod.parseGistRetryMs(null, 4), 600000, 'backoff step 4 caps at 600s');

      const origFetch = globalThis.fetch;
      const origToken = process.env.GITHUB_GIST_TOKEN;
      const origGistId = process.env.GITHUB_GIST_ID;
      let patchCount = 0;
      let nextPatchStatus = 200;
      try {
        process.env.GITHUB_GIST_TOKEN = 'test-fake-gist-token';
        process.env.GITHUB_GIST_ID = 'gist_test_123456';
        globalThis.fetch = async (url, init = {}) => {
          const u = String(url);
          if (u.startsWith('https://api.github.com/gists')) {
            if (init.method === 'PATCH') {
              patchCount += 1;
              if (nextPatchStatus === 403) {
                return new Response('secondary rate limit', { status: 403, headers: { 'retry-after': '45' } });
              }
              return new Response(JSON.stringify({ id: 'gist_test_123456' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (u.includes('/gists?')) {
              return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({ id: 'gist_test_123456', files: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return origFetch(url, init);
        };

        await storeMod.initCloudPersistence();
        const sampleA = { missions: [{ id: 'm1', title: 'A' }], tasks: [] };
        const sampleB = { missions: [{ id: 'm1', title: 'B' }], tasks: [] };
        const sampleC = { missions: [{ id: 'm1', title: 'C' }], tasks: [] };

        // 1st flush -> executes PATCH
        assert.equal(await storeMod.flushCloudBackup(sampleA, { force: true }), true, 'initial Gist flush succeeds');
        assert.equal(patchCount, 1, 'initial flush calls PATCH once');

        // Identical payload -> deduplicated (0 extra PATCH)
        assert.equal(await storeMod.flushCloudBackup(sampleA, { force: true }), true, 'unchanged flush returns true');
        assert.equal(patchCount, 1, 'unchanged payload must not trigger duplicate PATCH');

        // Different payload within 15s min interval -> coalesced into timer (0 immediate burst PATCH)
        assert.equal(await storeMod.flushCloudBackup(sampleB), true, 'burst flush is coalesced cleanly');
        assert.equal(patchCount, 1, 'burst flush within 15s must coalesce instead of hammering GitHub');

        // Forced flush hitting HTTP 403 -> enters cooldown & blocks immediate retry
        nextPatchStatus = 403;
        assert.equal(await storeMod.flushCloudBackup(sampleB, { force: true }), false, '403 returns false');
        assert.equal(patchCount, 2, 'forced flush attempted PATCH');
        assert.ok(String(storeMod.getCloudPersistenceStatus().error || '').includes('45초 후 자동 재시도'), '403 records Retry-After cooldown status');

        assert.equal(await storeMod.flushCloudBackup(sampleC, { force: true }), false, 'flush during 403 cooldown is deferred');
        assert.equal(patchCount, 2, 'must not call GitHub PATCH again while in 403 cooldown');
      } finally {
        globalThis.fetch = origFetch;
        if (origToken === undefined) delete process.env.GITHUB_GIST_TOKEN;
        else process.env.GITHUB_GIST_TOKEN = origToken;
        if (origGistId === undefined) delete process.env.GITHUB_GIST_ID;
        else process.env.GITHUB_GIST_ID = origGistId;
      }
    }

    // 25. Fast-Track Orchestration & Unified Shared Mission Context Verification
    {
      const leadEngine = await import('../src/lead-engine.js');
      const orch = await import('../src/orchestrator.js');
      const leadDesk = await import('../src/lead-desk.js');
      const leadOps = await import('../src/hub/lead-ops.js');
      const taskResults = await import('../src/hub/task-results.js');

      assert.equal(leadEngine.LEAD_ENGINE_DEFAULTS.fillIdleBots, false, 'fillIdleBots must default to false (no busywork side-quests)');
      assert.equal(leadEngine.LEAD_ENGINE_DEFAULTS.enableTwinTasks, false, 'enableTwinTasks must default to false (no duplicate slow bot drag)');
      assert.equal(leadEngine.LEAD_ENGINE_DEFAULTS.followUpMinutes, 10, 'followUpMinutes tightened to 10m');
      assert.equal(leadOps.MAX_MILESTONE_ROUNDS, 2, 'MAX_MILESTONE_ROUNDS tightened to 2');
      assert.equal(taskResults.MAX_REVIEW_ROUNDS, 1, 'MAX_REVIEW_ROUNDS tightened to 1');

      const mockMission = {
        id: 'msn_fast_1',
        title: '앱인토스 미니앱 출시',
        directive: '미니앱 2종 구현 및 콘솔 제출 완료',
        domain: 'business',
        phase: 1,
        plan: {
          milestones: [
            { id: 'ms_1', title: '미니앱 MVP 구현', doneWhen: '코드·빌드 테스트 통과', status: 'doing', gate: false },
            { id: 'ms_2', title: '앱인토스 콘솔 제출', doneWhen: '심사 제출 완료', status: 'todo', gate: true }
          ]
        }
      };
      const mockDb = {
        settings: { leadEngine: { ...leadEngine.LEAD_ENGINE_DEFAULTS } },
        agents: [
          { id: 'agent_aside', name: '개발팀 Aside', roleTitle: '개발팀', provider: 'aside', connectionMode: 'bridge', active: true },
          { id: 'agent_pickle', name: '피클', roleTitle: '실행 봇', provider: 'pickle', connectionMode: 'bridge', active: true },
          { id: 'agent_instinct', name: '인스팅스', roleTitle: '연락 봇', provider: 'instinct', connectionMode: 'bridge', active: true },
          { id: 'agent_cue', name: 'Manus Cue', roleTitle: '리서치 봇', provider: 'manus', connectionMode: 'bridge', active: true }
        ],
        agentConnections: {
          agent_cue: { lastSeenAt: new Date().toISOString() },
          agent_pickle: { lastSeenAt: new Date().toISOString() }
        },
        memory: {
          facts: [
            {
              id: 'f1',
              missionId: 'msn_fast_1',
              kind: 'directive',
              pinned: true,
              createdAt: '2026-11-30T06:00:00.000Z',
              text: 'TOSS 광고대행 약관 동의 완료, 티스토리는 중단하고 미니앱 출시에 집중'
            }
          ]
        },
        missions: [mockMission],
        tasks: [
          {
            id: 'tsk_done_1',
            missionId: 'msn_fast_1',
            milestoneId: 'ms_1',
            assigneeId: 'agent_aside',
            title: '미니앱 2종 기본 화면 및 광고 SDK 연동',
            status: 'completed',
            output: '구현 완료',
            review: { executiveSummary: '1분 습관 체크·오늘 지출 한 줄 MVP 및 토스 인앱 광고 연동 완료' }
          },
          {
            id: 'tsk_peer_1',
            missionId: 'msn_fast_1',
            milestoneId: 'ms_1',
            assigneeId: 'agent_aside',
            title: '빌드 검증 및 출시 패키지 생성',
            status: 'outsourced'
          }
        ]
      };
      const targetTask = {
        id: 'tsk_cur_1',
        missionId: 'msn_fast_1',
        milestoneId: 'ms_1',
        assigneeId: 'agent_pickle',
        title: '심사 체크리스트 최종 확인',
        description: '제출 직전 누락 항목 점검',
        acceptance: ['누락 항목 0건 확인']
      };

      // Pickle & Cue receive full work order + shared context with KST timestamp (B-4)
      for (const ag of [mockDb.agents[1], mockDb.agents[3]]) {
        const prompt = orch.buildDispatchPrompt(ag, { ...targetTask, assigneeId: ag.id }, mockMission, mockDb);
        assert.ok(prompt.includes('[공유 작전 맥락 — 전 팀원 동기화]'), `${ag.provider} dispatch prompt must include shared context`);
        assert.ok(prompt.includes('다음 단계: 앱인토스 콘솔 제출'), `${ag.provider} must see next milestone handoff`);
        assert.ok(prompt.includes('[11/30 15:00] TOSS 광고대행 약관 동의 완료'), `${ag.provider} must see KST-stamped pinned CEO directive`);
        assert.ok(prompt.includes('1분 습관 체크·오늘 지출 한 줄 MVP'), `${ag.provider} must see completed upstream deliverable`);
        assert.ok(prompt.includes('빌드 검증 및 출시 패키지 생성'), `${ag.provider} must see active sibling task`);
      }

      // Instinct (shortOnly, A-5) receives ultraCompact 1-line context preserving SMS format without verbose work order
      const instinctPrompt = orch.buildDispatchPrompt(mockDb.agents[2], { ...targetTask, assigneeId: 'agent_instinct' }, mockMission, mockDb);
      assert.ok(instinctPrompt.includes('[공유 맥락]') && instinctPrompt.includes('[인스팅스 문자 지시문]'), 'Instinct gets ultraCompact context + SMS body');
      assert.ok(!instinctPrompt.includes('[이번 작업 지시서'), 'Instinct must NOT get verbose work order');
      assert.ok(instinctPrompt.length < 500, 'Instinct prompt stays concise');

      // Reassignment/revision preserves [최신 대표님 지시] at the top (B-2)
      const ceoRevTask = {
        ...targetTask,
        ceoFeedback: '미니앱 2종만 우선 출시하고 티스토리는 완전히 제외해줘',
        updatedAt: '2026-11-30T07:00:00.000Z'
      };
      const reassignedPrompt = orch.buildDispatchPrompt(mockDb.agents[3], ceoRevTask, mockMission, mockDb);
      assert.ok(reassignedPrompt.startsWith('[최신 대표님 지시'), 'reassigned dispatchPrompt must preserve latest CEO directive at the very top');
      assert.ok(reassignedPrompt.includes('미니앱 2종만 우선 출시'), 'reassigned dispatchPrompt preserves CEO feedback text');

      // C-1: 예전 ceoFeedback보다 나중에 붙은 대표님 메모(ceo_memo)가 선두에 와야 함 (시각 비교)
      const staleFbTask = {
        ...targetTask,
        ceoFeedback: '예전 지시: 티스토리 글 3편 먼저 작성',
        ceoDecision: { action: 'revision_requested', feedback: '예전 지시: 티스토리 글 3편 먼저 작성', at: '2026-11-29T01:00:00.000Z' },
        updatedAt: '2026-12-01T00:00:00.000Z',
        leadNotes: [
          {
            at: '2026-11-30T09:00:00.000Z',
            kind: 'ceo_memo',
            text: '[대표님 결재 의견 반영 · 11/30 18:00 · 최신 지시 우선] 티스토리는 중단하고 미니앱 출시에 집중 — 최신 CEO 지시가 이전 본문·이전 메모와 충돌하면 항상 최신 타임스탬프의 CEO 지시가 최우선이며, 이전 반대 내용은 무시한다.'
          }
        ]
      };
      const staleFbPrompt = orch.buildDispatchPrompt(mockDb.agents[3], staleFbTask, mockMission, mockDb);
      const headBlock = staleFbPrompt.split('\n\n')[0];
      assert.ok(headBlock.startsWith('[최신 대표님 지시 · 11/30 18:00 · 최우선]'), 'newest CEO memo (by timestamp) must lead with its own KST stamp');
      assert.ok(headBlock.includes('티스토리는 중단하고 미니앱 출시에 집중'), 'header carries the newer CEO memo');
      assert.ok(!headBlock.includes('예전 지시'), 'older ceoFeedback must not be labeled as latest');
      assert.ok(!headBlock.includes('[대표님 결재 의견 반영'), 'header body is cleaned of note prefix');

      // Dev team (Aside/AGY) outsource context also includes shared mission context & acceptance criteria
      const outCtx = taskResults.buildOutsourceContext(mockDb, mockMission, targetTask);
      assert.ok(outCtx.includes('[공유 작전 맥락 — 전 팀원 동기화]'), 'outsource context must include shared mission context');
      assert.ok(outCtx.includes('[완료 기준]') && outCtx.includes('누락 항목 0건 확인'), 'outsource context must include acceptance criteria');

      // createLeadTasks does NOT auto-spawn twin duplicate task when enableTwinTasks=false
      const createdNoTwin = leadOps.createLeadTasks(
        mockDb,
        mockMission,
        [{ title: '경쟁 미니앱 정책 리서치', description: '시장 사례 비교', assigneeId: 'agent_cue', isCodeChange: false, milestoneId: 'ms_1' }],
        'ops_cycle'
      );
      assert.equal(createdNoTwin.length, 1, 'createLeadTasks must NOT auto-clone twin task by default');

      // Cooldown-aware hasLiveApiModel (A-2)
      assert.equal(orch.hasLiveApiModel([]), false, 'empty model chain has no live API fallback');
      assert.equal(orch.hasLiveApiModel([{ label: 'gemini:gemini-4-hydrogen' }]), true, 'non-cooling provider counts as live API fallback');

      // Race-free injected-DB askLeadDesk tests (A-1 & B-6):
      // 1) Offline AGY + live API fallback -> returns null immediately (skips 60m Gemini App wait)
      const isolatedDb = { settings: { leadDesk: { enabled: true } }, agentConnections: {}, leadJobs: [], logs: [] };
      assert.equal(leadDesk.getLeadDeskSettings(isolatedDb.settings).enabled, true, 'lead desk enabled asserted explicitly');
      const fastPathRes = leadDesk.askLeadDesk({
        key: `fastpath-live:${Date.now()}`,
        purpose: 'review',
        system: 'sys',
        prompt: 'p',
        hasApiFallback: true,
        db: isolatedDb
      });
      assert.equal(fastPathRes, null, 'offline AGY + live API fallback must return null immediately');
      assert.equal(isolatedDb.leadJobs.length, 0, 'fast-path must not enqueue a lead job');

      // 2a) v3: Gemini 앱 당직 기본 꺼짐 → 오프라인 AGY + API 없음이어도 업무함에 올리지 않음 (null)
      assert.equal(leadDesk.getLeadDeskSettings({}).geminiAppFallback, false, 'gemini app fallback is off by default');
      const offRes = leadDesk.askLeadDesk({ key: `fastpath-off:${Date.now()}`, purpose: 'review', system: 'sys', prompt: 'p', hasApiFallback: false, db: isolatedDb });
      assert.equal(offRes, null, 'with gemini app duty off, no job is queued');
      assert.equal(isolatedDb.leadJobs.length, 0);
      assert.equal(leadDesk.hasLeadDeskWorker(isolatedDb), false, 'gemini app is not counted as a lead worker when off');

      // 2b) 설정으로 켜면: Offline AGY + NO live API fallback (e.g. all APIs cooling) -> enqueues for gemini_app emergency duty
      isolatedDb.settings.leadDesk.geminiAppFallback = true;
      let threwPending = false;
      try {
        leadDesk.askLeadDesk({
          key: `fastpath-noapi:${Date.now()}`,
          purpose: 'review',
          system: 'sys',
          prompt: 'p',
          hasApiFallback: false,
          db: isolatedDb
        });
      } catch (err) {
        threwPending = leadDesk.isLeadPending(err);
      }
      assert.equal(threwPending, true, 'offline AGY + no API fallback must enqueue to gemini_app');
      assert.equal(isolatedDb.leadJobs[0]?.worker, 'gemini_app', 'queued emergency job targets gemini_app');
    }


    // 26. 팀장 자동 정리: 대표님이 접은 일·오래된 곁가지 일을 팀장이 스스로 닫음
    {
      const routinesMod = await import('../src/hub/routines.js');
      const nowMs = Date.parse('2026-12-01T02:00:00.000Z');
      const oldIso = '2026-11-28T05:45:00.000Z';
      const freshIso = '2026-12-01T01:30:00.000Z';
      const stopDecision = { action: 'revision_requested', decision: 'revision_requested', feedback: 'TOSS 광고대행 약관 동의는 완료했고 티스토리 업무는 중단하고 다른 수익모델 찾기 바람', at: '2026-11-28T06:38:49.210Z' };
      const acDb = {
        agents: [
          { id: 'agent_gemini_neon', name: '총괄 팀장', roleTitle: '총괄 팀장', provider: 'gemini', active: true, tier: 'lead' },
          { id: 'agent_cue', name: 'Manus Cue', roleTitle: '리서치 봇', provider: 'manus', connectionMode: 'bridge', active: true },
          { id: 'agent_aside', name: '개발팀 Aside', roleTitle: '개발팀', provider: 'aside', connectionMode: 'bridge', active: true }
        ],
        missions: [{ id: 'msn_ac', title: '대표님 돈벌어다주기', mode: 'project', status: 'in_progress', plan: { milestones: [] } }],
        messages: [],
        logs: [],
        outsourcing: [{ id: 'OUT-AC-1', status: 'open', history: [] }],
        tasks: [
          { id: 'ac_stop', missionId: 'msn_ac', assigneeId: 'agent_cue', title: '티스토리 개설 안내 메시지', status: 'awaiting_bridge', source: 'idle_fill', createdAt: oldIso, ceoDecision: stopDecision, outsourceId: 'OUT-AC-1' },
          { id: 'ac_idle_old', missionId: 'msn_ac', assigneeId: 'agent_cue', title: '곁가지 리서치', status: 'queued', source: 'idle_fill', createdAt: oldIso },
          { id: 'ac_idle_fresh', missionId: 'msn_ac', assigneeId: 'agent_cue', title: '방금 만든 곁가지', status: 'queued', source: 'idle_fill', createdAt: freshIso },
          { id: 'ac_approval', missionId: 'msn_ac', assigneeId: 'agent_cue', title: '결재 대기 건', status: 'awaiting_approval', createdAt: oldIso, ceoDecision: stopDecision },
          { id: 'ac_dev', missionId: 'msn_ac', assigneeId: 'agent_aside', title: '개발팀 작업', status: 'queued', source: 'idle_fill', createdAt: oldIso },
          { id: 'ac_keep', missionId: 'msn_ac', assigneeId: 'agent_cue', title: '계속 진행 건', status: 'awaiting_bridge', createdAt: oldIso, ceoDecision: { action: 'revision_requested', decision: 'revision_requested', feedback: '중단하지 말고 표만 다시 정리해줘', at: oldIso } }
        ]
      };
      const closedNow = routinesMod.autoCloseObsoleteTasks(acDb, nowMs);
      const st = (id) => acDb.tasks.find((t) => t.id === id).status;
      assert.deepEqual(closedNow.map((c) => c.id).sort(), ['ac_idle_old', 'ac_stop'], 'only CEO-stopped and stale idle_fill tasks are auto-closed');
      assert.equal(st('ac_stop'), 'rejected', 'CEO-stopped open task is closed');
      assert.equal(st('ac_idle_old'), 'rejected', 'stale idle_fill task is closed');
      assert.equal(st('ac_idle_fresh'), 'queued', 'fresh idle_fill task stays');
      assert.equal(st('ac_approval'), 'awaiting_approval', 'awaiting_approval is left for the CEO');
      assert.equal(st('ac_dev'), 'queued', 'dev team tasks are not auto-closed');
      assert.equal(st('ac_keep'), 'awaiting_bridge', 'negated stop wording keeps the task');
      assert.equal(acDb.outsourcing[0].status, 'cancelled', 'linked outsourcing request is cancelled together');
      assert.ok(/팀장 자동 정리/.test(acDb.tasks.find((t) => t.id === 'ac_stop').rejectionReason), 'rejection reason is recorded');
      assert.ok(acDb.messages.some((m) => JSON.stringify(m).includes('티스토리 개설 안내 메시지')), 'lead posts a meeting-room note');
      assert.equal(routinesMod.autoCloseObsoleteTasks(acDb, nowMs).length, 0, 'idempotent: nothing more to close');
    }


    // 27. AGY 사용량 한도: 감시기가 접속해 있어도 한도 중이면 팀장 판단·코드 외주를 내주지 않고 API 팀장이 처리
    {
      const usageMod = await import('../src/subscription-usage.js');
      const deskMod = await import('../src/lead-desk.js');
      const outMod = await import('../src/outsourcing.js');
      const nowIso = new Date().toISOString();
      const limitedDb = {
        settings: { leadDesk: { enabled: true } },
        agentConnections: { 'lead:agy_lead': { lastSeenAt: nowIso }, 'worker:antigravity': { lastSeenAt: nowIso } },
        subscriptionSnapshots: { agy: { at: nowIso, by: 'agy-watcher:lead', limited: true } },
        leadJobs: [{ id: 'ldj_t27', key: 'k27', purpose: 'review', worker: 'agy_lead', status: 'open', createdAt: nowIso, queuedAt: nowIso, updatedAt: nowIso }],
        outsourcing: [{ id: 'OUT-T27', kind: 'code', status: 'open', pinnedWorker: 'antigravity', history: [], createdAt: nowIso }],
        logs: []
      };
      assert.equal(usageMod.agyUsageLimited(limitedDb), true, 'fresh limited snapshot counts as limited');
      assert.equal(usageMod.agyUsageLimited({ subscriptionSnapshots: { agy: { at: new Date(Date.now() - 4 * 3600 * 1000).toISOString(), limited: true } } }), false, 'limit without resetAt expires after 3h');
      assert.equal(usageMod.agyUsageLimited({ subscriptionSnapshots: { agy: { at: new Date(Date.now() - 5 * 3600 * 1000).toISOString(), limited: true, resetAt: new Date(Date.now() + 3600 * 1000).toISOString() } } }), true, 'resetAt in the future keeps the limit');
      assert.equal(deskMod.agyLeadAvailable(limitedDb), false, 'online but limited AGY is not available as lead');
      assert.deepEqual(deskMod.listLeadJobs(limitedDb, 'agy_lead'), [], 'limited AGY watcher gets no lead jobs');
      const viaDesk = deskMod.askLeadDesk({ key: 'k27-new', purpose: 'review', system: 's', prompt: 'p', hasApiFallback: true, db: limitedDb });
      assert.equal(viaDesk, null, 'with AGY limited and live API, judgment goes straight to API');
      assert.deepEqual(outMod.listRequests(limitedDb, { worker: 'antigravity' }), [], 'limited AGY coding watcher gets no outsourcing work');
      assert.equal(outMod.listRequests(limitedDb, {}).length, 1, 'CEO-side list still shows the request');
      const okDb = { ...limitedDb, subscriptionSnapshots: {} };
      assert.equal(deskMod.agyLeadAvailable(okDb), true, 'AGY becomes available again once the limit clears');
    }


    // 28. 공식 사용량(5시간·주간) 스냅샷: 앱이 보여 주는 값을 그대로 쓰고, 30분 넘게 안 오면 건수 기준으로 돌아감
    {
      const usageMod2 = await import('../src/subscription-usage.js');
      const offDb = { settings: {}, outsourcing: [], leadJobs: [], agentConnections: {} };
      const resetSoon = new Date(Date.now() + 90 * 60 * 1000).toISOString();
      const resetWeek = new Date(Date.now() + 53 * 3600 * 1000).toISOString();
      const snapA = usageMod2.saveUsageSnapshot(offDb, { worker: 'aside', source: 'official', limited: false, windows: [{ key: '5h', label: '5시간', usedPercent: 29, resetAt: resetSoon }, { key: 'weekly', label: '주간', usedPercent: 23, resetAt: resetWeek }] }, 'usage-reporter:official');
      assert.equal(snapA.source, 'official');
      assert.equal(snapA.remainingPercent, 71, 'remaining comes from the most-used window');
      const snapG = usageMod2.saveUsageSnapshot(offDb, { worker: 'agy', source: 'official', limited: true, windows: [{ key: '5h', label: '5시간', usedPercent: 33, resetAt: resetSoon }, { key: 'weekly', label: '주간', usedPercent: 98, resetAt: resetWeek }] }, 'usage-reporter:official');
      assert.equal(snapG.remainingPercent, 2);
      const u = usageMod2.computeSubscriptionUsage(offDb);
      const ua = u.workers.find((w) => w.id === 'aside');
      const ug = u.workers.find((w) => w.id === 'agy');
      assert.equal(ua.source, 'official', 'official snapshot drives the gauge');
      assert.equal(ua.usedPercent, 29);
      assert.equal(ua.windows.length, 2, 'both windows are exposed for the widget');
      assert.equal(ug.source, 'limited', 'official limited shows as limit reached');
      assert.equal(ug.level, 'limit');
      assert.equal(usageMod2.agyUsageLimited(offDb), true, 'fresh official limit blocks AGY');
      offDb.subscriptionSnapshots.agy.at = new Date(Date.now() - 40 * 60 * 1000).toISOString();
      offDb.subscriptionSnapshots.aside.at = new Date(Date.now() - 40 * 60 * 1000).toISOString();
      assert.equal(usageMod2.agyUsageLimited(offDb), false, 'stale official limit (>30 min) no longer blocks AGY');
      const u2 = usageMod2.computeSubscriptionUsage(offDb);
      assert.equal(u2.workers.find((w) => w.id === 'aside').source, 'count', 'stale official value falls back to counts');
      assert.equal(u2.workers.find((w) => w.id === 'aside').windows, null);
    }


    // 29. 대표님이 정한 담당자 우선 + "OO이 아니고"로 뺀 팀원은 제외
    {
      const orchMod = await import('../src/orchestrator.js');
      const ids = ['agent_muse', 'agent_pickle', 'agent_cue', 'agent_aside'];
      assert.equal(orchMod.detectCeoAssignee('블로그 접속 및 게시는 피클이 아니고 muse로 진행', ids), 'agent_muse', 'negated Pickle, picked Muse');
      assert.equal(orchMod.detectCeoAssignee('Cue에게 맡겨줘', ids), 'agent_cue');
      assert.equal(orchMod.detectCeoAssignee('aside가 준비한게 있으니 내용 받아와', ids), '', 'mentioning Aside as a source is not an assignment');
      assert.equal(orchMod.detectCeoAssignee('피클 말고 진행', ids), '', 'only a negation, no pick');
      assert.equal(orchMod.detectCeoAssignee('muse로 진행하고 피클로 처리', ids), '', 'two picks are ambiguous → no override');
    }

    // 30. 배포 겹침 3자 병합: 부팅 뒤 이 서버에서 한 취소는 살리고, 옛 서버의 다른 변경도 반영
    {
      const { mergeBootReconcile } = await import('../src/store.js');
      const base = { outsourcing: [{ id: 'Z', status: 'open' }, { id: 'G', status: 'open' }], logs: [{ id: 'l1' }], settings: { a: 1, b: 1 } };
      const mine = { outsourcing: [{ id: 'Z', status: 'cancelled' }, { id: 'G', status: 'open' }], logs: [{ id: 'l3' }, { id: 'l1' }], settings: { a: 2, b: 1 } };
      const theirs = { outsourcing: [{ id: 'Z', status: 'open' }, { id: 'G', status: 'claimed' }, { id: 'N', status: 'open' }], logs: [{ id: 'l2' }, { id: 'l1' }], settings: { a: 1, b: 5 } };
      const m = mergeBootReconcile(base, mine, theirs);
      assert.equal(m.outsourcing.find((x) => x.id === 'Z').status, 'cancelled', 'cancel made on the new server survives');
      assert.equal(m.outsourcing.find((x) => x.id === 'G').status, 'claimed', 'old server change is applied');
      assert.ok(m.outsourcing.some((x) => x.id === 'N'), 'item added on the old server is kept');
      assert.deepEqual(m.logs.map((x) => x.id), ['l3', 'l2', 'l1'], 'logs from both servers are kept, new ones first');
      assert.deepEqual(m.settings, { a: 2, b: 5 }, 'settings merge per key');
    }

    // 31. 관문 안전장치: 완료 기준 날짜 해석 ("12/14까지"는 날짜, "2/2건"은 아님)
    {
      const { milestoneDueAt } = await import('../src/hub/lead-ops.js');
      const now = new Date('2026-12-01T08:00:00Z');
      assert.equal(milestoneDueAt({ doneWhen: '12/14까지의 일별 DAU 및 광고 수익 데이터 시트 완성' }, now).toISOString(), '2026-12-15T01:00:00.000Z', 'deadline = next day 10:00 KST');
      assert.equal(milestoneDueAt({ doneWhen: '실제 URL에서 확인 완료(2/2건)' }, now), null, 'a fraction is not a date');
      assert.equal(milestoneDueAt({ doneWhen: '1/5까지 정리' }, now).toISOString(), '2027-01-06T01:00:00.000Z', 'January in December = next year');
      {
        const { plainChangeNotes, ceoChangeExplain } = await import('../src/hub/code-pipeline.js');
        const notes = plainChangeNotes('## 대표님용 설명\n- 네이버 로그인이 필요한 일은 Muse에게만 맡깁니다.\n\n## 변경\n- `src/lead-engine.js`: 함수 추가\n```js\nconst x = 1;\n```');
        assert.deepEqual(notes, ['네이버 로그인이 필요한 일은 Muse에게만 맡깁니다.'], 'only the CEO explanation section is used, no code');
        const ex = ceoChangeExplain({ changeNotes: notes, changedFiles: ['src/a.js', 'scripts/test-e2e.mjs'], lineStats: '+10/-2줄' });
        assert.ok(ex.includes('Muse에게만') && ex.includes('파일 2개') && !/const |=>/.test(ex), 'approval explanation is plain language with scope, no code');
      }
      assert.equal(milestoneDueAt({ title: '숫자 목표 확정 및 12/01 신규 쇼츠 주제 선정', doneWhen: '구국열사 숫자 목표(제안: 구독자 14명→12/15까지 40명) 확정 및 신규 제작 주제 1~2건 대표님 선택 완료' }, now), null, 'a proposed goal date in parentheses is not the milestone deadline');
      assert.equal(milestoneDueAt({ doneWhen: '7일 측정(12/14까지 데이터)' }, now).toISOString(), '2026-12-15T01:00:00.000Z', 'a plain date in parentheses still counts');
    }

    // 32. 대역폭: 3일 지난 끝난 항목은 화면용 상태에서 본문을 줄이고(_slim), 진행 중·최근 항목은 그대로
    {
      const { slimOldItemsForClient } = await import('../src/store.js');
      const long = 'x'.repeat(1000);
      const old = '2026-11-20T00:00:00Z';
      const now = Date.parse('2026-12-01T09:00:00Z');
      const c = slimOldItemsForClient({ tasks: [{ id: 't1', status: 'completed', updatedAt: old, output: long }, { id: 't2', status: 'running', updatedAt: old, output: long }, { id: 't3', status: 'completed', updatedAt: '2026-11-30T00:00:00Z', output: long }], outsourcing: [{ id: 'o1', status: 'accepted', updatedAt: old, result: { document: long } }], approvals: [{ id: 'a1', status: 'pending', createdAt: old, summary: long }] }, now);
      assert.ok(c.tasks[0]._slim && c.tasks[0].output.length < 400, 'old finished task is slimmed');
      assert.equal(c.tasks[1].output.length, 1000, 'running task untouched');
      assert.equal(c.tasks[2].output.length, 1000, 'recent task untouched');
      assert.ok(c.outsourcing[0]._slim, 'old finished request slimmed');
      assert.equal(c.approvals[0].summary.length, 1000, 'pending approval untouched');
      const full = await (await fetch(`${BASE}/api/items/tasks/nope`)).json();
      assert.ok(full.error, 'unknown item returns an error');
    }

    // 33. 네이버 블로그 발행 → Meta Muse 전담 배정 및 팀장 명시 이관("Meta Muse에게 이관") 시 협업 큐(Aside)로 넘기지 않음
    {
      const { isNaverBlogPublishTask, detectHandoffAgentId, rebalanceAssignments } = await import('../src/lead-engine.js');
      const { assessFeasibility } = await import('../src/outsourcing.js');
      const { escalateTask } = await import('../src/hub/task-results.js');

      assert.equal(isNaverBlogPublishTask({ title: '네이버 블로그 신규 경제 글 2건 전체 공개 발행' }), true, 'Naver blog publish should match');
      assert.equal(isNaverBlogPublishTask({ title: '네이버 블로그 기존 연금저축 글 수정' }), true, 'Naver blog edit should match');
      assert.equal(isNaverBlogPublishTask({ title: '경제 블로그 신규 글 2건 원고·수치 검증·이미지 blog-drafts 커밋' }), false, 'blog-drafts commit stays with dev team');
      assert.equal(isNaverBlogPublishTask({ title: '네이버 서치 어드바이저 사이트맵 등록' }), false, 'Search Advisor stays with Aside');
      assert.equal(isNaverBlogPublishTask({ title: '게시 완료 2건 실물 URL·규칙 전수 검수', description: '네이버 블로그 게시 완료 글 비로그인 검수' }), false, 'post-publish URL check stays with Aside');
      assert.equal(isNaverBlogPublishTask({ title: '네이버 블로그 신규 글 2건 발행 상태 비로그인 검수' }), false, 'non-login review is not a publish task');
      assert.equal(isNaverBlogPublishTask({ title: '네이버 블로그 발행 글 GA4 유입 분석' }), false, 'post-publish analytics is not a publish task');
      assert.equal(
        assessFeasibility({ title: '네이버 블로그 신규 글 2건 로그인해서 전체 공개 발행' }).outsource,
        false,
        'Naver blog publish must not auto-outsource to Aside'
      );

      const leadReason = '현재 배정된 Manus Cue는 공개 발행 금지 제약 및 네이버 블로그 로그인·편집기 접근 불가로 본 작업을 수행할 수 없습니다. 네이버 계정(alpinu) 로그인 및 브라우저 발행이 가능한 Meta Muse에게 이관하여 전체 공개 발행을 진행하도록 하세요.';
      assert.equal(detectHandoffAgentId(leadReason, ['agent_cue', 'agent_muse', 'agent_aside']), 'agent_muse', 'explicit Meta Muse handoff should be detected');

      const mockDb = {
        agents: [
          { id: 'agent_cue', name: 'Manus Cue', provider: 'manus', connectionMode: 'mcp', active: true },
          { id: 'agent_muse', name: 'Meta Muse', provider: 'muse', connectionMode: 'mcp', active: true },
          { id: 'agent_aside', name: 'Aside', provider: 'bridge', connectionMode: 'bridge', team: 'dev', active: true }
        ],
        tasks: [],
        missions: [{ id: 'm_blog', title: '네이버 블로그 「엔지니어의 돈 계산 노트」 운영', mode: 'project' }],
        messages: [],
        logs: [],
        outsourcing: [],
        settings: { outsourcing: { enabled: true } },
        agentConnections: {}
      };
      const rb = rebalanceAssignments(mockDb, [
        { title: '네이버 블로그 신규 경제 글 2건 전체 공개 발행', description: 'blog-drafts 원고를 발행', assigneeId: 'agent_cue' }
      ]);
      assert.equal(rb.tasks[0].assigneeId, 'agent_muse', 'rebalanceAssignments should pin Naver blog publish to Meta Muse');

      const task = {
        id: 'tsk_blog_pub',
        missionId: 'm_blog',
        title: '네이버 블로그 신규 경제 글 2건 전체 공개 발행',
        description: '신규 경제 글 2건 발행',
        assigneeId: 'agent_cue',
        status: 'review_pending',
        triage: { retries: 1, tried: ['agent_cue'], escalated: true }
      };
      mockDb.tasks.push(task);
      const escRes = escalateTask(mockDb, task, mockDb.agents[0], mockDb.missions[0], leadReason);
      assert.equal(escRes.handled, true, 'escalateTask should handle handoff');
      assert.equal(task.assigneeId, 'agent_muse', 'escalateTask must hand off to Meta Muse instead of outsourcing to Aside');
      assert.equal(task.status, 'awaiting_bridge', 'Meta Muse task should await MCP bridge pickup');
      assert.equal(mockDb.outsourcing.length, 0, 'no outsourcing request should be created for Aside');
    }

    // 33-1. 네이버 로그인 업무(블로그 관리·통계·애드포스트 등)도 Meta Muse 전담: Cue·피클로 배정·대체·교차 조사 금지, Muse가 못 하면 보류 (대표님 12/2 지시)
    {
      const { isNaverLoginTask, rebalanceAssignments, pickAlternateMember, pickBotOrDevMember, pickTwinBot } = await import('../src/lead-engine.js');
      const { escalateTask } = await import('../src/hub/task-results.js');
      assert.equal(isNaverLoginTask({ title: '네이버 애드포스트·블로그 방문량·쇼핑 커넥트 계정 접근 가능 여부 확인' }), true, 'AdPost/stat account check needs Naver login');
      assert.equal(isNaverLoginTask({ title: '블로그 작업 지시서·원고 확인 및 네이버 블로그 편집 환경 점검' }), true, 'editor environment check needs Naver login');
      assert.equal(isNaverLoginTask({ title: '네이버 블로그 신규 경제 글 2건 전체 공개 발행' }), true, 'publish is a Naver login task');
      assert.equal(isNaverLoginTask({ title: '네이버 블로그 수익화 전략 리서치' }), false, 'public web research stays with research bots');
      assert.equal(isNaverLoginTask({ title: '네이버 블로그 신규 글 2건 발행 상태 비로그인 검수' }), false, 'non-login review stays with Aside');
      assert.equal(isNaverLoginTask({ title: '쇼츠 대본: 예산안 합의', description: '출처 네이버 뉴스 기사, 권한 남용 논란' }), false, 'news source mention is not a login task');
      assert.equal(isNaverLoginTask({ title: '부동산 호가 조사', description: '네이버 로그인 후 관심 매물 호가를 확인' }), true, 'explicit Naver login in description routes to Muse');

      const naverDb = {
        agents: [
          { id: 'agent_cue', name: 'Manus Cue', provider: 'manus', connectionMode: 'mcp', active: true },
          { id: 'agent_pickle', name: '피클', provider: 'pickle', connectionMode: 'mcp', active: true },
          { id: 'agent_muse', name: 'Meta Muse', provider: 'muse', connectionMode: 'mcp', active: true },
          { id: 'agent_aside', name: 'Aside', provider: 'bridge', connectionMode: 'bridge', team: 'dev', active: true }
        ],
        tasks: [],
        missions: [{ id: 'm_blog2', title: '네이버 블로그 운영', mode: 'project' }],
        messages: [],
        logs: [],
        outsourcing: [],
        settings: { outsourcing: { enabled: true } },
        agentConnections: {}
      };
      const loginTask = { title: '네이버 애드포스트·블로그 방문량 계정 접근 확인', description: '로그인해서 확인', assigneeId: 'agent_cue' };
      assert.equal(rebalanceAssignments(naverDb, [{ ...loginTask }]).tasks[0].assigneeId, 'agent_muse', 'rebalance must pin Naver login work to Meta Muse');
      assert.equal(pickAlternateMember(naverDb, loginTask, ['agent_muse']), null, 'no alternate member for Naver login work');
      assert.equal(pickBotOrDevMember(naverDb, loginTask, ['agent_muse'], { maxHours: 1e9 }), null, 'Cue/Pickle must not take over after Muse');
      assert.equal(pickBotOrDevMember(naverDb, loginTask, [], { maxHours: 1e9 })?.id, 'agent_muse', 'Muse first for Naver login work');
      assert.equal(pickTwinBot(naverDb, { ...loginTask, assigneeId: 'agent_muse' }), null, 'no twin copy for Naver login work');

      const museTask = { id: 'tsk_nv_login', missionId: 'm_blog2', title: loginTask.title, description: loginTask.description, assigneeId: 'agent_muse', status: 'review_pending', triage: { retries: 1, tried: ['agent_muse'] } };
      naverDb.tasks.push(museTask);
      const blockRes = escalateTask(naverDb, museTask, naverDb.agents[2], naverDb.missions[0], 'Muse 앱에서 처리하지 못함');
      assert.equal(blockRes.handled, true, 'escalation should be handled');
      assert.equal(museTask.assigneeId, 'agent_muse', 'Naver login work must stay with Muse (not Cue/Pickle)');
      assert.equal(museTask.status, 'blocked', 'Naver login work waits for Muse check instead of moving to another bot');
      assert.equal(naverDb.outsourcing.length, 0, 'no collaboration request for Naver login work');

      const cueTask = { id: 'tsk_nv_cue', missionId: 'm_blog2', title: '부동산 관심 매물 호가 확인', description: '매물 호가 확인', assigneeId: 'agent_cue', status: 'review_pending', triage: { retries: 1, tried: ['agent_cue'] } };
      naverDb.tasks.push(cueTask);
      escalateTask(naverDb, cueTask, naverDb.agents[0], naverDb.missions[0], '네이버 로그인이 필요해 진행 불가', { naverLogin: true });
      assert.equal(cueTask.assigneeId, 'agent_muse', 'Naver login blocker reported by Cue goes to Muse');
    }

    // 34. 팀장 보고·결재 위생(중복 취합·취소 마일스톤·금지 범위 제거 + 프로젝트 미완료 정확 집계) & 서버 자동 실시간 팩트체크
    {
      const { buildCompletionReport, buildMissionDigest } = await import('../src/lead-engine.js');
      const { deliverablesTextFor, liveFactCheckNote } = await import('../src/hub/lead-ops.js');

      const mockDb = {
        agents: [
          { id: 'agent_aside', name: 'Aside' },
          { id: 'agent_muse', name: 'Meta Muse' }
        ],
        missions: [
          {
            id: 'm_clean',
            title: '대표님 돈벌어다주기',
            directive: '앱인토스 미니앱 수익화',
            scope: { focus: '앱인토스 미니앱', exclude: ['티스토리', '블로그'] },
            finalReport: '1. 미니앱 2종 출시 완료\n2. 티스토리+애드센스 전략 수립\n3. 콘솔 주소 https://partners.toss.im/ 확인',
            plan: {
              milestones: [
                { id: 'ms_ok', title: '미니앱 출시', status: 'doing' },
                { id: 'ms_cancel', title: '티스토리 블로그 개설', status: 'cancelled' }
              ]
            },
            deliverables: [
              { title: '[팀장 취합] 미니앱 출시 (1차)', summary: '내부 취합', agentName: '총괄 팀장' },
              { title: '티스토리 블로그 개설 안내', milestoneId: 'ms_cancel', summary: '취소됨', agentName: 'Cue' },
              { title: '미니앱 2종 출시 보고', milestoneId: 'ms_ok', summary: '출시 완료', agentName: 'Aside' },
              { title: '미니앱 2종 출시 보고', milestoneId: 'ms_ok', summary: '중복', agentName: 'Aside' }
            ]
          }
        ],
        tasks: [
          { id: 't_done', missionId: 'm_clean', milestoneId: 'ms_ok', title: '원고 커밋 완료', assigneeId: 'agent_aside', status: 'completed', output: '커밋 완료', updatedAt: '2026-12-01T09:00:00Z' },
          { id: 't_synth', missionId: 'm_clean', milestoneId: 'ms_ok', title: '[팀장 취합] 미니앱 출시 (1차)', source: 'lead_synthesis', assigneeId: 'agent_aside', status: 'completed', output: '중복 취합', updatedAt: '2026-12-01T09:01:00Z' },
          { id: 't_cancel', missionId: 'm_clean', milestoneId: 'ms_cancel', title: '경제 블로그 개설', assigneeId: 'agent_aside', status: 'completed', output: '취소된 마일스톤', updatedAt: '2026-12-01T08:00:00Z' },
          { id: 't_open', missionId: 'm_clean', milestoneId: 'ms_ok', title: '미니앱 실측 대기 작업', assigneeId: 'agent_muse', status: 'awaiting_bridge', description: '실측 대기', updatedAt: '2026-12-01T09:05:00Z' }
        ],
        approvals: [],
        messages: [],
        leadState: { missions: {} }
      };

      const rep = buildCompletionReport(mockDb, 'm_clean', ['t_done', 't_synth', 't_cancel']);
      assert.equal(rep.projectOpenCount, 1, 'open task in same mission must be counted instead of false 0');
      assert.ok(rep.text.includes('이번 완료 1건') && rep.text.includes('프로젝트 진행·대기 중 1건'), 'report header should reflect real done & open counts');
      assert.ok(rep.text.includes('미니앱 실측 대기 작업'), 'open task should be listed in report');
      assert.ok(!rep.text.includes('[팀장 취합]'), 'lead_synthesis meta task should be excluded from report');
      assert.ok(!rep.text.includes('티스토리') && !rep.text.includes('partners.toss.im'), 'excluded scope & dead legacy URL should be stripped from summary');
      assert.ok(!rep.text.includes('따로 처리하실 일은 없습니다'), 'should not claim nothing left while open tasks exist');

      const delivTxt = deliverablesTextFor(mockDb.missions[0]);
      assert.ok(delivTxt.includes('미니앱 2종 출시 보고') && !delivTxt.includes('[팀장 취합]') && !delivTxt.includes('티스토리'), 'deliverablesTextFor should strip meta/cancelled/out-of-scope and deduplicate');
      assert.equal(delivTxt.split('\n').length, 1, 'duplicate deliverable titles should be collapsed to 1');

      const dig = buildMissionDigest(mockDb, 'm_clean');
      assert.ok(dig.includes('범위 제외된 마일스톤') && dig.includes('미니앱 실측 대기 작업') && !dig.includes('[팀장 취합]'), 'digest should note cancelled milestones, prioritize open tasks, and exclude lead_synthesis');

      const mockFetch = async (url) => {
        if (url.includes('youtube.com/oembed') && url.includes('R-UN1vXEQrU')) {
          return { status: 200, ok: true, json: async () => ({ title: '162조 미래대응기금' }) };
        }
        if (url.includes('youtube.com/oembed') && url.includes('5NzQGuIi340')) {
          return { status: 403, ok: false, json: async () => ({}) };
        }
        if (url.includes('rss.blog.naver.com/alpinu.xml')) {
          return {
            status: 200,
            ok: true,
            text: async () => '<rss><channel><item><title><![CDATA[연말정산 환급 가이드]]></title><pubDate>Tue, 01 Dec 2026 04:00:00 +0000</pubDate></item></channel></rss>'
          };
        }
        if (url === 'https://korea-tax-cal.com') return { status: 200, ok: true };
        return { status: 404, ok: false };
      };
      const facts = await liveFactCheckNote(
        {
          shorts: { jobs: [{ missionId: 'm_live', video: { id: 'R-UN1vXEQrU' } }, { missionId: 'm_live', video: { id: '5NzQGuIi340' } }] },
          tasks: [{ missionId: 'm_live', title: '블로그 발행', output: 'https://blog.naver.com/alpinu/224499' }]
        },
        { id: 'm_live', siteUrl: 'https://korea-tax-cal.com', deliverables: [] },
        { fetchFn: mockFetch }
      );
      assert.ok(facts.includes('R-UN1vXEQrU: 공개(Public) 확인됨'), 'YouTube 200 should report Public');
      assert.ok(facts.includes('5NzQGuIi340: 비공개(Private)'), 'YouTube 403 should report Private');
      assert.ok(facts.includes('네이버 블로그(alpinu) RSS 실측: 현재 공개 글 1건') && facts.includes('연말정산 환급 가이드'), 'Naver RSS should report live count and latest title');
      assert.ok(facts.includes('라이브 사이트(https://korea-tax-cal.com): HTTP 200'), 'siteUrl HEAD status should be reported');
    }

    // 35. ai-ceo-hub PR 머지 시 scripts/windows/*.ps1 변경 감지 → PC 감시기 업데이트 작업 Aside 자동 배정
    {
      const { detectPcWatcherUpdates, maybeQueuePcWatcherUpdate } = await import('../src/hub/code-pipeline.js');
      const detected = detectPcWatcherUpdates(['src/lead-desk.js', 'scripts/windows/ceo-hub-agy-lead-watcher.ps1', 'scripts/windows/install-agy-lead-watcher.ps1']);
      assert.equal(detected.length, 1, 'duplicate agy-lead watcher files should deduplicate to 1 update command');
      assert.equal(detected[0].key, 'agy_lead');
      assert.equal(detectPcWatcherUpdates(['public/app.js', 'src/store.js']).length, 0, 'non-watcher PR should not trigger PC update');

      const mockDb = { outsourcing: [], logs: [], missions: [], settings: { outsourcing: { enabled: true } } };
      const req = await maybeQueuePcWatcherUpdate(
        mockDb,
        { repo: 'alpinu83/ai-ceo-hub', prNumber: 122, missionId: '', title: 'Neon 승격' },
        { mergeSha: '1fb5581e', changedFiles: ['scripts/windows/ceo-hub-agy-lead-watcher.ps1'] }
      );
      assert.ok(req && req.pinnedWorker === 'aside', 'PC watcher update should be auto-assigned to Aside');
      assert.ok(req.goal.includes('install-agy-lead-watcher.ps1 -UpdateOnly'), 'goal should include exact update command');
      const dup = await maybeQueuePcWatcherUpdate(
        mockDb,
        { repo: 'alpinu83/ai-ceo-hub', prNumber: 122, missionId: '', title: 'Neon 승격' },
        { mergeSha: '1fb5581e', changedFiles: ['scripts/windows/ceo-hub-agy-lead-watcher.ps1'] }
      );
      assert.equal(dup, null, 'duplicate PC update for same PR should not be created');
    }

    // 36. PWA Service Worker(public/sw.js): GitHub Pages(/ai-ceo-hub/) 푸시 알림 클릭 시 루트(셈노트)가 아닌 /ai-ceo-hub/?view=approvals로 이동
    {
      const swSrc = await (await fetch(`${BASE}/sw.js`)).text();
      assert.ok(!swSrc.includes('self.location.origin'), 'sw.js must not resolve notificationclick against bare origin');
      assert.ok(swSrc.includes('self.registration?.scope'), 'sw.js should resolve notification URL against registration scope');
      const ghScope = 'https://alpinu83.github.io/ai-ceo-hub/';
      assert.equal(new URL('./?view=approvals', ghScope).href, 'https://alpinu83.github.io/ai-ceo-hub/?view=approvals');
    }

    // 37. 스마트 바로 지시(4종 의도 분리 · 고정 지침 오염 방지 · 개발팀 직행) 및 AGY 팀장 실시간 모델 보고
    {
      const { detectQuickOrderIntent } = await import('../src/hub/ceo-chat.js');
      assert.deepEqual(detectQuickOrderIntent('아직 팀장에 agy hydrogen이 있는거 같아 확인해봐'), { mode: 'system_dev', devAction: 'inspect' });
      assert.deepEqual(detectQuickOrderIntent('결재 알람 누르면 매번 셈노트로 가는데 고쳐줘'), { mode: 'system_dev', devAction: 'code' });
      assert.deepEqual(detectQuickOrderIntent('앞으로 쇼츠는 40초 이내로 해'), { mode: 'policy', devAction: '' });
      assert.deepEqual(detectQuickOrderIntent('지금 팀장 무슨 모델이야?'), { mode: 'question', devAction: '' });
      assert.deepEqual(detectQuickOrderIntent('쇼츠 대본 다시 써줘'), { mode: 'project_task', devAction: '' });
      assert.deepEqual(detectQuickOrderIntent('쇼츠 결재 빨리 확인해줘'), { mode: 'project_task', devAction: '' });
      // 사업 프로젝트 버그는 ai-ceo-hub 개발팀 직행이 아니라 해당 프로젝트로
      assert.deepEqual(detectQuickOrderIntent('세금 계산기 버그 고쳐줘'), { mode: 'project_task', devAction: '' });
      assert.deepEqual(detectQuickOrderIntent('네이버 블로그 글 오류 수정해줘'), { mode: 'project_task', devAction: '' });
      // 대표님 실제 원문("확인" 뒤에 '해' 없음)도 개발팀 점검으로
      assert.deepEqual(detectQuickOrderIntent('Agy hydrogen 팀장이 아직도 일하는건지 확인 (Agy neon)으로 다 바뀌어야 함'), { mode: 'system_dev', devAction: 'inspect' });
      // 12/3: 새 프로젝트 생성 지시는 본문에 '절대·금지'가 있어도 고정 지침이 아니라 프로젝트 생성으로
      assert.deepEqual(detectQuickOrderIntent('Trip.com 어필리에이트 프로젝트 생성\n[신규 프로젝트 생성 지시: 트립닷컴 어필리에이트]\n- 허위·과장 문구 사용 절대 금지'), { mode: 'new_project', devAction: '' });
      assert.notEqual(detectQuickOrderIntent('프로젝트 생성은 보류해').mode, 'new_project');
      assert.notEqual(detectQuickOrderIntent('앞으로 앱인토스 업무는 별도 프로젝트로 분리하고 여기서는 다루지 말 것').mode, 'new_project');

      // 37b. PC 감시기 폴링 시 ?model=gemini-4-neon 실시간 기록 및 상태 노출
      const pollRes = await (await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&model=gemini-4-neon&${tokQ}`)).json();
      assert.equal(pollRes.status?.agyModel, 'gemini-4-neon', 'lead-jobs poll must persist reported leadModel');
      assert.ok((pollRes.status?.onDutyLabel || '').includes('Neon'), 'onDutyLabel should reflect reported Neon model');

      const beforeState = await (await fetch(`${BASE}/api/state`)).json();
      assert.equal(beforeState.leadDesk?.agyModel, 'gemini-4-neon', '/api/state must expose live agyModel');
      const pinnedCountBefore = (beforeState.memory?.facts || []).filter((f) => f.pinned).length;

      // 37c. 바로 지시로 시스템/모델 점검 요청 → 고정 지침 오염 없이 Aside 개발팀 직행
      const sysCheckRes = await (
        await fetch(`${BASE}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '아직 팀장에 AGY Hydrogen이 있는 것 같은데 확인해 봐', missionId: '', quickOrder: true })
        })
      ).json();
      assert.equal(sysCheckRes.intake?.mode, 'system_dev', 'system check quickOrder must route as system_dev');
      assert.ok(/^OUT-/.test(sysCheckRes.intake?.outsourceId || ''), 'system_dev quickOrder must create an outsourcing request');
      const createdReq = (sysCheckRes.state?.outsourcing || []).find((r) => r.id === sysCheckRes.intake.outsourceId);
      assert.equal(createdReq?.pinnedWorker, 'aside', 'system inspection quickOrder must route directly to Aside');
      assert.equal(createdReq?.repo, 'alpinu83/ai-ceo-hub');
      assert.ok((createdReq?.goal || '').includes('표면 문구·명칭만 대충 바꾸지 말고'), 'goal must forbid superficial label-only changes');
      const pinnedCountAfterCheck = (sysCheckRes.state?.memory?.facts || []).filter((f) => f.pinned).length;
      assert.equal(pinnedCountAfterCheck, pinnedCountBefore, '1-off system check quickOrder must NOT pollute pinned permanent directives');

      // 37d. 바로 지시 단순 질문 → 고정 지침·외주 미생성
      const qRes = await (
        await fetch(`${BASE}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '지금 팀장 무슨 모델이야?', missionId: '', quickOrder: true })
        })
      ).json();
      assert.equal(qRes.intake?.mode, 'question', 'simple status question must route as question');
      assert.equal(qRes.intake?.outsourceId || '', '', 'simple question must not create outsourcing request');
      const pinnedCountAfterQ = (qRes.state?.memory?.facts || []).filter((f) => f.pinned).length;
      assert.equal(pinnedCountAfterQ, pinnedCountBefore, 'simple question must NOT pollute pinned permanent directives');

      // 37e. 12/2: 바로 지시로 새 프로젝트를 지시하면 "프로젝트를 골라 다시 지시"로 돌려보내지 않고 새 프로젝트로 등록, 팀장 답에 Gemini API 즉답 없음
      const npRes = await (
        await fetch(`${BASE}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '프로젝트명 [Zeta 이사 플랜]\nZeta 이사 갈 집을 찾아서 진행해줘', missionId: '', quickOrder: true })
        })
      ).json();
      const npMission = (npRes.state?.missions || []).find((m) => m.title === 'Zeta 이사 플랜');
      assert.equal(npRes.intake?.mode, 'project_task', 'a new-project quick order is handled as work, not bounced back as a question');
      if (npMission) assert.equal(npMission.mode, 'project', 'named project is created in project mode');
      assert.ok(!(npRes.replies || []).some((r) => /Gemini API|비상 즉답/.test(`${r.senderName} ${r.statusText}`)), 'lead reply must not come from the Gemini API');
      if (npMission) await fetch(`${BASE}/api/missions/${npMission.id}`, { method: 'DELETE' });

      // 37f. 일반 질문은 AGY 팀장 업무함(chat)으로 넘어가고, 답이 제출되면 회의실에 올라감
      const askRes = await (
        await fetch(`${BASE}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '오늘 날짜 기준으로 정리해줄래?', missionId: '' })
        })
      ).json();
      assert.equal(askRes.replies.length, 1, 'one lead placeholder reply');
      assert.equal(askRes.replies[0].statusText, 'AGY 팀장에게 전달', 'lead reply is handed to AGY instead of an API answer');
      const chatJobs = await (await fetch(`${BASE}/api/lead-jobs?token=${encodeURIComponent(mcpToken)}`)).json();
      const chatJob = (chatJobs.jobs || chatJobs || []).find?.((j) => j.purpose === 'chat');
      assert.ok(chatJob, 'a chat job is queued for AGY');
      const subRes = await fetch(`${BASE}/api/lead-jobs/${chatJob.id}/submit?token=${encodeURIComponent(mcpToken)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'agy_lead', result: { reply: '테스트 답변입니다.' } }) });
      assert.equal(subRes.status, 200, 'AGY can submit a chat answer');
      await new Promise((r) => setTimeout(r, 800));
      const afterChat = await (await fetch(`${BASE}/api/state`)).json();
      assert.ok((afterChat.messages || []).some((m) => m.statusText === 'AGY 팀장 답변' && m.text === '테스트 답변입니다.'), 'AGY chat answer is posted to the meeting room');
    }

    // 38. 보안: 비인증 웹 텔레그램 로그인 알림 스팸 차단(403 + IP/UA 로그) · 대표님 전용 /login 발급 검증
    {
      const blockedRes = await fetch(`${BASE}/api/auth/telegram-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.42', 'user-agent': 'ScannerBot/1.0' },
        body: JSON.stringify({})
      });
      assert.equal(blockedRes.status, 403, 'POST /api/auth/telegram-request must be blocked with 403');
      const blockedJson = await blockedRes.json();
      assert.equal(blockedJson.ok, false);
      assert.equal(blockedJson.code, 'TELEGRAM_BOT_LOGIN_ONLY');

      const stateAfterBlock = await (await fetch(`${BASE}/api/state`)).json();
      assert.ok(
        (stateAfterBlock.logs || []).some((l) => String(l.message || '').includes('203.0.113.42') && String(l.message || '').includes('ScannerBot/1.0')),
        'blocked telegram-request attempt must log IP and User-Agent'
      );

      const { issueTelegramLogin } = await import('../src/routes/auth.js');
      const issued = issueTelegramLogin({ force: true });
      assert.equal(issued.ok, true);
      assert.match(issued.code, /^\d{6}$/, 'issued code must be 6 digits');
      assert.match(issued.token, /^[a-f0-9]{48}$/, 'issued token must be 48-char hex');
      assert.ok(issued.pagesLink.includes('https://alpinu83.github.io/ai-ceo-hub/#login='), 'pagesLink must point to GitHub Pages app');
      assert.ok(issued.renderLink.includes('/#login='), 'renderLink must include #login= token');

      const { handleTelegramUpdate } = await import('../src/telegram.js');
      let onLoginCount = 0;
      const mockCallbacks = {
        getSettings: () => ({ telegram: { botToken: '123456:ABCDEF_valid_mock_token_1234567890', chatId: '999888777' } }),
        onLogin: async () => {
          onLoginCount += 1;
          return '';
        }
      };
      const stranger = await handleTelegramUpdate({ message: { chat: { id: 111222333 }, text: '/login' } }, mockCallbacks);
      assert.equal(stranger.handled, false, 'stranger chatId must NOT trigger /login');
      assert.equal(onLoginCount, 0);

      const ceoLogin = await handleTelegramUpdate({ message: { chat: { id: 999888777 }, text: '/login' } }, mockCallbacks);
      assert.equal(ceoLogin.handled, true);
      assert.equal(ceoLogin.command, '/login');
      assert.equal(onLoginCount, 1, 'verified CEO chatId /login must invoke onLogin');

      const appJsSrc = await (await fetch(`${BASE}/app.js`)).text();
      assert.ok(!appJsSrc.includes('/api/auth/telegram-request'), 'public/app.js must not call /api/auth/telegram-request');
    }

    // 39. 바로 지시 코드 수정 요청도 저장된 개발 지침(devPolicy)을 그대로 따름 (작은 수정 / 큰 구현 / 위험·설계 우선)
    {
      const savePolRes = await fetch(`${BASE}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ devPolicy: { small: 'agy_aside', large: 'aside', risky: 'design_first', incident: 'aside' } })
      });
      assert.equal(savePolRes.status, 200, 'PUT /api/settings devPolicy should succeed');

      const largeRes = await (
        await fetch(`${BASE}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '결재 알람 누르면 셈노트로 가는 버그 고쳐줘', missionId: '', quickOrder: true })
        })
      ).json();
      const largeReq = (largeRes.state?.outsourcing || []).find((r) => r.id === largeRes.intake?.outsourceId);
      assert.equal(largeReq?.kind, 'code');
      assert.equal(largeReq?.devCase, 'large', 'bug fix should classify as large');
      assert.equal(largeReq?.pinnedWorker, 'aside', 'large devPolicy=aside must route quickOrder directly to Aside');
      assert.equal(largeReq?.codeWorkflow, '', 'aside solo route should not set agy_then_aside');

      const smallRes = await (
        await fetch(`${BASE}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '홈 화면 버튼 오타 고쳐줘', missionId: '', quickOrder: true })
        })
      ).json();
      const smallReq = (smallRes.state?.outsourcing || []).find((r) => r.id === smallRes.intake?.outsourceId);
      assert.equal(smallReq?.kind, 'code');
      assert.equal(smallReq?.devCase, 'small', 'typo fix should classify as small');
      assert.equal(smallReq?.pinnedWorker, 'antigravity', 'small devPolicy=agy_aside must route to Antigravity first');
      assert.equal(smallReq?.codeWorkflow, 'agy_then_aside', 'small devPolicy=agy_aside must enable agy_then_aside review');

      const riskyRes = await (
        await fetch(`${BASE}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '홈 화면 로그인 보안 패치 고쳐줘', missionId: '', quickOrder: true })
        })
      ).json();
      const riskyReq = (riskyRes.state?.outsourcing || []).find((r) => r.id === riskyRes.intake?.outsourceId);
      assert.equal(riskyReq?.kind, 'code');
      assert.equal(riskyReq?.devCase, 'risky', 'security patch should classify as risky');
      assert.equal(riskyReq?.pinnedWorker, 'aside', 'risky devPolicy=design_first must route design to Aside');
      assert.equal(riskyReq?.codeWorkflow, 'design_first', 'risky devPolicy=design_first must set design_first workflow');
    }

    // 33. 대역폭 4차: 구역별 해시로 바뀐 구역만 받기
    {
      const full = await (await fetch(`${BASE}/api/state`)).json();
      assert.ok(full.__sectionHashes && full.__sectionHashes['tasks~a'] && full.__sectionHashes.logs, 'full state carries section hashes');
      const have = Object.entries(full.__sectionHashes).map(([k, h]) => `${k}:${h}`).join(',');
      const same = await fetch(`${BASE}/api/state?have=${encodeURIComponent(have)}`);
      assert.equal(same.status, 304, 'nothing changed → 304');
      const stale = Object.entries(full.__sectionHashes).map(([k, h]) => `${k}:${k === 'logs' ? 'x' : h}`).join(',');
      const d = await (await fetch(`${BASE}/api/state?have=${encodeURIComponent(stale)}`)).json();
      assert.equal(d.__delta, true, 'delta response');
      assert.ok('logs' in d.sections, 'the changed section is sent');
      assert.ok(Object.keys(d.sections).length < Object.keys(full.__sectionHashes).length, 'unchanged sections are not sent');
    }

    // 34. v3 1단계 안전장치·결재 정책
    {
      const pol = await import('../src/hub/approval-policy.js');
      const blogMission = { title: '네이버 블로그 「엔지니어의 돈 계산 노트」 운영', directive: '블로그 운영 — 매일 경제 글 2건 게시' };
      assert.equal(pol.shouldRaiseCeoApproval({ task: { title: '경쟁 앱 분석 보고서 정리', requiresApproval: true } }).raise, false, 'analysis report is not a CEO approval');
      assert.equal(pol.shouldRaiseCeoApproval({ task: { title: '도메인 결제 진행' } }).raise, true, 'payment needs approval');
      assert.equal(pol.shouldRaiseCeoApproval({ task: { title: '자료 조사', estimatedCostKRW: 5000 } }).raise, true, 'any cost needs approval');
      assert.equal(pol.shouldRaiseCeoApproval({ task: { title: '고객사에 제안서 메일 발송' } }).raise, true, 'external send needs approval');
      assert.equal(pol.shouldRaiseCeoApproval({ task: { title: '12/2 신규 경제 글 네이버 블로그 전체 공개 발행' }, mission: blogMission }).raise, false, 'posting is pre-approved in a blog-operation project');
      assert.equal(pol.shouldRaiseCeoApproval({ task: { title: '네이버 블로그 글 발행' }, mission: { title: '신사업 조사', directive: '시장 조사' } }).raise, true, 'posting outside an authorized project needs approval');
      assert.equal(pol.shouldRaiseCeoApproval({ kind: 'stage_gate' }).raise, true);
      assert.equal(pol.shouldRaiseCeoApproval({ kind: 'deliverable_review' }).raise, false, 'deliverable review cards are not CEO approvals');
      assert.equal(pol.isPublishTask({ title: '네이버 블로그 신규 글 발행' }), true);
      assert.equal(pol.isPublishTask({ title: '네이버 블로그 게시 완료 2건 검수' }), false, 'post-publish check is not a publish task');

      const { parseGateMemo } = await import('../src/hub/lead-ops.js');
      assert.deepEqual(parseGateMemo('완료하지 말고 보류'), { wantsDone: false, wantsDrop: false }, 'negated 완료 is not done');
      assert.deepEqual(parseGateMemo('완료 처리 하지마'), { wantsDone: false, wantsDrop: false });
      assert.deepEqual(parseGateMemo('제외하지 말고 계속 진행'), { wantsDone: false, wantsDrop: false }, 'negated 제외 is not drop');
      assert.equal(parseGateMemo('완료로 처리해').wantsDone, true);
      assert.equal(parseGateMemo('이건 범위 제외해').wantsDrop, true);
      assert.equal(parseGateMemo('블로그는 빼줘').wantsDrop, true);

      const { holdForReviewRetry, REVIEW_RETRY_MAX } = await import('../src/hub/task-results.js');
      const rt = { id: 't_rv', title: '검수 실패 테스트', status: 'running' };
      const r1 = holdForReviewRetry(null, rt, null, 'engine down');
      assert.equal(rt.status, 'review_pending', 'review failure keeps the task in review (not completed)');
      assert.ok(r1.pending && rt.review.retryAfter, 'retry is scheduled');
      rt.review.retryCount = REVIEW_RETRY_MAX;
      holdForReviewRetry(null, rt, null, 'engine down');
      assert.equal(rt.status, 'blocked', 'repeated review failure holds the task instead of completing it');

      const grounding = await import('../src/grounding.js');
      const trSrc = await (await import('node:fs/promises')).readFile(new URL('../src/hub/task-results.js', import.meta.url), 'utf8');
      assert.ok(!/saysNothingToDo\(/.test(trSrc), 'no output-text approval bypass in result processing');
      assert.equal(typeof grounding.saysNothingToDo, 'function');
    }

    // 35. v3 사실 시트·목표 자동 갱신·정기 보고 (1-D·1-E)
    {
      const facts = await import('../src/hub/facts.js');
      const fm = { id: 'm_f1', siteUrl: 'https://korea-tax-cal.com', goal: { metric: '서치콘솔 28일 검색 클릭', target: 300, current: 1 } };
      facts.upsertMissionMetrics(fm, [{ key: 'sc_clicks_28d', label: '검색 클릭(28일)', value: 4, unit: '회', asOf: '2026-11-29T15:00:00Z', source: 'Search Console' }]);
      assert.equal(facts.applyGoalFromFacts(fm), true, 'goal current auto-updates from the linked metric');
      assert.equal(fm.goal.metricKey, 'sc_clicks_28d', 'site click goal links to Search Console clicks by default');
      assert.equal(fm.goal.current, 4);
      facts.upsertMissionMetrics(fm, [{ key: 'sc_clicks_28d', value: 2, asOf: '2026-11-20T00:00:00Z' }]);
      assert.equal(fm.facts.metrics.find((x) => x.key === 'sc_clicks_28d').value, 4, 'an older value does not overwrite a newer one');
      const manual = { id: 'm_f2', siteUrl: 'https://a.example', goal: { metric: '클릭', metricKey: '' }, facts: { metrics: [{ key: 'sc_clicks_28d', value: 9, asOf: new Date().toISOString() }] } };
      assert.equal(facts.applyGoalFromFacts(manual), false, 'explicitly unlinked goal stays manual');
      const rss = '<rss><channel><item><title><![CDATA[글 A]]></title><link>https://blog.naver.com/x/1?fromRss=true</link><pubDate>Wed, 02 Dec 2026 09:29:24 +0900</pubDate></item><item><title>글 B</title><link>https://blog.naver.com/x/2</link><pubDate>Mon, 23 Nov 2026 10:00:00 +0900</pubDate></item></channel></rss>';
      const parsed = facts.parseNaverRss(rss, new Date('2026-12-02T03:00:00Z'));
      assert.equal(parsed.postsToday, 1, 'posts today (KST)');
      assert.equal(parsed.posts7d, 1);
      assert.equal(parsed.latest[0].url, 'https://blog.naver.com/x/1');
      const sheetText = facts.factsSheetText(facts.buildProjectFacts({ tasks: [], memory: { facts: [] } }, fm));
      assert.ok(/사실 시트/.test(sheetText) && /검색 클릭\(28일\): 4/.test(sheetText), 'facts sheet text shows the metric with its time');

      const pr = await import('../src/hub/project-report.js');
      assert.equal(pr.reportSlotKey(['08:30', '19:30'], new Date('2026-12-01T23:40:00Z')), '2026-12-02 08:30', '08:40 KST → 08:30 slot');
      assert.equal(pr.reportSlotKey(['08:30', '19:30'], new Date('2026-12-02T03:00:00Z')), null, '12:00 KST → no report slot');
      assert.equal(pr.reportSlotKey(['23:30'], new Date('2026-12-02T15:10:00Z')), '2026-12-02 23:30', 'slot across midnight');
      assert.deepEqual(pr.normalizeReportTimes(['9:00', '25:00']), ['08:30', '19:30'], 'invalid times fall back to defaults');
      assert.equal(pr.isReportDue(null, '2026-12-02 08:30'), true);
      assert.equal(pr.isReportDue({ slot: '2026-12-02 08:30', status: 'sent' }, '2026-12-02 08:30'), false, 'one report per mission per slot');
      assert.equal(pr.isReportDue({ slot: '2026-12-02 08:30', status: 'writing' }, '2026-12-02 08:30'), true, 'pending lead answer is retried');
      assert.equal(pr.isReportDue({ slot: '2026-12-02 08:30', status: 'sent' }, '2026-12-02 19:30'), true);
      assert.equal(pr.isReportDue(null, null), false);
      assert.equal(pr.consultVerdict('판정: 이견 — 클릭 수가 1주 전 값'), 'disagree');
      assert.equal(pr.consultVerdict('판정: 동의'), 'agree');
      const txt = pr.formatProjectReport({ title: '테스트 프로젝트' }, { headline: '클릭 4회(11/29 기준)', numbers: [{ label: '클릭', value: '4', asOf: '11/29' }], done: ['제목 개선'], issues: [], next: ['설명 개선'], ceoDecisions: [] }, '2026-12-02 08:30');
      assert.ok(txt.includes('12/2 08:30') && txt.includes('클릭 **4**') && !txt.includes('대표님 결정 필요'), 'report formatting');

      const le = await import('../src/lead-engine.js');
      assert.equal(le.LEAD_ENGINE_DEFAULTS.templateCompletionReport, false, 'template completion report is off by default');
      assert.equal(le.getLeadSettings({}).templateCompletionReport, false);
      assert.equal(le.getMissionGoal({ goal: { metric: 'x', metricKey: 'app_dau' } }).metricKey, 'app_dau', 'goal keeps its metric key');

      // 실측치 입력·조회 API
      const fmRes = await (
        await fetch(`${BASE}/api/missions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'CI 사실 시트 검증', domain: 'business', costPolicy: 'balanced', directive: 'CI 사실 시트 검증용 앱 지표 측정 (자동 테스트)' }) })
      ).json();
      const fmid = fmRes.mission.id;
      const bad = await fetch(`${BASE}/api/facts/${fmid}/metrics`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.equal(bad.status, 400, 'metrics array is required');
      const ing = await (
        await fetch(`${BASE}/api/facts/${fmid}/metrics`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: '앱인토스 콘솔', goalMetricKey: 'app_dau', metrics: [{ key: 'app_dau', label: 'DAU', value: 12, unit: '명', asOf: '2026-12-02T01:00:00Z' }, { key: '', value: 1 }] })
        })
      ).json();
      assert.equal(ing.accepted, 1, 'invalid metric rows are skipped');
      assert.equal(ing.goalUpdated, true, 'goal linked by goalMetricKey is updated');
      assert.equal(ing.goal.current, 12);
      const got = await (await fetch(`${BASE}/api/facts/${fmid}`)).json();
      assert.equal(got.sheet.metrics[0].key, 'app_dau');
      assert.ok(/DAU: 12 명/.test(got.text), 'facts text via GET');
      const nf = await fetch(`${BASE}/api/facts/nope/metrics`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ metrics: [{ key: 'a', value: 1 }] }) });
      assert.equal(nf.status, 404);
    }

    // 36. v3 1단계 보완: 보고 문장 자르기·항목 수 제한, 상태 메모 정리, 앱인토스 지표 key
    {
      const prMod = await import('../src/hub/project-report.js');
      const { clampSentence, formatProjectReport } = prMod;
      assert.equal(clampSentence('짧은 문장', 120), '짧은 문장');
      const c1 = clampSentence('항목 A, 항목 B, 항목 C, 항목 D, 항목 E, 항목 F, 항목 G', 20);
      assert.ok(c1.endsWith('…') && c1.length <= 20, 'clamped with ellipsis within the limit');
      assert.ok(/C…$/.test(c1), 'cut at a clause boundary, not mid-word: ' + c1);
      const c2 = clampSentence('기준금리 3.25% 전월세 전환 상한을 계산한 글을 오늘 오후에 발행할 예정이며 이미지 2장과 태그 8개를 넣습니다', 30);
      assert.ok(!/3\.…$|3…$/.test(c2) && c2.length <= 30, 'decimal point is not a sentence boundary: ' + c2);
      const long = '가'.repeat(400);
      const txt = formatProjectReport({ title: '테스트' }, { headline: long, numbers: Array.from({ length: 9 }, (_, i) => ({ label: 'n' + i, value: String(i), asOf: '12/2' })), done: ['한 일 1', '한 일 2', '한 일 3', '한 일 4'], issues: ['한 일 1', '문제 1'], next: ['다음 1'], ceoDecisions: ['결정 1', '결정 2', '결정 3'] }, '2026-12-02 08:30');
      assert.ok(!txt.includes('가'.repeat(141)), 'headline limited to 140');
      assert.equal((txt.match(/^· n\d/gm) || []).length, 6, 'numbers limited to 6');
      assert.ok(!txt.includes('한 일 4'), 'done limited to 3');
      assert.equal((txt.match(/한 일 1/g) || []).length, 1, 'no duplicate item across sections');
      assert.ok(!txt.includes('결정 3'), 'ceo decisions limited to 2');

      const storeMod2 = await import('../src/store.js');
      const { isStatusNoteFact, migrateStatusNoteFacts } = storeMod2;
      assert.equal(isStatusNoteFact('대표님 상시 지침(결재 메모): 이미 완료된 영상 주제임'), true);
      assert.equal(isStatusNoteFact('대표님 바로 지시: 그건 이미 처리했어'), true);
      assert.equal(isStatusNoteFact('대표님 바로 지시: 앞으로 티스토리는 하지 마'), false, 'real directive stays');
      assert.equal(isStatusNoteFact('대표님 상시 지침: 매일 경제 글 2개 게시, 이미 완료된 글은 다시 올리지 말 것'), false, 'imperative marker keeps it');
      assert.equal(isStatusNoteFact('[관문 통과] 이미 완료된 단계'), false, 'only CEO directive facts are touched');
      const mdb = { settings: {}, logs: [], memory: { facts: [{ id: 'a', text: '대표님 상시 지침(결재 메모): 이미 완료된 영상 주제임', pinned: true }, { id: 'b', text: '대표님 바로 지시: 앞으로 피클 말고 Muse로 게시', pinned: true }] } };
      assert.equal(migrateStatusNoteFacts(mdb), 1);
      assert.deepEqual(mdb.memory.facts.map((f) => f.id), ['b']);
      assert.equal(migrateStatusNoteFacts(mdb), 0, 'runs once');

      const factsMod2 = await import('../src/hub/facts.js');
      assert.equal(factsMod2.defaultMetricKey({ goal: { metric: '월 수익' } }), 'ait_revenue_month');
      const mm = { goal: { metric: '월 수익', target: 1000000, current: 0 } };
      factsMod2.upsertMissionMetrics(mm, [{ key: 'ait_revenue_month', value: 420 }, { key: 'ait_dau', value: 12 }]);
      assert.equal(mm.facts.metrics.find((x) => x.key === 'ait_dau').label, '앱인토스 일 이용자(DAU)', 'known label filled in');
      assert.equal(mm.facts.metrics.find((x) => x.key === 'ait_revenue_month').unit, '원');
      assert.equal(factsMod2.applyGoalFromFacts(mm), true);
      assert.equal(mm.goal.current, 420, 'monthly revenue goal follows ait_revenue_month');
    }

    // 37. v3 2단계: 구조화 결재 필드 우선, 같은 목적 중복 차단, 팀장 루프 묶기, 의견 패널
    {
      const pol2 = await import('../src/hub/approval-policy.js');
      const blogM = { title: '네이버 블로그 「엔지니어의 돈 계산 노트」 운영', directive: '블로그 운영 — 매일 경제 글 2건 게시' };
      assert.equal(pol2.shouldRaiseCeoApproval({ task: { title: '결제 수단 조사', category: 'research', needsCeo: 'none' } }).raise, false, 'structured none beats the 결제 keyword');
      assert.equal(pol2.shouldRaiseCeoApproval({ task: { title: '자료 정리', needsCeo: 'money' } }).raise, true, 'structured money raises');
      assert.equal(pol2.shouldRaiseCeoApproval({ task: { title: '오늘 글 올리기', category: 'publish' }, mission: blogM }).raise, false, 'publish in a blog-operation project is pre-approved');
      assert.equal(pol2.shouldRaiseCeoApproval({ task: { title: '오늘 글 올리기', category: 'publish' }, mission: { title: '신사업', directive: '조사' } }).reason, 'external');
      assert.equal(pol2.isPublishTask({ title: '네이버 블로그 글 발행', category: 'content' }), false, 'lead category wins over the keyword');
      assert.equal(pol2.isPublishTask({ title: '오늘 글', category: 'publish' }), true);

      const lops = await import('../src/hub/lead-ops.js');
      assert.equal(lops.taskIntentKey('ms1', '앱 지표 측정 (2차)'), lops.taskIntentKey('ms1', '앱 지표 측정 (3차)'), 'round markers ignored');
      assert.equal(lops.taskIntentKey('ms1', '12/2 신규 경제 글 2건 발행'), lops.taskIntentKey('ms1', '12/3 신규 경제 글 2건 발행'), 'dates ignored');
      assert.notEqual(lops.taskIntentKey('ms1', '경제 글 1 발행'), lops.taskIntentKey('ms1', '경제 글 2 발행'), 'item numbers kept');
      assert.notEqual(lops.taskIntentKey('ms1', '앱 지표 측정'), lops.taskIntentKey('ms2', '앱 지표 측정'), 'milestone is part of the key');
      const nowD = Date.parse('2026-12-02T03:00:00Z');
      const tk = [
        { id: 'a', missionId: 'm', milestoneId: 'ms1', title: '앱 지표 측정 (1차)', status: 'awaiting_bridge', createdAt: '2026-12-02T01:00:00Z' },
        { id: 'b', missionId: 'm', milestoneId: 'ms1', title: '경쟁 앱 조사', status: 'completed', updatedAt: '2026-11-30T00:00:00Z' }
      ];
      assert.equal(lops.findDuplicateIntent(tk, 'm', 'ms1', '앱 지표 측정 (2차)', nowD)?.id, 'a', 'open same-purpose task blocks a re-assignment');
      assert.equal(lops.findDuplicateIntent(tk, 'm', 'ms1', '경쟁 앱 조사', nowD), null, 'completed over 24h ago can be redone');
      const tk2 = [{ id: 'c', missionId: 'm', milestoneId: 'ms1', title: '12/2 경제 글 발행', status: 'completed', updatedAt: '2026-12-02T02:00:00Z' }];
      assert.equal(lops.findDuplicateIntent(tk2, 'm', 'ms1', '12/3 경제 글 발행', nowD), null, 'daily work on a new date is not a duplicate');
      assert.equal(lops.findDuplicateIntent(tk2, 'm', 'ms1', '12/2 경제 글 발행 (2차)', nowD)?.id, 'c', 'same day redo is a duplicate');
      const d1 = lops.nextCycleDueAt(null, nowD);
      assert.equal(d1.dueAt - nowD, lops.OPS_CYCLE_DEBOUNCE_MS, 'first request waits the debounce');
      const d2 = lops.nextCycleDueAt({ firstAt: nowD - 110000 }, nowD);
      assert.equal(d2.dueAt, nowD - 110000 + lops.OPS_CYCLE_MAX_WAIT_MS, 'never waits past the max');

      const pnl = await import('../src/hub/opinion-panel.js');
      const panel = { id: 'p', status: 'open', taskIds: ['x', 'y'], deadlineAt: '2026-12-02T05:00:00Z' };
      assert.equal(pnl.panelReady(panel, [{ id: 'x', status: 'completed' }, { id: 'y', status: 'awaiting_bridge' }], nowD), false, 'waits for the rest before the deadline');
      assert.equal(pnl.panelReady(panel, [{ id: 'x', status: 'completed' }, { id: 'y', status: 'completed' }], nowD), true, 'all answered');
      assert.equal(pnl.panelReady(panel, [{ id: 'x', status: 'completed' }, { id: 'y', status: 'awaiting_bridge' }], Date.parse('2026-12-02T05:01:00Z')), true, 'deadline passed');

      const trm = await import('../src/hub/task-results.js');
      const st = { id: 's', assigneeId: 'agent_cue' };
      assert.equal(trm.supersedeAssignment(Object.assign(st, { assigneeId: 'agent_aside' }), 'agent_cue', 'test'), true);
      assert.deepEqual(st.supersededAssignees, ['agent_cue']);
      assert.equal(trm.isSupersededSubmission(st, 'agent_cue'), true, 'late result from the old assignee is ignored');
      assert.equal(trm.isSupersededSubmission(st, 'agent_aside'), false);

      const noQ = await fetch(`${BASE}/api/missions/nope/opinion-panel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.ok([400, 401].includes(noQ.status), 'question required');
      const noM = await fetch(`${BASE}/api/missions/nope/opinion-panel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: '테스트' }) });
      assert.ok([404, 401].includes(noM.status), 'unknown mission');
    }

    // 38. v3 3단계: 은퇴 구조 정리(IT팀·Gemini 앱 당직 기본 꺼짐), 업무 완료 푸시 중단, MCP 늦은 결과 차단, 새 설정 항목
    {
      const cp = await import('../src/hub/code-pipeline.js');
      const itAgents = [{ id: 'agent_it_dev', team: 'it', active: true }];
      assert.equal(cp.itTeamAvailable({ settings: {}, agents: itAgents }), false, 'IT team is off by default even if its agents are active');
      assert.equal(cp.itTeamAvailable({ settings: { itTeam: { enabled: true } }, agents: itAgents }), true, 'IT team only with explicit setting');

      const ld = await import('../src/lead-desk.js');
      assert.equal(ld.summarizeLeadJob({ id: 'ldj_x', purpose: 'panel', status: 'open' }).purposeLabel, '의견 패널 취합');

      const nt = await import('../src/hub/notify.js');
      assert.equal(nt.notifyTaskCompleted({}, { id: 't', title: 'x' }, 'a'), false, 'no push for every completed task');

      const mcpMod = await import('../src/mcp.js');
      const supTask = { id: 'tsk_s', assigneeId: 'agent_muse', supersededAssignees: ['agent_pickle'] };
      assert.match(mcpMod.mcpSubmissionBlock(supTask, 'agent_pickle'), /다른 팀원에게 넘어가/, 'superseded bot gets a clear message');
      assert.equal(mcpMod.mcpSubmissionBlock(supTask, 'agent_muse'), '', 'current assignee may submit');
      assert.ok(mcpMod.mcpSubmissionBlock(supTask, 'agent_cue'), 'someone else is rejected');

      const stRoutes = await import('../src/routes/settings.js');
      for (const k of ['projectReportVerify', 'templateCompletionReport', 'deliverableReviewCards']) assert.ok(stRoutes.LEAD_ENGINE_BOOL_KEYS.includes(k), k + ' is saveable');
      const saveLe = await fetch(`${BASE}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadEngine: { projectReportVerify: false, templateCompletionReport: true, deliverableReviewCards: false }, leadDesk: { geminiAppFallback: true }, itTeam: { enabled: false } })
      });
      assert.equal(saveLe.status, 200, 'settings save with v3 toggles');
      const leState = await (await fetch(`${BASE}/api/state`)).json();
      assert.equal(leState.settings.leadEngine.projectReportVerify, false, 'report verify toggle saved');
      assert.equal(leState.settings.leadEngine.templateCompletionReport, true, 'template report toggle saved');
      assert.equal(leState.settings.leadDesk.geminiAppFallback, true, 'gemini app fallback toggle saved');
      await fetch(`${BASE}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ leadEngine: { projectReportVerify: true, templateCompletionReport: false }, leadDesk: { geminiAppFallback: false } }) });
    }

    // 39. 대역폭(12/2): POST 응답 변경분(x-state-have) + 계측 표(/api/ops/bandwidth)
    {
      // 구역 해시는 ?have=none:0 응답의 hashes를 씀
      const first = await (await fetch(`${BASE}/api/state?have=none:0`)).json();
      const have = Object.entries(first.hashes || {}).map(([k, h]) => `${k}:${h}`).join(',');
      assert.ok(have.length > 0, 'state exposes section hashes');
      const plainRes = await fetch(`${BASE}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      const plainText = await plainRes.text();
      assert.ok(JSON.parse(plainText).state?.settings, 'without x-state-have the POST/PUT response keeps the full state (MCP·bots unchanged)');
      const deltaRes = await fetch(`${BASE}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-state-have': have }, body: JSON.stringify({}) });
      const deltaText = await deltaRes.text();
      const deltaJson = JSON.parse(deltaText);
      assert.equal(deltaJson.state?.__delta, true, 'with x-state-have the response state is a delta');
      assert.equal(deltaJson.state?.partial, true, 'POST delta is partial (keeps sections it does not carry)');
      assert.ok(deltaText.length < plainText.length / 2, `delta response is much smaller (${deltaText.length} vs ${plainText.length})`);
      assert.ok(!('missions' in (deltaJson.state.sections || {})), 'unchanged sections are not resent');
      const bwRep = await (await fetch(`${BASE}/api/ops/bandwidth?hours=2`)).json();
      assert.ok(bwRep.totals.requests > 0 && Array.isArray(bwRep.top) && bwRep.top.length > 0, 'bandwidth report has rows');
      assert.ok(bwRep.top.some((r) => r.group === 'GET /api/state'), 'state polling is grouped by route');
      const st2 = await (await fetch(`${BASE}/api/state`)).json();
      assert.equal(st2.opsBandwidth, undefined, 'raw bandwidth data is not sent to the screen');
    }

    // 40. 자가 복구·팀장 선제 감지(12/2): 오판 waiting 자동 해제 · 오프라인 고정 협업 자동 이관 · 정체 4종 선제 감사 텔레메트리
    {
      const now = Date.parse('2026-12-02T09:30:00Z');
      const { unstickStaleWaitingMilestone } = await import('../src/hub/lead-ops.js');
      const mockDb = { logs: [] };
      const falseWaitMission = {
        id: 'm_false_wait',
        title: '유튜브 쇼츠',
        mode: 'project',
        status: 'in_progress',
        plan: {
          milestones: [
            {
              id: 'ms1',
              title: '숫자 목표 확정 및 주제 선정',
              doneWhen: '구독자 중간 목표 확정 (제안: 구독자 14명→12/15까지 40명)',
              status: 'waiting',
              waitUntil: '2026-12-16T01:00:00.000Z'
            }
          ]
        }
      };
      const unstuck = unstickStaleWaitingMilestone(mockDb, falseWaitMission, now);
      assert.ok(unstuck && falseWaitMission.plan.milestones[0].status === 'todo' && !falseWaitMission.plan.milestones[0].waitUntil, 'false parenthetical waiting milestone must auto-unstick to todo');

      // 라이브 12/2 실제 문구: 괄호 밖에 이미 지난 날짜("2026-12-01 10:21 수집")가 있어도 미래 기한이 없으면 해제돼야 함
      const liveFalseWait = {
        id: 'm_live_false_wait',
        title: '유튜브 쇼츠',
        mode: 'project',
        status: 'in_progress',
        plan: {
          milestones: [
            {
              id: 'ms_live',
              title: '숫자 목표 확정 및 12/01 신규 쇼츠 주제 선정',
              doneWhen: '구국열사(@구국열사) 숫자 목표(제안: 구독자 14명→12/15까지 40명) 확정 및 2026-12-01 10:21 수집 뉴스 후보 10건 중 기완료·중복 제외 신규 제작 주제 1~2건 대표님 선택 완료',
              status: 'waiting',
              waitUntil: '2026-12-16T01:00:00.000Z'
            }
          ]
        }
      };
      assert.ok(unstickStaleWaitingMilestone(mockDb, liveFalseWait, now) && liveFalseWait.plan.milestones[0].status === 'todo', 'waiting with only past dates outside parentheses must auto-unstick');

      const realWaitMission = {
        id: 'm_real_wait',
        title: '대표님 돈벌어다주기',
        mode: 'project',
        status: 'in_progress',
        plan: {
          milestones: [
            {
              id: 'ms_real',
              title: '14일 수익 측정',
              doneWhen: '12/14까지 14일 데이터 수집 완료',
              status: 'waiting',
              waitUntil: '2026-12-15T01:00:00.000Z'
            }
          ]
        }
      };
      assert.equal(unstickStaleWaitingMilestone(mockDb, realWaitMission, now), null, 'real dated waiting milestone must remain waiting');

      const manualWaitMission = {
        id: 'm_manual_wait',
        title: '수동 대기',
        mode: 'project',
        status: 'in_progress',
        plan: {
          milestones: [
            {
              id: 'ms_man',
              title: '대표님 수동 대기',
              doneWhen: '추후 확인',
              status: 'waiting',
              waitUntil: '2026-12-15T01:00:00.000Z',
              manualWaitUntil: true
            }
          ]
        }
      };
      assert.equal(unstickStaleWaitingMilestone(mockDb, manualWaitMission, now), null, 'CEO manualWaitUntil milestone must not be auto-cleared');

      // 40a. 대기 기한이 지난 waiting 마일스톤은 감시기가 운영 사이클을 다시 돌려야 함 (12/3 쇼츠: 13:00 대기 후 4시간+ 정지)
      const { isWaitingMilestoneExpired } = await import('../src/hub/lead-ops.js');
      const expiredWaitMission = {
        id: 'm_expired_wait',
        title: '유튜브 쇼츠',
        mode: 'project',
        status: 'in_progress',
        plan: {
          milestones: [
            { id: 'ms_done', title: '이전 단계', status: 'done' },
            {
              id: 'ms_exp',
              title: '공개 쇼츠 전수 지표 실측 및 구독·좋아요 정체 판정',
              doneWhen: '구독자 15명 이상 달성 및 좋아요 순증 유지 확인 시 완료',
              status: 'waiting',
              waitUntil: new Date(now - 3 * 3600 * 1000).toISOString(),
              manualWaitUntil: true
            }
          ]
        }
      };
      assert.equal(isWaitingMilestoneExpired(expiredWaitMission, now), true, 'waiting milestone past its waitUntil must be resumed by the watchdog');
      assert.equal(isWaitingMilestoneExpired(realWaitMission, now), false, 'waiting milestone before its waitUntil must stay waiting');
      assert.equal(isWaitingMilestoneExpired(manualWaitMission, now), false, 'CEO manual future wait must stay waiting');
      assert.equal(isWaitingMilestoneExpired({ plan: { milestones: [{ id: 'x', status: 'todo' }] } }, now), false, 'non-waiting milestone is not an expired wait');

      // 40b. 오프라인 pinnedWorker 2h+ 미착수 → 온라인 대체 개발자 자동 이관
      const { autoFallbackStalledPinned } = await import('../src/hub/outsourcing-bridge.js');
      const fbDb = {
        logs: [],
        agentConnections: {
          'worker:antigravity': { lastSeenAt: new Date(now - 3 * 3600 * 1000).toISOString() },
          'worker:aside': { lastSeenAt: new Date(now - 2 * 60 * 1000).toISOString() }
        },
        outsourcing: [
          {
            id: 'OUT-STALL-1',
            kind: 'code',
            status: 'open',
            worker: 'antigravity',
            pinnedWorker: 'antigravity',
            codeWorkflow: 'agy_then_aside',
            reviewStage: '',
            title: 'kr-calc-hub 연말정산 반영',
            createdAt: new Date(now - 4 * 3600 * 1000).toISOString(),
            updatedAt: new Date(now - 4 * 3600 * 1000).toISOString(),
            history: []
          },
          {
            id: 'OUT-REWORK-1',
            kind: 'code',
            status: 'open',
            worker: 'antigravity',
            pinnedWorker: 'antigravity',
            reviewStage: 'agy_rework',
            title: 'PR 재작업은 브랜치 전담이라 유지',
            createdAt: new Date(now - 4 * 3600 * 1000).toISOString(),
            updatedAt: new Date(now - 4 * 3600 * 1000).toISOString(),
            history: []
          }
        ]
      };
      const moved = autoFallbackStalledPinned(fbDb, now);
      assert.equal(moved.length, 1, 'only non-reviewStage stalled pinned request should fallback');
      assert.equal(moved[0].id, 'OUT-STALL-1');
      assert.equal(moved[0].to, 'aside');
      assert.equal(fbDb.outsourcing[0].pinnedWorker, 'aside');
      assert.equal(fbDb.outsourcing[0].codeWorkflow, '', 'aside fallback clears agy_then_aside');
      assert.equal(fbDb.outsourcing[1].pinnedWorker, 'antigravity', 'agy_rework must stay pinned');

      // 40c. 팀장 선제 감지 텔레메트리: 멈춘 프로젝트·미착수 협업·쇼츠 제작 정체·무관 작업 혼입 4종 모두 포착
      const { collectSystemAuditTelemetry } = await import('../src/hub/system-audit.js');
      const tel = collectSystemAuditTelemetry(
        {
          agents: [],
          missions: [
            {
              id: 'm_shorts',
              title: '유튜브 쇼츠',
              mode: 'project',
              status: 'in_progress',
              updatedAt: new Date(now - 5 * 3600 * 1000).toISOString(),
              plan: { milestones: [{ id: 'ms1', title: '신규 제작', doneWhen: '업로드', status: 'todo' }] }
            },
            { id: 'm_re', title: '부동산 Search', mode: 'project', status: 'in_progress', directive: '대치동 매입 후보지' }
          ],
          tasks: [
            { id: 't_ghost', missionId: 'm_re', title: '네이버 블로그 관리 및 발행 권한 확인', status: 'awaiting_bridge', assigneeId: 'agent_muse' }
          ],
          approvals: [],
          leadJobs: [],
          outsourcing: [
            { id: 'OUT-9H', title: 'kr-calc-hub 배포', status: 'open', pinnedWorker: 'antigravity', updatedAt: new Date(now - 9 * 3600 * 1000).toISOString() }
          ],
          shorts: {
            lastKickError: 'HTTP 502',
            jobs: [{ id: 'sj_1', status: 'queued', script: { title: '속보 쇼츠' }, updatedAt: new Date(now - 3 * 3600 * 1000).toISOString() }]
          },
          leadState: { missions: { m_shorts: { lastPlanAt: new Date(now - 4 * 3600 * 1000).toISOString() } } },
          memory: { facts: [] }
        },
        { windowHours: 24, now }
      );
      assert.equal(tel.stalledProjects.length, 1, 'stalled idle project must be detected');
      assert.equal(tel.stalledOutsourcing.length, 1, '2h+ open outsourcing must be detected');
      assert.equal(tel.shortsQueueStalls.length, 1, '1h+ queued shorts job with transient 502 must be detected');
      assert.equal(tel.crossProjectTasks.length, 1, 'blog task inside real-estate project must be detected');
      assert.ok(tel.summaryMarkdown.includes('선제 감지') && tel.summaryMarkdown.includes('HTTP 502'), 'summaryMarkdown must highlight all proactive stall findings');
    }

    // 41. 감사 오탐 제거(Meta Muse 네이버 전담 · 쇼츠 403 토큰 권한 분리) + 대표님 확인 카드 답변 입력란·선택지(choices)
    {
      const now = Date.parse('2026-12-02T10:30:00Z');
      const { collectSystemAuditTelemetry } = await import('../src/hub/system-audit.js');
      const telClean = collectSystemAuditTelemetry(
        {
          agents: [
            { id: 'agent_muse', name: 'Meta Muse', active: true },
            { id: 'agent_cue', name: 'Manus Cue', active: true }
          ],
          missions: [{ id: 'm_blog', title: '네이버 블로그 운영', mode: 'project', status: 'in_progress' }],
          tasks: [
            {
              id: 't_muse_ok',
              missionId: 'm_blog',
              title: '12/2 신규 경제 글 2건 네이버 블로그 전체 공개 발행',
              description: '네이버 로그인 계정으로 blog.naver.com/alpinu 발행',
              status: 'awaiting_bridge',
              assigneeId: 'agent_muse'
            },
            {
              id: 't_cue_bad',
              missionId: 'm_blog',
              title: '네이버 로그인 확인 및 블로그 발행',
              description: '네이버 로그인 필요',
              status: 'awaiting_bridge',
              assigneeId: 'agent_cue'
            },
            {
              id: 't_cue_nologin',
              missionId: 'm_blog',
              title: '경제 전문 블로거 글 작성 스킬 수집',
              description: '네이버 로그인 없이 공개 웹 기준으로 조사. 비로그인 모바일 URL(m.blog.naver.com)로 본문 열람. 주의: 네이버 로그인·발행·계정 조작은 금지',
              status: 'blocked',
              assigneeId: 'agent_cue'
            }
          ],
          approvals: [],
          leadJobs: [],
          outsourcing: [],
          shorts: {
            lastKickError: 'HTTP 403',
            kickBlockedStatus: 403,
            kickBlockedUntil: new Date(now + 20 * 3600 * 1000).toISOString(),
            jobs: [{ id: 'sj_403', status: 'queued', script: { title: '대기 쇼츠' }, updatedAt: new Date(now - 3 * 3600 * 1000).toISOString() }]
          },
          memory: { facts: [] }
        },
        { windowHours: 24, now }
      );
      assert.equal(telClean.assignmentMismatches.some((m) => m.taskId === 't_muse_ok'), false, 'Meta Muse Naver publish task must NOT be flagged as assignment mismatch');
      assert.equal(telClean.assignmentMismatches.some((m) => m.taskId === 't_cue_bad'), true, 'Cue on Naver login task MUST still be flagged');
      assert.equal(telClean.assignmentMismatches.some((m) => m.taskId === 't_cue_nologin'), false, '"로그인 없이·비로그인·로그인 금지" research task must NOT be flagged as login work');
      assert.equal(telClean.shortsQueueStalls.length, 0, '403 GitHub token permission error must NOT be treated as code-fixable queue stall');
      assert.equal(telClean.shortsPermissionBlocked?.status, 403, '403 must be exposed in shortsPermissionBlocked');
      assert.ok(telClean.summaryMarkdown.includes('권한 설정 필요 · 코드 수정 제안 금지'), 'summaryMarkdown must warn Team Lead not to propose code retries for 403');

      const appJsSrc = await (await fetch(`${BASE}/app.js`)).text();
      assert.ok(appJsSrc.includes('data-out-reply=') && appJsSrc.includes('data-out-choice='), 'app.js must render inline reply input and choice buttons on needs_ceo cards');
    }

    // 41-aside. Aside 정기 시스템·업무 건강 점검 루틴(10:00/17:00/21:00 · 이상 시 Aside 직행 · 중복 방지 · 정상 시 0원 스킵)
    {
      const stBefore = await (await fetch(`${BASE}/api/state`)).json();
      const sysRoutine = (stBefore.routines || []).find((r) => r.id === 'rtn_lead_system_audit');
      assert.ok(sysRoutine, 'default rtn_lead_system_audit must exist');
      assert.deepEqual(sysRoutine.times, ['10:00', '17:00', '21:00'], 'Aside system health check schedule should be 10:00/17:00/21:00');
      assert.ok(sysRoutine.title.includes('Aside'), 'routine title should reflect Aside ownership');

      const run1 = await (await fetch(`${BASE}/api/routines/rtn_lead_system_audit/run`, { method: 'POST' })).json();
      assert.equal(run1.ok, true, 'manual Aside system check run must succeed');
      const asideChecks1 = (run1.state?.outsourcing || []).filter((r) => /^\[정기 시스템 점검\]/.test(r.title || ''));
      assert.equal(asideChecks1.length, 1, 'manual run must create exactly 1 Aside system check request');
      assert.equal(asideChecks1[0].pinnedWorker, 'aside', 'system check request must be pinned to Aside');
      assert.equal(asideChecks1[0].repo, 'alpinu83/ai-ceo-hub');
      assert.ok((asideChecks1[0].goal || '').includes('추측성 제안 카드 금지'), 'goal must instruct Aside to fix/PR directly instead of guess proposals');
      assert.ok((asideChecks1[0].context || '').includes('전사 운영 텔레메트리'), 'telemetry must be sent in context (7000 chars) so later sections are not cut by the 3000-char goal limit');
      assert.ok(!(asideChecks1[0].goal || '').includes('전사 운영 텔레메트리'), 'goal must keep only the instructions, not the long telemetry');

      const run2 = await (await fetch(`${BASE}/api/routines/rtn_lead_system_audit/run`, { method: 'POST' })).json();
      assert.equal(run2.ok, true);
      const asideChecks2 = (run2.state?.outsourcing || []).filter((r) => /^\[정기 시스템 점검\]/.test(r.title || ''));
      assert.equal(asideChecks2.length, 1, 'second run while active must deduplicate without creating duplicate requests');

      // 깨끗한 상태(이상 0건)에서는 자동 실행 시 작업을 생성하지 않음(사용량 0원)
      const { runAsideSystemCheck } = await import('../src/hub/system-audit.js');
      const cleanDb = { agents: [], missions: [], tasks: [], approvals: [], leadJobs: [], outsourcing: [], logs: [], memory: { facts: [] }, settings: {} };
      const healthyRes = await runAsideSystemCheck({ auditKey: 'aside_check:healthy_test', manual: false, windowHours: 24, db: cleanDb });
      assert.equal(healthyRes.ok, true);
      assert.equal(healthyRes.status, 'healthy');
      assert.equal(healthyRes.skipped, true, 'scheduled Aside check must skip with 0 cost when anomalyScore is 0');
      assert.equal(cleanDb.outsourcing.length, 0, 'no outsourcing request should be created when healthy');
    }

    // 42. 홈 화면 정리: 대표님 To Do 최상단 고정 · 프로젝트 정기 보고 접기 · Aside 이견 1줄 사유 저장 및 직접 노출
    {
      const indexHtml = await (await fetch(`${BASE}/`)).text();
      const inboxIdx = indexHtml.indexOf('id="home-ceo-inbox"');
      const reportsIdx = indexHtml.indexOf('id="home-project-reports"');
      assert.ok(inboxIdx > 0 && reportsIdx > 0 && inboxIdx < reportsIdx, 'Home must place #home-ceo-inbox ABOVE #home-project-reports');

      const appJs = await (await fetch(`${BASE}/app.js`)).text();
      assert.ok(appJs.includes('data-home-reports-wrap="1"'), 'Project reports must be wrapped in a collapsible card');
      assert.ok(appJs.includes('extractReportDisagreeNote') && appJs.includes('Aside 이견:'), 'app.js must surface Aside disagree note directly');

      const { deliverProjectReport } = await import('../src/hub/project-report.js');
      const mockDb = {
        agents: [],
        missions: [{ id: 'm_rep', title: '테스트 프로젝트', mode: 'project' }],
        messages: [],
        logs: [],
        settings: {},
        leadState: {
          missions: {
            m_rep: {
              projectReport: { slot: '2026-12-02:19', text: '**테스트 프로젝트**\n오늘 요약 본문', status: 'pending' }
            }
          }
        }
      };
      const delivered = deliverProjectReport(mockDb, mockDb.missions[0], {
        consult: { summary: '판정: 이견 — 자연 유입은 1건이 아니라 0건입니다.' }
      });
      assert.equal(delivered, true);
      const last = mockDb.leadState.missions.m_rep.lastReport;
      assert.equal(last.verdict, 'disagree');
      assert.ok(last.consultNote.includes('자연 유입은 1건이 아니라 0건'), 'normal disagree delivery must store consultNote on lastReport');

      // 30분 타임아웃 선발송 후 늦게 도착한 Aside 이견도 consultNote·text 상단에 반영
      const lateDb = {
        agents: [],
        missions: [{ id: 'm_late', title: '지연 검증 프로젝트', mode: 'project' }],
        messages: [],
        logs: [],
        settings: {},
        leadState: {
          missions: {
            m_late: {
              projectReport: { slot: '2026-12-02:19', text: '**지연 프로젝트**\n선발송 본문', status: 'pending' }
            }
          }
        }
      };
      deliverProjectReport(lateDb, lateDb.missions[0], { timedOut: true });
      assert.equal(lateDb.leadState.missions.m_late.lastReport.verdict, 'pending');
      deliverProjectReport(lateDb, lateDb.missions[0], {
        consult: { summary: '판정: 이견 — 후보 9곳 중 조건 충족은 2곳뿐입니다.' }
      });
      const lateLast = lateDb.leadState.missions.m_late.lastReport;
      assert.equal(lateLast.verdict, 'disagree');
      assert.ok(lateLast.consultNote.includes('후보 9곳 중 조건 충족은 2곳'), 'late disagree must populate consultNote on lastReport');
      assert.ok(lateLast.text.startsWith('⚠️ Aside 검증 이견:'), 'late disagree must prepend warning line to lastReport.text');
    }

    // 43. 푸시 배지 아이콘(C· 96x96 PNG · sw.js 캐시 버스터) & Aside 이견 회사 기억(교훈) 자동 저장·다음 보고 프롬프트 주입
    {
      const badgeBuf = Buffer.from(await (await fetch(`${BASE}/icons/badge-96.png`)).arrayBuffer());
      assert.equal(badgeBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'badge-96.png must be a valid PNG');
      assert.equal(badgeBuf.readUInt32BE(16), 96, 'badge-96.png width must be 96');
      assert.equal(badgeBuf.readUInt32BE(20), 96, 'badge-96.png height must be 96');
      const swSrc = await (await fetch(`${BASE}/sw.js`)).text();
      assert.ok(swSrc.includes('./icons/badge-96.png?v='), 'sw.js must cache-bust badge-96.png so Android refreshes the status bar icon');

      const { deliverProjectReport, directivesText } = await import('../src/hub/project-report.js');
      const lessonDb = {
        agents: [],
        missions: [{ id: 'm_lsn', title: '교훈 검증 프로젝트', mode: 'project' }],
        messages: [],
        logs: [],
        settings: {},
        memory: { facts: [] },
        leadState: {
          missions: {
            m_lsn: {
              projectReport: { slot: '2026-12-02 19:30', text: '**교훈 프로젝트**\n본문', status: 'pending' }
            }
          }
        }
      };
      // 정상 이견 → 회사 기억 교훈 자동 저장 + 다음 보고 지침 텍스트 주입
      deliverProjectReport(lessonDb, lessonDb.missions[0], {
        consult: { summary: '판정: 이견 — 자연 유입은 1건이 아니라 0건입니다.' }
      });
      const savedLessons = (lessonDb.memory.facts || []).filter((f) => f.kind === 'lesson' && f.source === 'project_report_verify');
      assert.equal(savedLessons.length, 1, 'disagree report must record 1 lesson fact in company memory');
      assert.ok(savedLessons[0].text.includes('자연 유입은 1건이 아니라 0건'), 'lesson text must capture Aside disagree note');
      const nextDir = directivesText(lessonDb, lessonDb.missions[0]);
      assert.ok(nextDir.includes('직전 보고 검증 교훈') && nextDir.includes('자연 유입은 1건이 아니라 0건'), 'directivesText must inject saved verify lesson into next report prompt');

      // 동의 판정에서는 교훈을 추가하지 않음
      lessonDb.leadState.missions.m_lsn.projectReport = { slot: '2026-12-03 08:30', text: '**교훈 프로젝트**\n다음 본문', status: 'pending' };
      deliverProjectReport(lessonDb, lessonDb.missions[0], { consult: { summary: '판정: 동의 — 모든 수치 일치' } });
      assert.equal(
        (lessonDb.memory.facts || []).filter((f) => f.kind === 'lesson' && f.source === 'project_report_verify').length,
        1,
        'agree verdict must NOT add a lesson fact'
      );

      // 30분 선발송 후 지연 이견에서도 교훈 자동 저장
      lessonDb.leadState.missions.m_lsn.projectReport = { slot: '2026-12-03 19:30', text: '**교훈 프로젝트**\n지연 본문', status: 'pending' };
      deliverProjectReport(lessonDb, lessonDb.missions[0], { timedOut: true });
      deliverProjectReport(lessonDb, lessonDb.missions[0], {
        consult: { summary: '판정: 이견 — 수동 색인 2차는 아직 미실행 상태입니다.' }
      });
      const afterLate = (lessonDb.memory.facts || []).filter((f) => f.kind === 'lesson' && f.source === 'project_report_verify');
      assert.equal(afterLate.length, 2, 'late disagree must also record a lesson fact');
      assert.ok(directivesText(lessonDb, lessonDb.missions[0]).includes('수동 색인 2차는 아직 미실행'), 'late lesson must appear in next directivesText');
    }

    // 44. PC AGY 협업 감시기 무음 실패 방지: watcher-status 오류 기록·폴링 보존·시스템 점검 텔레메트리 노출·패킷 선다운로드
    {
      const errRes = await (
        await fetch(`${BASE}/api/outsourcing/watcher-status?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worker: 'antigravity',
            ok: false,
            action: 'unclaimed',
            exitCode: 0,
            requestIds: ['OUT-261202-2IEF'],
            error: 'agy.exe exited 0 without claiming [OUT-261202-2IEF] (check MCP connection)',
            cliFound: true
          })
        })
      ).json();
      assert.equal(errRes.ok, true, 'watcher-status error report must succeed');
      assert.ok(errRes.connection.lastError.includes('without claiming'), 'watcher-status must store lastError');

      // 직후 일반 폴링이 와도 lastError를 덮어써 지우지 않음
      await fetch(`${BASE}/api/outsourcing?worker=antigravity&${tokQ}`);
      const stAfterPoll = await (await fetch(`${BASE}/api/state`)).json();
      assert.ok(
        stAfterPoll.agentConnections?.['worker:antigravity']?.lastError?.includes('without claiming'),
        'subsequent poll must preserve watcher lastError until recovery'
      );

      const { collectSystemAuditTelemetry } = await import('../src/hub/system-audit.js');
      const telErr = collectSystemAuditTelemetry(
        {
          agents: [],
          missions: [],
          tasks: [],
          approvals: [],
          leadJobs: [],
          outsourcing: [],
          memory: { facts: [] },
          agentConnections: stAfterPoll.agentConnections
        },
        { windowHours: 24 }
      );
      assert.equal(telErr.watcherErrors.length, 1, 'system-audit must detect recent AGY watcher error');
      assert.ok(telErr.anomalyScore >= 2 && telErr.summaryMarkdown.includes('PC 감시기 오류'), 'watcher error must raise anomalyScore and appear in summaryMarkdown');

      // 정상 완료 보고 시 lastError 해제
      const okRes = await (
        await fetch(`${BASE}/api/outsourcing/watcher-status?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worker: 'antigravity', ok: true, action: 'run_ok', exitCode: 0, requestIds: ['OUT-261202-2IEF'] })
        })
      ).json();
      assert.equal(okRes.ok, true);
      assert.equal(okRes.connection.lastError, '', 'ok=true watcher-status must clear lastError');

      const { readFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const ps1 = readFileSync(join(process.cwd(), 'scripts/windows/ceo-hub-agy-watcher.ps1'), 'utf8');
      assert.ok(ps1.includes('Send-WatcherStatus') && ps1.includes('Prefetch-Packets') && ps1.includes('/api/outsourcing/watcher-status'), 'ceo-hub-agy-watcher.ps1 must prefetch packets and report watcher status');
      assert.ok(!ps1.includes('--mode=auto'), 'ceo-hub-agy-watcher.ps1 must NOT use --mode=auto which fails on Windows without 24H2 Aug 2026 sandbox API');
      assert.ok(ps1.includes('--dangerously-skip-permissions') && ps1.includes('--yolo'), 'ceo-hub-agy-watcher.ps1 must use --dangerously-skip-permissions with --yolo fallback');
    }

    // 45. 팀장(AGY Neon) 판단력 Aside 수준 보강: 대표님 결정·Aside 교훈 최우선(절단 금지) · 시각 포함 기한 파싱 · 결재 상신 5대 자기검증(gateBrief·updatedDoneWhen)
    {
      const { buildCompanyContext } = await import('../src/lead-engine.js');
      const { milestoneDueAt, milestoneNotDueYet, createStageGate } = await import('../src/hub/lead-ops.js');

      const ctxDb = {
        missions: [{ id: 'm_re', title: '부동산 Search', mode: 'project', directive: '대치동 40분 내 매수 후보 탐색' }],
        tasks: [],
        approvals: [],
        settings: {
          globalDirectives: '전역 지침 테스트 항목 '.repeat(180) // 2,500자 넘는 긴 전역 지침
        },
        memory: {
          facts: [
            { id: 'f_pin', missionId: 'm_re', kind: 'decision', pinned: true, text: '12/02 20:24 확정: 예산 상한 16.7억, 임장 리스트 없음, 아파트/빌라 분리', createdAt: '2026-12-02T11:24:00Z' },
            { id: 'f_lsn', missionId: 'm_re', kind: 'lesson', pinned: false, text: '[검토 의견 · Aside] 매도가 18.7억 근거 미확인 및 2027-07-12 양도세 절감 리스크 누락 금지', createdAt: '2026-12-02T22:30:00Z' }
          ]
        },
        leadState: { missions: {} }
      };
      const fullCtx = buildCompanyContext(ctxDb, 'm_re', { compact: false });
      const pinPos = fullCtx.indexOf('임장 리스트 없음');
      const lsnPos = fullCtx.indexOf('매도가 18.7억 근거 미확인');
      const globPos = fullCtx.indexOf('[CEO 전역 지침');
      assert.ok(pinPos > 0 && lsnPos > 0 && globPos > 0, 'company context must include pinned decision, Aside lesson, and global directives');
      assert.ok(pinPos < globPos && lsnPos < globPos, 'project CEO decisions and Aside lessons MUST appear BEFORE global directives so they are never truncated');

      // 시각 포함 완료 기준("12/03 07시 자동 수집 뉴스 후보") 파싱 검증
      const msMorning = { title: '뉴스 후보 선정', doneWhen: '12/03 07시 자동 수집 뉴스 후보에서 신규 제작 주제 1~2건 선정' };
      const due = milestoneDueAt(msMorning, new Date('2026-12-02T15:37:00Z')); // 2026-12-03 00:37 KST
      assert.ok(due, '12/03 07시 must parse to a valid Date');
      assert.ok(milestoneNotDueYet(msMorning, new Date('2026-12-02T15:37:00Z')), '00:37 KST must treat 12/03 07시 as not due yet');
      assert.equal(milestoneNotDueYet(msMorning, new Date('2026-12-02T22:30:00Z')), null, '07:30 KST must be past 12/03 07:15 KST');

      // createStageGate: updatedDoneWhen으로 낡은 완료 기준 갱신 + gateBrief로 중복 질문 분리·미확인 근거·핵심 리스크·팀장 권고 반영
      const gateDb = {
        agents: [],
        missions: [{ id: 'm_re', title: '부동산 Search', mode: 'project', deliverables: [], plan: { milestones: [] } }],
        tasks: [],
        approvals: [],
        messages: [],
        logs: [],
        outsourcing: [],
        settings: { outsourcing: { enabled: false } },
        leadState: { missions: {} }
      };
      const msGate = {
        id: 'ms_re1',
        title: '예산·후보 확정',
        doneWhen: '후보 10곳 이상 및 임장 후보 3~5곳 확정',
        decision: '낡은 질문: 실거주 2년·예산 16.7억 확정 여부',
        gate: true,
        status: 'doing'
      };
      const apr = createStageGate(gateDb, gateDb.missions[0], msGate, {
        reason: '다음 매도·매수 실행 시나리오 결정 필요',
        report: '16.7억 예산 기준 후보 17곳 추적 등록 완료',
        updatedDoneWhen: '16.7억 이하 아파트·빌라 분리 추적(임장 리스트 제외) 기준 반영 완료',
        gateBrief: {
          alreadyDecided: ['실거주 2년 · 예산 상한 16.7억 · 추적 17곳 (12/02 확정)'],
          newDecisionsOnly: ['매도·매수 선후 시나리오(선매도 vs 동시진행) 선택'],
          unverifiedClaims: ['매도가 18.7억 실거래·호가 근거 미확인'],
          keyRisks: ['2027-07-12 이후 매도 시 양도세 약 2,840만 원 절감 가능', '토지거래허가 12/31 만료 일정'],
          recommendation: '선매도·임시거주 포함 2개 시나리오 중 우선순위를 확정하고 매도가 실측부터 진행을 권고합니다.'
        }
      });
      assert.ok(msGate.doneWhen.includes('임장 리스트 제외'), 'updatedDoneWhen must update stale milestone doneWhen');
      assert.ok(apr.summary.includes('이미 확정된 기준 (재질문 제외)') && apr.summary.includes('매도·매수 선후 시나리오'), 'gate approval must separate already-decided items and ask only new decisions');
      assert.ok(apr.summary.includes('매도가 18.7억 실거래·호가 근거 미확인'), 'gate approval must surface unverified claims');
      assert.ok(apr.summary.includes('토지거래허가 12/31 만료'), 'gate approval must surface key risks');
      assert.ok(apr.proposedAction.startsWith('팀장 권고:'), 'gate approval proposedAction must include concrete Team Lead recommendation');

      // Aside 보완: 팀장 대기 시각(waitUntilIso) 파싱 — 시간대 없는 시각은 KST, 과거·14일 초과는 무시, 연속 대기 횟수 상한
      const { parseLeadWaitUntil, MAX_LEAD_WAITS } = await import('../src/hub/lead-ops.js');
      const waitNow = Date.parse('2026-12-02T15:37:00Z'); // 2026-12-03 00:37 KST
      assert.equal(parseLeadWaitUntil('2026-12-03T07:15:00', waitNow)?.toISOString(), '2026-12-02T22:15:00.000Z', 'offset-less waitUntilIso must be read as KST (not server UTC)');
      assert.equal(parseLeadWaitUntil('2026-12-03 07:15', waitNow)?.toISOString(), '2026-12-02T22:15:00.000Z', 'space-separated KST time must parse');
      assert.equal(parseLeadWaitUntil('2026-12-03T07:15:00+09:00', waitNow)?.toISOString(), '2026-12-02T22:15:00.000Z', 'explicit +09:00 must parse');
      assert.equal(parseLeadWaitUntil('2026-12-03', waitNow)?.toISOString(), '2026-12-03T01:00:00.000Z', 'date-only waitUntilIso means 10:00 KST');
      assert.equal(parseLeadWaitUntil('2026-12-02T10:00:00+09:00', waitNow), null, 'past waitUntilIso must be ignored');
      assert.equal(parseLeadWaitUntil('2026-12-30T10:00:00+09:00', waitNow), null, 'waitUntilIso beyond 14 days must be ignored');
      assert.equal(parseLeadWaitUntil('', waitNow), null, 'empty waitUntilIso must be ignored');
      assert.ok(Number.isInteger(MAX_LEAD_WAITS) && MAX_LEAD_WAITS >= 1, 'lead self-wait must have a finite cap');
    }

    // 45. 대역폭 3차(12/3): POST 응답 state 기본 제외 · 항목 단위 동기화 · 목록용 미리보기 · 상태 점검 최소 응답 · 백업 변경 판정 · 오래된 원문 정리
    {
      // (1) 헤더 없는 호출(에이전트·스크립트)은 state 없이 stateOmitted
      const omitRes = await rawFetch(`${BASE}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      const omitJson = await omitRes.json();
      assert.equal(omitJson.state, undefined, 'POST/PUT without state headers must not carry the full state');
      assert.equal(omitJson.stateOmitted, true, 'response says the state was omitted');
      const syncHdrRes = await rawFetch(`${BASE}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-state': 'sync' }, body: JSON.stringify({}) });
      assert.equal((await syncHdrRes.json()).stateOmitted, true, 'the app (x-state: sync) also gets no state in POST responses');
      const fullRes = await rawFetch(`${BASE}/api/settings?state=full`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.ok((await fullRes.json()).state?.settings, '?state=full keeps the legacy full state');

      // (2) 항목 단위 동기화: 처음엔 전체(가벼운 항목), 같은 해시로 다시 부르면 변경 0
      const sync1 = await (await rawFetch(`${BASE}/api/state/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) })).json();
      assert.equal(sync1.sync, 1);
      assert.ok(sync1.sections.settings && Array.isArray(sync1.items.missions?.upsert), 'first sync returns sections and items');
      assert.ok(sync1.items.missions.upsert.every((m) => typeof m._h === 'string' && m._h.length === 10), 'every item carries its hash');
      assert.ok(Array.isArray(sync1.items.missions.order) && sync1.items.missions.oh, 'first sync sends the order');
      assert.equal(sync1.sections.systemAudits, undefined, 'unused sections are not sent to the screen');
      const meta = { sections: { ...sync1.sectionHashes }, items: {}, orders: {} };
      for (const [col, e] of Object.entries(sync1.items)) {
        meta.items[col] = Object.fromEntries((e.upsert || []).map((x) => [String(x.id), x._h]));
        if (e.oh) meta.orders[col] = e.oh;
      }
      // 변경 없음 → 0건, 바뀐 항목·지운 항목·순서만: 순수 함수로 확정 검증 (실서버는 앞선 테스트의 백그라운드 처리로 항목이 바뀔 수 있음)
      const { buildStateSync } = await import('../src/hub/state-sections.js');
      const pl = { settings: { a: 1 }, missions: [{ id: 'm1', title: 'A' }, { id: 'm2', title: 'B' }], tasks: [{ id: 't1', title: 'x', status: 'running', output: 'o'.repeat(1000) }] };
      const u1 = buildStateSync(pl, {});
      const um = { sections: { ...u1.sectionHashes }, items: {}, orders: {} };
      for (const [col, e] of Object.entries(u1.items)) {
        um.items[col] = Object.fromEntries((e.upsert || []).map((x) => [String(x.id), x._h]));
        if (e.oh) um.orders[col] = e.oh;
      }
      assert.ok(u1.items.tasks.upsert[0]._slim && u1.items.tasks.upsert[0].output.length <= 301, 'sync list items are previews');
      assert.equal(buildStateSync(pl, um).changed, 0, 'nothing changed → nothing resent');
      const pl2 = { ...pl, missions: [pl.missions[0], { id: 'm2', title: 'B2' }] };
      const u2 = buildStateSync(pl2, um);
      assert.deepEqual((u2.items.missions?.upsert || []).map((m) => m.id), ['m2'], 'only the changed item is resent');
      assert.equal(u2.items.missions.order, undefined, 'order is not resent when it did not change');
      assert.equal(u2.items.tasks, undefined, 'untouched collections are not sent');
      assert.deepEqual(Object.keys(u2.sections), [], 'unchanged sections are not sent');
      const u3 = buildStateSync({ ...pl, missions: [pl.missions[0]] }, um);
      assert.deepEqual(u3.items.missions.remove, ['m2'], 'a deleted item is reported as removed');
      assert.deepEqual(u3.items.missions.order, ['m1'], 'order is resent when it changed');

      // 미션 하나를 바꾸면 그 미션만 다시 옴
      const anyMission = sync1.items.missions.upsert.find((m) => !m.isRoutineHub) || sync1.items.missions.upsert[0];
      const patchRes = await rawFetch(`${BASE}/api/missions/${anyMission.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: `${anyMission.title} (동기화 확인)` }) });
      assert.ok(patchRes.ok, 'mission title can be patched');
      const sync3 = await (await rawFetch(`${BASE}/api/state/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) })).json();
      const changedMissions = (sync3.items.missions?.upsert || []).map((m) => m.id);
      assert.ok(changedMissions.includes(anyMission.id), 'the changed mission is resent');
      assert.ok(changedMissions.length < sync1.items.missions.upsert.length || sync1.items.missions.upsert.length === 1, 'unchanged missions are not resent');
      const sync3Tasks = (sync3.items.tasks?.upsert || []).length;
      assert.ok(sync3Tasks < (sync1.items.tasks?.upsert || []).length || (sync1.items.tasks?.upsert || []).length === 0, 'a mission title change does not resend every task');

      // (3) 목록용 미리보기: 긴 본문은 300자 + _slim, 전문은 /api/items
      const { liteItemForList, backupChangeHash, pruneStaleHeavyFields, kstDayStartMs } = await import('../src/store.js');
      const longTask = { id: 't_lite', title: '긴 결과', status: 'completed', output: 'x'.repeat(5000), dispatchPrompt: 'y'.repeat(4000), leadNotes: [{ text: 'n' }], review: { refinedReport: 'r'.repeat(900) } };
      const liteT = liteItemForList('tasks', longTask);
      assert.equal(liteT._slim, true);
      assert.ok(liteT.output.length <= 301 && liteT.dispatchPrompt.length <= 301, 'long text is cut to a preview');
      assert.equal(liteT.leadNotes, undefined, 'screen-unused heavy fields are dropped from the list item');
      assert.equal(longTask.output.length, 5000, 'the stored item itself is not changed');
      const liteM = liteItemForList('missions', { id: 'm1', title: 'M', directive: 'd'.repeat(800), finalReport: 'f'.repeat(2000), phaseHistory: [{ phase: 1, report: 'p'.repeat(3000) }] });
      assert.equal(liteM.directive.length, 800, 'mission directive stays whole (shown on the board)');
      assert.ok(liteM.finalReport.length <= 301 && liteM.phaseHistory[0].report.length <= 301 && liteM._slim, 'mission report and history are previews');
      const fullMission = await (await rawFetch(`${BASE}/api/items/missions/${anyMission.id}`)).json();
      assert.equal(fullMission.item?.id, anyMission.id, '/api/items supports missions');

      // (4) 상태 점검은 최소 응답, 상세는 ?detail=1
      const renderHealth = await (await rawFetch(`${BASE}/api/health`, { headers: { 'User-Agent': 'Render/1.0' } })).json();
      assert.deepEqual(renderHealth, { ok: true }, 'health check gets the minimal body');
      const detailHealth = await (await rawFetch(`${BASE}/api/health?detail=1`)).json();
      assert.ok('uptimeSec' in detailHealth, 'detail=1 keeps the full health body');

      // (5) 에이전트용 구역 선택 조회
      const onlyMissions = await (await rawFetch(`${BASE}/api/state?sections=missions`)).json();
      assert.deepEqual(Object.keys(onlyMissions), ['missions'], '?sections= returns only the asked sections');

      // (6) 백업 변경 판정: 접속 시각·계측·사용량 보고만 바뀌면 같은 해시
      const baseDb = { settings: { opsWatchdog: { lastRunAt: 'a' } }, agentConnections: { x: { lastSeenAt: '1' } }, tasks: [{ id: 't', status: 'queued' }], opsBandwidth: { hours: { 1: {} } }, subscriptionSnapshots: { agy: { at: '1' } } };
      const tickDb = { settings: { opsWatchdog: { lastRunAt: 'b' } }, agentConnections: { x: { lastSeenAt: '2' }, y: { lastSeenAt: '3' } }, tasks: [{ id: 't', status: 'queued' }], opsBandwidth: { hours: { 2: {} } }, subscriptionSnapshots: { agy: { at: '2', remaining: 50 } } };
      assert.equal(backupChangeHash(baseDb), backupChangeHash(tickDb), 'heartbeat-only changes do not trigger a cloud backup');
      assert.notEqual(backupChangeHash(baseDb), backupChangeHash({ ...baseDb, tasks: [{ id: 't', status: 'completed' }] }), 'real work changes do trigger a backup');
      assert.equal(backupChangeHash(JSON.stringify(baseDb)), backupChangeHash(baseDb), 'string and object inputs hash the same');

      // (7) 끝난 지 7일 넘은 항목의 재실행용 원문 정리 (결과물·반려 건은 유지)
      const oldIso = new Date(Date.now() - 9 * 24 * 3600 * 1000).toISOString();
      const pdb = {
        tasks: [
          { id: 'a', status: 'completed', updatedAt: oldIso, dispatchPrompt: 'p', output: 'keep', previousOutput: 'old' },
          { id: 'b', status: 'rejected', updatedAt: oldIso, dispatchPrompt: 'p' },
          { id: 'c', status: 'completed', updatedAt: new Date().toISOString(), dispatchPrompt: 'p' }
        ],
        approvals: [{ id: 'ap', status: 'approved', decidedAt: oldIso, diffSummary: 'd', codeTeamContext: 'c', summary: 's' }],
        outsourcing: [{ id: 'o', status: 'accepted', updatedAt: oldIso, context: 'ctx', result: { document: 'doc' } }]
      };
      assert.equal(pruneStaleHeavyFields(pdb), 5, 'five stale heavy fields are pruned');
      assert.equal(pdb.tasks[0].output, 'keep', 'deliverable output is kept');
      assert.equal(pdb.tasks[1].dispatchPrompt, 'p', 'rejected tasks keep their prompt (may be retried)');
      assert.equal(pdb.tasks[2].dispatchPrompt, 'p', 'recent tasks are untouched');
      assert.equal(pdb.outsourcing[0].result.document, 'doc', 'collaboration results are kept');
      const ks = kstDayStartMs(Date.parse('2026-12-03T05:00:00Z'));
      assert.equal(new Date(ks).toISOString(), '2026-12-02T15:00:00.000Z', 'KST midnight boundary');
    }

    // 46. 대역폭(12/3): PC 감시기 폴링 ETag/304 · 304여도 근무 신호 기록 · claim ?brief=1 (요청서 재전송 생략)
    {
      const tq = `token=${encodeURIComponent(mcpToken)}`;

      // (1) 협업 목록: 같은 목록이면 If-None-Match → 304 (본문 없음)
      const ol1 = await fetch(`${BASE}/api/outsourcing?worker=antigravity&${tq}`);
      assert.equal(ol1.status, 200, 'first outsourcing poll is a normal 200');
      const olEtag = ol1.headers.get('etag');
      assert.ok(olEtag, 'outsourcing poll returns an ETag');
      const olBody = await ol1.json();
      assert.ok(Array.isArray(olBody.requests) && 'routing' in olBody && 'howTo' in olBody && typeof olBody.count === 'number', '200 schema unchanged (count/routing/requests/howTo)');
      const ol2 = await fetch(`${BASE}/api/outsourcing?worker=antigravity&${tq}`, { headers: { 'If-None-Match': olEtag } });
      assert.equal(ol2.status, 304, 'unchanged outsourcing poll with If-None-Match → 304');
      assert.equal(await ol2.text(), '', '304 body is empty');

      // (2) 팀장 업무함: 근무 시각만 바뀐 폴링은 304, 그래도 근무 신호(agyLastSeenAt)는 기록
      const lj1 = await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tq}`);
      assert.equal(lj1.status, 200, 'first lead-jobs poll is a normal 200');
      const ljEtag = lj1.headers.get('etag');
      assert.ok(ljEtag, 'lead-jobs poll returns an ETag');
      const seenBefore = (await (await fetch(`${BASE}/api/lead-jobs?${tq}`)).json()).status.agyLastSeenAt;
      await new Promise((r) => setTimeout(r, 25));
      const lj2 = await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tq}`, { headers: { 'If-None-Match': ljEtag } });
      assert.equal(lj2.status, 304, 'unchanged lead-jobs poll → 304 even though agyLastSeenAt moved');
      assert.equal(await lj2.text(), '', 'lead-jobs 304 body is empty');
      const stAfter = (await (await fetch(`${BASE}/api/lead-jobs?${tq}`)).json()).status;
      assert.ok(Date.parse(stAfter.agyLastSeenAt) > Date.parse(seenBefore || 0), 'a 304 poll still records the AGY heartbeat');
      if (!stAfter.agyLimited) assert.equal(stAfter.onDuty, 'agy_lead', 'a 304 poll still keeps AGY on duty');

      // (3) claim ?brief=1: 요청서(packet)만 빼고 나머지 필드는 그대로
      const briefReq = await (
        await fetch(`${BASE}/api/outsourcing`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '대역폭 brief 테스트', kind: 'task', goal: 'brief 옵션 테스트용 요청입니다. 처리하지 않습니다.', worker: 'aside' })
        })
      ).json();
      const briefId = briefReq.request?.id;
      assert.ok(/^OUT-/.test(briefId || ''), 'brief test request created');
      const asideEtag = (await fetch(`${BASE}/api/outsourcing?worker=aside&${tq}`)).headers.get('etag');
      const briefClaim = await (
        await fetch(`${BASE}/api/outsourcing/${briefId}/claim?brief=1&${tq}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'aside' }) })
      ).json();
      assert.equal(briefClaim.ok, true, 'brief claim succeeds');
      assert.equal(briefClaim.brief, true, 'brief claim says the packet was omitted');
      assert.ok(!('packet' in briefClaim), 'brief claim omits the packet');
      assert.equal(briefClaim.request?.id, briefId, 'brief claim keeps the request summary');
      assert.equal(briefClaim.request?.status, 'claimed', 'brief claim really claims');
      assert.equal(briefClaim.request?.claimedBy, 'aside', 'brief claim records the worker');
      const asideAfter = await fetch(`${BASE}/api/outsourcing?worker=aside&${tq}`, { headers: { 'If-None-Match': asideEtag } });
      assert.equal(asideAfter.status, 200, 'a claim changes the list → new ETag (no stale 304)');
      const fullClaim = await (
        await fetch(`${BASE}/api/outsourcing/${briefId}/claim?${tq}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: 'aside' }) })
      ).json();
      assert.ok(fullClaim.ok && String(fullClaim.packet || '').includes(briefId), 'claim without brief still returns the packet (lease extension)');
      await fetch(`${BASE}/api/outsourcing/${briefId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    }

    // 47. 대역폭(12/3): /api/mcp JSON 응답 gzip + 검수 대기 업무는 봇 수신함·MCP list_my_tasks에서 지시서 생략 (손댈 수 있는 업무는 그대로)
    {
      const { gunzipSync } = await import('node:zlib');
      const http = await import('node:http');
      // fetch는 gzip을 자동으로 풀어 버리므로 원시 http로 실제 전송 바이트를 확인
      const rawMcp = (acceptEncoding) =>
        new Promise((resolve, reject) => {
          const body = JSON.stringify({ jsonrpc: '2.0', id: 4001, method: 'tools/list', params: {} });
          const u = new URL(`${BASE}/api/mcp`);
          const rq = http.request(
            { hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { ...mcpHeaders, 'Accept-Encoding': acceptEncoding, 'Content-Length': Buffer.byteLength(body) } },
            (rs) => {
              const parts = [];
              rs.on('data', (d) => parts.push(d));
              rs.on('end', () => resolve({ status: rs.statusCode, headers: rs.headers, buf: Buffer.concat(parts) }));
              rs.on('error', reject);
            }
          );
          rq.on('error', reject);
          rq.end(body);
        });
      const gzRes = await rawMcp('gzip, deflate');
      assert.equal(gzRes.status, 200, 'MCP tools/list with Accept-Encoding: gzip must succeed');
      assert.equal(gzRes.headers['content-encoding'], 'gzip', 'MCP JSON response must be gzip-compressed when the client accepts gzip');
      assert.equal(Number(gzRes.headers['content-length']), gzRes.buf.length, 'Content-Length must match the compressed body');
      assert.match(String(gzRes.headers.vary || ''), /accept-encoding/i, 'compressed MCP response must vary on Accept-Encoding');
      const gzJson = JSON.parse(gunzipSync(gzRes.buf).toString('utf8'));
      assert.ok((gzJson.result?.tools || []).some((t) => t.name === 'list_my_tasks'), 'gzip body must decode to the normal MCP response');
      const plainRes = await rawMcp('identity');
      assert.equal(plainRes.status, 200);
      assert.equal(plainRes.headers['content-encoding'], undefined, 'MCP response must stay uncompressed when gzip is not accepted');
      assert.deepEqual(JSON.parse(plainRes.buf.toString('utf8')).result.tools.map((t) => t.name), gzJson.result.tools.map((t) => t.name), 'compressed and plain MCP bodies must carry the same result');
      assert.ok(gzRes.buf.length < plainRes.buf.length / 2, `gzip must shrink the MCP response (${gzRes.buf.length} vs ${plainRes.buf.length} bytes)`);
      const viaFetch = await fetch(`${BASE}/api/mcp`, { method: 'POST', headers: mcpHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 4002, method: 'tools/list', params: {} }) });
      assert.equal(viaFetch.headers.get('content-encoding'), 'gzip', 'fetch clients (which send Accept-Encoding: gzip) get gzip');
      assert.ok(((await viaFetch.json()).result?.tools || []).length >= 10, 'fetch decodes the gzip MCP response transparently');

      // 봇이 결과를 내고 팀장 검수를 기다리는 업무는 지시서·스킬 가이드를 다시 보내지 않음. 아직 손댈 업무는 그대로
      const bwMission = await (
        await fetch(`${BASE}/api/missions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '대역폭 수신함 검증', directive: '경쟁 서비스 3곳의 가격표를 조사해 비교표로 정리하고 요약 보고서를 작성해 주세요.', domain: 'business' })
        })
      ).json();
      const bwOpen = (bwMission.tasks || []).filter((t) => ['queued', 'awaiting_bridge'].includes(t.status));
      const bwTasks = [...bwOpen.filter((t) => !['agent_agy', 'agent_aside'].includes(t.assigneeId)), ...bwOpen.filter((t) => ['agent_agy', 'agent_aside'].includes(t.assigneeId))].slice(0, 2);
      assert.equal(bwTasks.length, 2, 'fixture: two open tasks to hand to a bot');
      for (const t of bwTasks) {
        await fetch(`${BASE}/api/tasks/${encodeURIComponent(t.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assigneeId: 'agent_instinct' }) });
      }
      await fetch(`${BASE}/api/lead-jobs?worker=agy_lead&${tokQ}`); // AGY 근무 중 → 제출 결과는 팀장 검수 대기(review_pending)
      const bwReply = await (
        await fetch(`${BASE}/api/agent-inbox/instinct/reply?${tokQ}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: bwTasks[0].id, missionId: bwMission.mission.id, message: '가격 비교 1차 초안 제출합니다.', deliverable: '경쟁 서비스 가격 비교 초안입니다. 출처 URL 2건: https://example.com/a https://example.com/b' })
        })
      ).json();
      assert.equal(bwReply.taskStatus, 'review_pending', 'bot submission waits for the Team Lead review');

      const bwInbox = await (await fetch(`${BASE}/api/agent-inbox/instinct?${tokQ}&dryRun=1`)).json();
      const waitingRow = (bwInbox.myPendingTasks || []).find((t) => t.id === bwTasks[0].id);
      const openRow = (bwInbox.myPendingTasks || []).find((t) => t.id === bwTasks[1].id);
      assert.equal(waitingRow?.actionRequired, 'wait_for_lead_review', 'submitted task shows wait_for_lead_review');
      assert.equal(waitingRow.dispatchPrompt, '', 'waiting task must not resend its dispatchPrompt');
      assert.equal(waitingRow.dispatchPromptOmitted, true, 'waiting task marks the omitted prompt');
      assert.ok(openRow && String(openRow.dispatchPrompt || '').length > 50 && !openRow.dispatchPromptOmitted, 'actionable task keeps its dispatchPrompt');
      assert.ok(!(bwInbox.skillGuides || []).some((g) => g.taskId === bwTasks[0].id), 'no skill guide is sent for a waiting task');
      assert.ok(bwInbox.inboxSummary?.waitingReviewCount >= 1, 'waiting task is still counted in inboxSummary');

      // MCP list_my_tasks (agent_id 없이 조회 → 봇 접속 기록을 남기지 않음)도 같은 규칙 + 들여쓰기 없는 JSON
      const bwMcp = await (
        await fetch(`${BASE}/api/mcp`, { method: 'POST', headers: mcpHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 4003, method: 'tools/call', params: { name: 'list_my_tasks', arguments: {} } }) })
      ).json();
      const bwText = bwMcp.result.content[0].text;
      const bwList = JSON.parse(bwText);
      const mWait = (bwList.tasks || []).find((t) => t.id === bwTasks[0].id);
      const mOpen = (bwList.tasks || []).find((t) => t.id === bwTasks[1].id);
      assert.ok(mWait && mWait.dispatchPrompt === '' && mWait.dispatchPromptOmitted === true, 'MCP list_my_tasks omits the prompt of a waiting task');
      assert.ok(mOpen && String(mOpen.dispatchPrompt || '').length > 50 && !mOpen.dispatchPromptOmitted, 'MCP list_my_tasks keeps the prompt of an actionable task');
      assert.ok(!bwText.includes('\n  "'), 'MCP tool JSON must be compact (no indentation)');
      await fetch(`${BASE}/api/missions/${bwMission.mission.id}`, { method: 'DELETE' });
    }

    // 48. 배포·백업 일정(12/3): 자정 정기 배포 + 수동 배포 API, 백업 하루 1회 모드
    {
      const dep = await (await rawFetch(`${BASE}/api/ops/deploy`)).json();
      assert.equal(dep.ok, true, 'deploy status responds');
      assert.equal(dep.hookConfigured, false, 'no deploy hook in CI');
      assert.ok(Date.parse(dep.nextAt) > Date.now(), 'next scheduled deploy is in the future');
      assert.equal(dep.backup?.mode, 'daily', 'cloud backup runs once a day by default');
      const depPost = await rawFetch(`${BASE}/api/ops/deploy`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(depPost.status, 400, 'manual deploy without a hook is refused');
      assert.ok(String((await depPost.json()).error || '').includes('배포 훅'), 'the refusal explains the missing hook');
      const { nextKstMidnight } = await import('../src/hub/deploy-schedule.js');
      assert.equal(new Date(nextKstMidnight(Date.parse('2026-12-03T05:00:00Z'))).toISOString(), '2026-12-03T15:00:00.000Z', 'next midnight is 00:00 KST');
      assert.equal(new Date(nextKstMidnight(Date.parse('2026-12-03T15:30:00Z'))).toISOString(), '2026-12-04T15:00:00.000Z', 'just after midnight waits for the next one');
    }

    // Clean reset after tests
    await fetch(`${BASE}/api/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'RESET-ALL-DATA' }) });
    console.log('✅ All AI CEO Hub E2E tests (REST + Continuous Project Loop + Team Lead Chat + Official MCP SDK + Async Pickle HTTPS Inbox + Heartbeat + Cascade Delete + Web Push + Telegram) passed!');
  } finally {
    child.kill('SIGTERM');
  }
}

runTests().catch((err) => {
  console.error('❌ E2E Test Failed:', err);
  process.exit(1);
});
