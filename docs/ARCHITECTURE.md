# CEO Office 서버 구조

`server.js`는 시작점만 담당합니다(앱 생성, 라우트 등록, MCP 연결, 부팅). 실제 기능은 아래 파일에 있습니다.

## 공유 로직 `src/hub/`
| 파일 | 하는 일 |
|-|-|
| `env.js` | 저장소 루트 경로, public 폴더, package.json |
| `missions.js` | 업무 생성, 자동 실행(autoStart), 결재 결정 반영 |
| `task-results.js` | 작업 결과 단일 처리 경로: 팀장 검수, 재작업, 상위 처리, 결과물 등록 |
| `lead-ops.js` | 총괄 팀장: 보고, 후속 배정, 운영 사이클(작전 계획, 마일스톤, 관문 결재) |
| `code-pipeline.js` | 결재 = 실코드 반영: PR 작성, 보안 감사, 머지, 배포 감시 |
| `outsourcing-bridge.js` | 외부 AI 외주 창구 연결: 결과 반영, 자문, 텔레그램 명령 |
| `ceo-chat.js` | 회의실·텔레그램 대화와 지시 등록 |
| `agent-inbox.js` | 봇 팀원(HTTPS 인박스) 작업 보고 |
| `notify.js` | 텔레그램·푸시·웹훅 알림, 방해금지 시간 |
| `routines.js` | 루틴 업무, 정기 점검, 워치독 |

## HTTP 라우트 `src/routes/`
`auth`(관리자 키·텔레그램 로그인), `system`(상태·헬스·푸시·내보내기), `chat`, `agent-inbox`, `missions`(프로젝트·작업·결재), `routines`, `outsourcing`, `settings`(팀원·설정·스킬·기억), `usage`(AI 사용량·한도 위젯).
등록 순서는 `server.js`에 있으며, 인증 미들웨어가 가장 먼저 등록되어야 합니다.

