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
| `agent-inbox.js` | 외부 봇(HTTPS 인박스) 작업 보고 |
| `notify.js` | 텔레그램·푸시·웹훅 알림, 방해금지 시간 |
| `routines.js` | 루틴 업무, 정기 점검, 워치독 |

## HTTP 라우트 `src/routes/`
`auth`(관리자 키·텔레그램 로그인), `system`(상태·헬스·푸시·내보내기), `chat`, `agent-inbox`, `missions`(프로젝트·작업·결재), `routines`, `outsourcing`, `settings`(팀원·설정·스킬·기억), `usage`(AI 사용량·한도 위젯).
등록 순서는 `server.js`에 있으며, 인증 미들웨어가 가장 먼저 등록되어야 합니다.

## 호스팅 · 공개 주소 · 데이터 보존
- `src/public-url.js`: 이 서버의 공개 주소를 한 곳에서 결정(`PUBLIC_URL` > Fly `FLY_APP_NAME` > Render `RENDER_EXTERNAL_URL` > 기존 Render 주소). 서버 코드는 주소를 하드코딩하지 말고 `PUBLIC_URL`/`PUBLIC_HOST`를 쓴다.
- `src/store.js`: `DATA_DIR` 환경변수로 db 위치 지정(Fly 영구 볼륨 `/data`). 영구 디스크에서는 로컬 `db.json`이 Gist 백업보다 최신이면 덮어쓰지 않음(`decideLocalDbKeep`, 표시 파일 `.seeded-from-gist`). Render(임시 디스크)는 항상 Gist 복원.
- `/api/health`: `memoryMB`, `host`, `cloudBackup.keptLocal/persistentDisk`로 호스팅 상태 확인.
- 프론트(`public/app.js`): GitHub Pages에서 붙을 백엔드는 `DEFAULT_BACKEND_URL` + `?api=`(`TRUSTED_BACKEND_URLS`만 허용).
- 이전 절차: `docs/MIGRATION-FLY.md`, Fly 설정 `fly.toml`, 수동 배포 `.github/workflows/deploy-fly.yml`.

## 운영 방식
모든 프로젝트는 운영 사이클 하나로 진행합니다: 팀장이 작전 계획(마일스톤 + 완료 기준)을 세우고, 작업을 배정·검수하며, 대표님 결재는 관문(방향 선택, 비용, 외부 계정, 출시)에서만 받습니다. 예전의 단계별 제안서(next_phase) 방식은 제거되었습니다.


## 팀장 업무함 (lead desk)
- `src/lead-desk.js`: 팀장의 백그라운드 판단(결과물 검수 `review`, 작전 계획 `plan`, 마일스톤 판정 `milestone`)을 업무함에 올리고 깨어 있는 팀장에게 맡김. `generateObjectChain(..., { leadDesk })`가 진입점.
  - 주간: AGY 팀장 감시기(`worker=agy_lead`, Hydrogen 고정)가 최근 3분 안에 `GET /api/lead-jobs?worker=agy_lead`로 접속했으면 AGY 몫
  - 야간·부재: Gemini 앱 예약 작업이 MCP `list_lead_jobs` / `claim_lead_job` / `submit_lead_job`(worker `gemini_app`)으로 처리
  - AGY 몫이 15분 안 잡히면 Gemini 앱으로, Gemini 앱 몫이 100분 지나면 만료 → 기존 Gemini API 체인으로 판단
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
