# Render → Fly.io 이전 준비 (체크리스트)

> 상태: **준비만 완료, 이전하지 않음.** Render는 12/1(월) 오전 9시(KST) 무료 한도 초기화로 복구 예정.
> 복구 후 3~4일 실측해서 아래 "결정 기준"에 걸리면 이 문서 순서대로 이전한다.

## 0. 이 PR로 미리 해둔 것 (Render 동작은 그대로)

| 항목 | 내용 |
|---|---|
| 공개 주소 한 곳으로 | `src/public-url.js` — `PUBLIC_URL` 환경변수 > Fly(`FLY_APP_NAME`) > Render(`RENDER_EXTERNAL_URL`) > 기존 주소 순. 서버 코드 10곳이 이 값만 사용 |
| 데이터 폴더 | `DATA_DIR` 환경변수 지원 (Fly 영구 볼륨 `/data`) |
| 실측 지표 | `/api/health`에 `memoryMB`(실제 메모리), `host`(render/fly) 추가 |
| 웹앱(GitHub Pages) | 기본 주소 1줄(`DEFAULT_BACKEND_URL`). 새 주소로 한 번 접속하면 저장: `https://alpinu83.github.io/ai-ceo-hub/?api=https://<새주소>` (`?api=reset`으로 해제) |
| keep-alive 워크플로 | 저장소 변수 `CEO_HUB_URL`이 있으면 그 주소로 확인 |
| PC 스크립트 5개 | 사용자 환경변수 `CEO_HUB_URL`이 있으면 그 주소가 기본값 |
| Fly 설정 | `fly.toml`(도쿄, 256MB, 1대, 잠들지 않음, 볼륨 `/data`), `.github/workflows/deploy-fly.yml`(**수동 실행 전용**) |

## 1. 결정 기준 (12/1 복구 후 3~4일 실측)

- **Render 전송량**: Render 대시보드 → Billing(또는 Workspace → Usage) → Bandwidth.
  - 하루 평균 × 31 이 **4GB 미만**이면 Render 무료 유지 가능(5GB 한도, 여유 1GB).
  - 4GB 이상이거나 다시 정지되면 → 이전.
- **무료 인스턴스 시간**: 24시간 가동이면 월 744시간(한도 750). Render에 다른 무료 서비스가 하나라도 생기면 → 이전.
- **메모리**: `https://ai-ceo-hub.onrender.com/api/health`의 `memoryMB`를 하루 몇 번 확인.
  - 최대값 **200MB 미만** → Fly 256MB(월 $2.19) / **200MB 이상** → 512MB(월 $3.69)로 `fly.toml` 수정.

## 2. Fly.io 비용 안전장치 (중요)

- 무료 플랜: 카드 등록 시 매달 **$5 사용량 무료**. **$5를 1센트라도 넘으면 그 달 사용량 전체가 정상 요금으로 청구**(초과분만이 아님).
- 예상: 256MB $2.19 + 볼륨 1GB $0.15 + 아시아 전송량 GB당 $0.04 → **월 약 $2.5** / 512MB면 약 $4.
- 반드시 **서버 1대만**(`--ha=false`, 기본값은 2대라 비용 2배·텔레그램 중복 폴링).
- Fly 대시보드 Billing에서 사용량 확인. $1 남으면 메일이 온다.

## 3. 옮겨야 할 비밀값 (Render → Fly Secrets)

Render 대시보드 → ai-ceo-hub → Environment에서 값을 확인해 Fly 대시보드 → 앱 → Secrets에 **같은 이름·같은 값**으로 넣는다.

- 필수: `CEO_ADMIN_KEY`, `MCP_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GITHUB_REPO_TOKEN`, `GITHUB_GIST_TOKEN`, `GIST_BACKUP_ID`
- **백업 복호화 키**: `BACKUP_ENCRYPTION_KEY`가 있으면 똑같이. 없으면 백업은 `GITHUB_GIST_TOKEN`으로 암호화돼 있으므로 **Gist 토큰을 바꾸면 백업을 못 연다** — 그대로 옮길 것.
- AI 키: `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `EXAONE_API_KEY`(+`EXAONE_BASE_URL`, `EXAONE_MODEL`), `MANUS_API_KEY`(있으면)
- 웹 푸시: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (바뀌면 휴대폰 알림 구독이 끊김)
- 있으면: `SHORTS_HOOK_TOKEN`, `WEBHOOK_URL`, `TELEGRAM_WEBHOOK_SECRET`, `LITELLM_BASE_URL`, `LITELLM_MASTER_KEY`, `GITHUB_REPO`, `GITHUB_BRANCH`, `GITHUB_ALLOWED_REPOS`, `GIST_DEBOUNCE_MS`, `GIST_MIN_INTERVAL_MS`
- 새로 추가: `PUBLIC_URL=https://ai-ceo-hub.fly.dev` (앱 이름을 바꿨다면 그에 맞게)
- GA4·서치콘솔 서비스 계정 키는 DB(설정)에 있어 백업과 함께 복구됨 — 따로 옮길 필요 없음.

## 4. 전환 순서 (두 서버가 동시에 돌면 안 됨)

> 두 서버가 함께 켜지면 텔레그램 봇 폴링 충돌, 루틴·팀장 점검 중복 실행, **Gist 백업 덮어쓰기**가 생긴다.