## 대역폭 절약 구조 (Render 월 5GB, 12/3)
- 화면 동기화: `POST /api/state/sync` (`src/hub/state-sections.js` `buildStateSync`). 화면이 `{구역: 해시}`·`{컬렉션: {id: 해시}}`·`{컬렉션: 순서해시}`를 본문으로 보내면(들어오는 트래픽은 과금 안 됨) 바뀐 구역·항목(`upsert`, `_h`)·지운 id(`remove`)·순서가 바뀐 경우의 id 목록(`order`)만 돌려줌. 화면은 IndexedDB에 마지막 상태를 저장해 다시 열 때도 변경분만 받음. 조회 주기: 사용 중 2분 · 5분 무입력 10분 · 30분 무입력 정지.
- 목록용 미리보기: 업무·협업·결재·미션의 긴 본문은 300자(`liteItemForList`, `_slim=true`). 서랍·결재 상세·결과 보기·보고서를 열 때 `GET /api/items/:kind/:id`(tasks·outsourcing·approvals·missions)로 전문.
- POST·PUT 응답 정책(`postStatePolicy`): 전체 `state`는 기본으로 빼고 `stateOmitted: true`. 예외는 `x-want-state: full` 또는 `?state=full`(호환·테스트), `x-state-have`(12/2판 화면의 구역 변경분). 새 화면은 `x-state: sync`로 보내고 응답 뒤 sync. 에이전트는 `GET /api/state?sections=missions,approvals`로 필요한 구역만.
- 클라우드 백업: 변경 판정(`backupChangeHash`)에서 접속 시각·계측·사용량 보고·워치독 시각 제외, 평시 최소 3시간 간격(`GIST_MIN_INTERVAL_MS`), 종료(SIGTERM) 직전 즉시 백업 유지, 부팅 직후 받은 백업과 같으면 다시 올리지 않음. 6시간마다 끝난 지 7일 넘은 항목의 재실행용 원문 정리(`pruneStaleHeavyFields`).
- 계측: `GET /api/ops/bandwidth?hours=24` (`src/hub/bandwidth.js`). 화면 요청은 `x-client: app`. `detail` 표는 sync가 보낸 컬렉션별 압축 전 크기.
- 배포·백업 일정(12/3): Render Auto-Deploy는 끔. `src/hub/deploy-schedule.js`가 매일 00:00(한국 시간)에 지금 버전(`RENDER_GIT_COMMIT`)과 main을 비교해 쌓인 커밋이 있으면 Render Deploy Hook(`RENDER_DEPLOY_HOOK_URL`, 비밀값)으로 배포, 없으면 하루 1회 백업만(`dailyBackupIfDue`, 이 서버가 20시간 안에 켜졌으면 건너뜀). 설정 → 기본 "서버 배포 · 백업" 카드의 "지금 배포"는 `POST /api/ops/deploy`(대표님 수동, 5분 중복 방지), 상태는 `GET /api/ops/deploy`. 백업은 `GIST_BACKUP_MODE=daily`(기본): 평소 저장은 올리지 않고 대기, 서버 종료 직전(배포·재시작)과 자정에만 업로드(종료 직전 백업은 데이터 보존에 필수라 항상 유지). CEO Office 자체 PR 결재 카드는 머지 후 "머지 완료 · 자정 배포 대기".
- 상태 점검: `GET /api/health`는 `{ok:true}`만(Render·화면 probeHealth가 수 초마다 호출). 버전·백업 상태는 `?detail=1`.
- PC 감시기·봇: `GET /api/outsourcing`·`GET /api/lead-jobs`는 ETag/304(근무 시각만 바뀐 폴링은 본문 없음), 근무 신호는 메모리에 매번·디스크 저장은 변화가 있거나 5분에 한 번(`saveAfterPoll`). 감시기는 gzip·`ceo-hub-*` User-Agent·60초 폴링. 요청서를 이미 받은 작업자는 claim에 `brief`(`?brief=1`·본문 `{"brief":true}`·MCP `brief: true`)로 요청서 재전송 생략.
- MCP(`/api/mcp`): JSON 응답 1KB 이상은 gzip(`gzipMcpJsonResponse`, SSE 제외). `list_my_tasks`·봇 수신함은 봇이 지금 손댈 수 없는 업무(끝남·팀장 검수/결재 대기)의 지시서를 비우고 `dispatchPromptOmitted: true`(`botCanActOnTask`). 도구 응답 JSON은 들여쓰기 없음.

## 운영 방식 (Fast-Track 오케스트레이션 · 전 팀원 공유 맥락)
모든 프로젝트는 운영 사이클 하나로 진행합니다: 팀장이 **당일~수 시간 단위 실행 마일스톤(2~4개)**과 완료 기준을 세우고, **핵심 작업 1~3건**만 배정·검수하며, 대표님 결재는 관문(`gate=true`: 방향 선택, 비용, 외부 계정, 출시) 또는 대표님 직접 실행·체크리스트(`EXTERNAL_ACTION_RE`)가 필요한 시점에 받습니다.
- **곁가지 서브태스크·중복 복제 차단**: `fillIdleBots`(놀고 있는 봇 강제 채우기)와 `enableTwinTasks`(무조건 교차 복제)는 기본 OFF이며, 설령 보조 작업(`idle_fill`, `twinOf`)이 있더라도 마일스톤 진행을 차단하지 않습니다.
- **전 팀원 공유 작전 맥락 (`buildMissionSharedContext`)**: 개발팀(Aside·AGY), 봇 팀원(Cue·피클·Muse·부이 — 인스팅스는 `ultraCompact` 1~2줄 최소 맥락), 내부 AI, 팀장 검수 모두 동일한 `[공유 작전 맥락]`(현재/다음 마일스톤, 시각 표기된 대표님 최신 확정 지침, 완료된 `db.tasks` 선행 산출물, 동시 진행 동료 작업)을 공유합니다.
- **병목 타이머 단축**: 후속 전환 30초, 오프라인/지연 봇 재배정 45분/2시간(2차 지연 시 현실 행동·한도 소진 제외 Aside 승격), 무응답 봇 90분, 큐 재시도 3→10→30분 점진 백오프, 검수 최대 1회 보완(`MAX_REVIEW_ROUNDS=1`), 마일스톤 최대 2라운드(`MAX_MILESTONE_ROUNDS=2`).

## 팀장 업무함 (lead desk)
- `src/lead-desk.js`: 팀장의 백그라운드 판단(결과물 검수 `review`, 작전 계획 `plan`, 마일스톤 판정 `milestone`)을 업무함에 올리고 깨어 있는 팀장에게 맡김. `generateObjectChain(..., { leadDesk })`가 진입점.
  - 주간: AGY 팀장 감시기(`worker=agy_lead`, Hydrogen 고정)가 최근 3분 안에 `GET /api/lead-jobs?worker=agy_lead`로 접속했으면 AGY 몫
  - 야간·부재: 주간 AGY가 오프라인일 때 실제 호출 가능한(쿨다운 아님) API가 있으면 대기 없이 즉시 API 체인으로 판단(`hasLiveApiModel`). API가 모두 쿨다운/불가일 때만 Gemini 앱 당직(`gemini_app`) 업무함에 올려 처리
  - AGY 몫이 6분 안 잡히면 Gemini 앱으로, Gemini 앱 몫은 60분 예약 주기를 고려해 리스 30분·만료 75분 → 만료 시 API 체인으로 판단
  - 서버는 기다리지 않음: `LeadPendingError`를 던지고 검수 작업은 `review_pending` 상태. 답이 제출되면 `src/hub/lead-desk-bridge.js`가 원래 일을 다시 실행(같은 키로 저장된 답을 사용)
- HTTP: `GET /api/lead-jobs`, `GET /api/lead-jobs/:id`, `POST /api/lead-jobs/:id/claim`, `POST /api/lead-jobs/:id/submit` (`src/routes/lead-desk.js`, 인증은 외주 API와 동일)
- 새 업무 분해·회의실 답변처럼 즉답이 필요한 것은 업무함을 거치지 않고 Gemini API가 처리
- 휴직한 무료 API 제공자(Groq·OpenRouter 등)는 팀장 대체 엔진에서도 제외(`buildLeadModelChain(..., agents)`)
- IT팀(무료 API)이 휴직이면 팀장이 배정한 코드 수정 작업은 바로 AGY 수정 → Aside 검수 외주(`codeWorkflow: 'agy_then_aside'`)

## 개발팀과 개발 지침 (dev policy)
- Aside(`agent_aside`)와 AGY(`agent_agy`)는 같은 회사 개발팀 팀원. 팀장이 직접 배정하면 작업 큐(`/api/outsourcing`, worker aside/antigravity 지정)로 바로 전달(`src/hub/dev-policy.js` `dispatchDevTeamTask`). 감시기가 자기 몫을 조회하면 `agentConnections['worker:<worker>']`에 접속 기록.
- 코드 작업은 `routeCodeTask`가 개발 지침(`settings.devPolicy`, 설정 → 협업·개발 지침)대로 보냄. 팀장 계획의 `codeSize`(small/large)·`risky`와 제목 키워드로 분류.
  - 기본: 작은 수정 → Aside / 큰 구현 → AGY 구현 + Aside 검수(`agy_then_aside`) / 위험·애매 → Aside 설계(`design_first`) → 결재(`kind: dev_design`) → AGY 구현 + Aside 검수 / 운영 장애 → Aside
- IT 유지보수팀(무료 API)은 폐지(`retired`). 활성 IT 팀원이 없으면 코드 결재·IT PR 버튼도 AGY+Aside로(`itTeamAvailable`, `outsourceCodeToAgy`).