1. Fly 가입·카드 등록(대표님), Deploy token 발급 → GitHub 저장소 Secrets에 `FLY_API_TOKEN`.
2. Actions → "Deploy to Fly.io (manual)"을 **`init_app_only` 체크(기본값)** 로 실행 → 앱만 만들고 종료(배포·볼륨 생성 없음) → Fly 대시보드에서 3번 비밀값 입력.
3. **Render 서비스를 Suspend**(Render 대시보드 → Settings → Suspend). 마지막 백업이 Gist에 올라갔는지 `/api/health`의 `cloudBackup.lastSyncAt`으로 먼저 확인.
4. Actions → "Deploy to Fly.io (manual)"을 **`init_app_only` 해제 + `create_volume` 체크**(첫 배포만)로 실행 → 볼륨 생성·배포·상태 확인.
5. 확인: `https://ai-ceo-hub.fly.dev/api/health` → `ok:true`, `host:"fly"`, `cloudBackup.restored:true`, `cloudBackup.persistentDisk:true`. 웹앱에서 업무·결재·기억이 그대로인지, 텔레그램 `/status` 응답 확인.
6. 아래 5번 주소 전수 교체.
7. 하루 지켜본 뒤 Render 서비스 삭제(정지 상태로 두면 되돌리기 쉬움).

**되돌리기**: Fly 앱 Suspend(`flyctl scale count 0`) → Render Resume. 데이터는 Gist 백업 기준.

### 영구 디스크 롤백 방지 (PR #94 리뷰 반영)
- `DATA_DIR`을 지정한 영구 디스크에서는 부팅 시 무조건 Gist로 덮어쓰지 않는다.
- 이 볼륨이 이미 Gist로 한 번 채워져 운영 중이었다는 표시(`/data/.seeded-from-gist`)가 있고, 로컬 `db.json`이 유효하며 Gist 갱신 시각보다 최신이면 **로컬을 유지**하고 Gist를 로컬 기준으로 갱신한다(`cloudBackup.keptLocal:true`).
- 빈 볼륨 첫 부팅(표시 없음)·로컬 손상·Gist가 더 최신이면 Gist에서 복원한다. Render(임시 디스크)는 기존과 동일하게 항상 Gist 복원.
- 강제로 Gist에서 다시 복원하려면: Fly 콘솔에서 `/data/.seeded-from-gist`를 지우고 재시작.

## 5. 주소 바꿀 곳 (전수 체크리스트)

**설정만 바꾸면 되는 곳 (이 PR로 준비됨)**
- [ ] ai-ceo-hub 저장소 Settings → Secrets and variables → **Variables**: `CEO_HUB_URL=https://ai-ceo-hub.fly.dev` (keep-alive)
- [ ] `public/app.js`의 `DEFAULT_BACKEND_URL` 1줄 수정(모든 기기 기본값), 또는 각 기기에서 `?api=` 주소로 한 번 접속(확인창에서 승인). **`?api=`는 `TRUSTED_BACKEND_URLS`(Render·`ai-ceo-hub.fly.dev`·localhost)만 허용** — Fly 앱 이름이 달라지면 이 목록에 추가하고 `index.html`의 `app.js?v=`를 올릴 것
- [ ] PC: 사용자 환경변수 `CEO_HUB_URL` 설정 후 워처 재설치 — `install-agy-watcher.ps1`, `install-agy-lead-watcher.ps1`(이미 설치된 워처는 `%LOCALAPPDATA%\…\config.json`의 `hubBaseUrl`도 확인), `ceo-hub-usage-reporter.ps1` 설정 파일의 `hubBaseUrl`
- [ ] shorts-factory 저장소 Variables: `CEO_HUB_URL` (별도 준비 PR로 워크플로가 이 값을 읽도록 함). 파이썬 스크립트는 `HUB_URL` 환경변수를 이미 사용

**직접 고쳐야 하는 곳**
- [ ] `.agents/skills/ceo-outsourcing/SKILL.md`, `.agent/workflows/ceo-outsourcing.md`(Antigravity 외주 지침의 주소 2곳씩) 및 PC에 설치된 사본(`%USERPROFILE%\.gemini\config\skills\ceo-outsourcing\SKILL.md`)
- [ ] Antigravity MCP 설정 `%USERPROFILE%\.gemini\config\mcp_config.json`의 `ceo-office` 서버 주소
- [ ] Meta Muse · Manus Cue 커넥터의 MCP 주소(`/api/mcp`)
- [ ] 피클·부이·인스팅스 등 외부 봇에 등록한 수신함 주소(`/api/agent-inbox/...`)
- [ ] Aside 등 다른 에이전트 메모·루틴에 적힌 주소
- [ ] (선택) `render.yaml`, `deploy-render.yml`, keep-alive 워크플로 정리 — Fly는 잠들지 않으므로 keep-alive는 상태 확인용으로만 남겨도 됨

## 6. 이전 후 확인

- `/api/health`: `host:"fly"`, `memoryMB`, `cloudBackup.lastSyncAt`이 계속 갱신되는지
- Fly Billing: 첫 주 사용량 × 4가 $4 미만인지
- 텔레그램 보고·결재 카드, PC 워처 로그, shorts-factory 워크플로가 새 주소로 성공하는지