## AI 사용량·한도 위젯 (좌측 메뉴 하단)
- `src/subscription-usage.js`: 구독형 AI 3종(Aside·Claude / AGY / Gemini 앱) 사용량 집계. import 없는 순수 함수라 `store.js`의 `sanitizeStateForClient`가 `state.subscriptionUsage`로 바로 붙인다.
  - 자동 집계: `db.outsourcing[].history`(submitted · needs_ceo · passed · review_rework · escalated) + `db.leadJobs`(doneAt, agy_lead → AGY, gemini_app → Gemini 앱). 최근 5시간 / 오늘(KST 0시~) 건수.
  - 목표 상한: `db.settings.subscriptionLimits` (기본 Aside 5시간 40건 · AGY 하루 15건 · Gemini 앱 하루 30건). 80% 이상 주황, 100% 또는 한도 도달 빨강.
  - 잔여량 스냅샷(선택): `db.subscriptionSnapshots[worker]` = { remainingPercent, resetAt, limited, note, at }. 리셋 시각 전(없으면 지금 집계 구간 안)만 유효하고, 이후 Hub 처리 건수만큼 `100/상한`%씩 빼서 추정 잔여를 보여 준다.
  - 접속 상태: `agentConnections`의 `worker:aside` · `worker:antigravity`/`lead:agy_lead` · `worker:gemini`/`lead:gemini_app` (5분 안 접속 = 접속 중).
- HTTP (`src/routes/usage.js`): `GET /api/ops/usage`, `POST /api/ops/usage-limits`(CEO), `POST /api/ops/usage-snapshot`(CEO 키 또는 MCP 토큰 — `auth.js` ADMIN_OPEN_PATHS에 이 경로만 열고 라우트에서 직접 인증).
- 화면: `public/index.html` `#ai-usage-widget`(`</nav>`와 `.sidebar-footer` 사이) + `#usage-modal-backdrop` 팝업, `public/app.js` `renderUsageWidget`·`bindUsageWidget`.
- 대표님 PC 자동 스냅샷 (`scripts/windows/`, 서버 변경 없음):
  - `ceo-hub-usage-reporter.ps1`(Aside·Claude): 5분마다 Claude Code 로컬 세션 기록(`%USERPROFILE%\.claude\projects\**\*.jsonl`)으로 현재 5시간 블록의 리셋 시각을 계산하고, 그 기록이나 Aside 감시기 작업 로그(`%LOCALAPPDATA%\CeoHubWatcher\task-*.log`)에 사용 한도 도달·429 문구가 있으면 `limited: true`로 보낸다. 상태가 바뀔 때(또는 60분마다)만 전송. `remainingPercent`는 `config.json`의 `claudeTokenBudget5h`(대표님이 정한 예산)를 넣었을 때만 추정해 보낸다. `-Worker <id> -Limited -ResetAt ...`로 수동·훅 1회 전송도 된다.
  - `ceo-hub-agy-watcher.ps1` · `ceo-hub-agy-lead-watcher.ps1`(AGY): agy.exe 실행 결과 stderr(또는 비정상 종료 시 stdout 끝부분)에 quota·rate-limit·429·RESOURCE_EXHAUSTED가 있으면 `worker: 'agy', limited: true`(재시도 시각이 있으면 `resetAt`)로 보고하고, 다음 정상 완료 때 `limited: false`로 해제한다. 해제는 감시기가 올린 한도만 풀어 대표님의 수동 남은 % 스냅샷을 덮지 않는다. 두 감시기는 `%LOCALAPPDATA%\CeoHubAgyWatcher\usage-state.json`을 같이 쓴다. GitHub rate-limit 문구는 제외하며, 보고 실패는 로그만 남기고 감시기를 멈추지 않는다.
  - Gemini 앱은 로컬에서 남은 %를 읽을 방법이 없어 Hub 처리 건수 + 수동 스냅샷 기준을 유지한다.
