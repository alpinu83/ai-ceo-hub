import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { computeSubscriptionUsage } from './subscription-usage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

export function uid(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

export function resolveStableMcpToken() {
  if (process.env.MCP_TOKEN && process.env.MCP_TOKEN.trim()) {
    return process.env.MCP_TOKEN.trim();
  }
  const renderSeed = process.env.RENDER_SERVICE_ID || process.env.RENDER_EXTERNAL_HOSTNAME || '';
  if (renderSeed) {
    const secretSalt = String(process.env.GITHUB_GIST_TOKEN || '').trim() || 'local-dev-salt';
    const hash = crypto
      .createHmac('sha256', secretSalt)
      .update(`ceo-office-stable-v2:${renderSeed}`)
      .digest('hex')
      .slice(0, 24);
    return `ceo_mcp_${hash}`;
  }
  return `ceo_mcp_${crypto.randomBytes(12).toString('hex')}`;
}

export function createDefaultState() {
  const now = new Date().toISOString();
  const sampleMissionId = 'msn_welcome_01';

  return {
    settings: {
      companyName: 'CEO Office',
      ceoName: '대표님',
      defaultCostPolicy: 'free_first', // 사전 최적화: 추가 API 과금 0원 (무료 자동 + 기존 구독 브릿지)
      monthlyBudgetKRW: 150000,
      spentThisMonthKRW: 40000,
      approvalThresholdKRW: 30000,
      reportTimes: ['08:30', '19:30'], // 프로젝트 정기 보고 시각 (KST, 설정에서 변경)
      requireApprovalForExternal: true,
      webhookUrl: process.env.WEBHOOK_URL || '', // Slack / Discord / n8n / OpenClaw approval alert webhook
      telegram: {
        botToken: process.env.TELEGRAM_BOT_TOKEN || '',
        chatId: process.env.TELEGRAM_CHAT_ID || '',
        pollingEnabled: process.env.TELEGRAM_POLLING === 'true'
      },
      mcpToken: resolveStableMcpToken(),
      providers: {
        gemini: {
          apiKey: process.env.GEMINI_API_KEY || '',
          freeModel: 'gemini-4-hydrogen',
          paidModel: 'gemini-4-neon',
          enabled: Boolean(process.env.GEMINI_API_KEY)
        },
        groq: {
          apiKey: process.env.GROQ_API_KEY || '',
          baseUrl: 'https://api.groq.com/openai/v1',
          model: 'openai/gpt-oss-120b',
          enabled: Boolean(process.env.GROQ_API_KEY)
        },
        openrouter: {
          apiKey: process.env.OPENROUTER_API_KEY || '',
          baseUrl: 'https://openrouter.ai/api/v1',
          model: 'openrouter/free',
          enabled: Boolean(process.env.OPENROUTER_API_KEY)
        },
        manus: {
          apiKey: process.env.MANUS_API_KEY || '',
          baseUrl: 'https://api.manus.ai/v1',
          cueEmail: '',
          enabled: Boolean(process.env.MANUS_API_KEY)
        },
        exaone: {
          apiKey: process.env.EXAONE_API_KEY || '',
          baseUrl: process.env.EXAONE_BASE_URL || 'https://api.exaone.ai/v1',
          model: process.env.EXAONE_MODEL || 'k-exaone_v2.5',
          enabled: Boolean(process.env.EXAONE_API_KEY)
        },
        litellm: {
          apiKey: process.env.LITELLM_MASTER_KEY || '',
          baseUrl: process.env.LITELLM_BASE_URL || 'http://localhost:4000/v1',
          model: 'gemini-free',
          enabled: Boolean(process.env.LITELLM_MASTER_KEY)
        },
        ollama: {
          apiKey: '',
          baseUrl: 'http://localhost:11434/v1',
          model: 'qwen2.5:14b',
          enabled: false
        },
        githubRepo: {
          apiKey: process.env.GITHUB_REPO_TOKEN || '',
          repo: process.env.GITHUB_REPO || 'alpinu83/ai-ceo-hub',
          allowedRepos:
            process.env.GITHUB_ALLOWED_REPOS ||
            'alpinu83/ai-ceo-hub, alpinu83/kr-calc-hub, alpinu83/alpinu83.github.io',
          branch: process.env.GITHUB_BRANCH || 'main',
          enabled: Boolean(process.env.GITHUB_REPO_TOKEN)
        }
      }
    },
    agents: [
      {
        id: 'agent_gemini_neon',
        name: 'Gemini 4 Hydrogen (API)',
        shortCode: 'GM',
        roleTitle: '비상 대기 팀장 (Gemini API · 평소 대기)',
        tier: 'lead',
        reportsTo: 'ceo',
        provider: 'gemini',
        modelId: 'gemini-4-hydrogen',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://aistudio.google.com',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['business', 'content', 'dev', 'life'],
        strengths: '비상 대기 모드 — 주간 AGY(Neon)·야간 Gemini 앱이 모두 처리 못 할 때와 회의실 즉답에만 자동 개입 (평소 실무 배정 제외)',
        bridgeGuide: '팀장 업무함(주간 AGY · 야간 Gemini 앱) 가동 중에는 비상 대기 모드로 유지됩니다.',
        active: true,
        accent: '#0E6245'
      },
      {
        id: 'agent_deepseek',
        name: 'Nemotron 3 Ultra (OR)',
        shortCode: 'NM',
        roleTitle: '심층 추론·전략·수익 분석 팀원 (OpenRouter 무료 550B)',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'openrouter',
        modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://openrouter.ai',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['business', 'dev'],
        strengths: 'OpenRouter 무료 1위 550B 추론 엔진(Nemotron 3 Ultra · 자동 openrouter/free 백업)으로 수익 모델 설계, 데이터 분석, 리스크 검증 수행',
        bridgeGuide: 'OpenRouter 무료 API 키(sk-or-v1-…)를 저장하면 0원으로 자동 실행됩니다.',
        active: true,
        accent: '#2563EB'
      },
      {
        id: 'agent_gemma',
        name: 'Gemma 4 31B (OR)',
        shortCode: 'G4',
        roleTitle: '기획·UX·글쓰기·다목적 실무 팀원 (OpenRouter 무료)',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'openrouter',
        modelId: 'google/gemma-4-31b-it:free',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://openrouter.ai',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['content', 'business', 'dev'],
        strengths: 'Google Gemma 4 31B 무료 모델로 기획안, 사용자 UX 개선, 깔끔한 카피라이팅·문서·코드 보조 수행',
        bridgeGuide: 'OpenRouter 무료 API 키(sk-or-v1-…)를 공유해 0원으로 자동 실행됩니다. (한도 절약 시 AI 팀에서 비활성 가능)',
        active: true,
        accent: '#0891B2'
      },
      {
        id: 'agent_qwen',
        name: 'Qwen 3.8 (Groq)',
        shortCode: 'QW',
        roleTitle: '코딩·웹개발·자동화 전문 팀원 (Groq 무료)',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'groq',
        modelId: 'qwen/qwen3.8-27b',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://console.groq.com',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['dev', 'business'],
        strengths: 'Groq 최신 무료 Qwen 3.8 27B로 코드 작성, SEO·웹사이트 개선, 자동화 스크립트 구현',
        bridgeGuide: 'Groq 무료 API 키(gsk_…)를 저장하면 0원으로 자동 실행됩니다.',
        active: true,
        accent: '#6D28D9'
      },
      {
        id: 'agent_groq',
        name: 'GPT-OSS 120B (Groq)',
        shortCode: 'GQ',
        roleTitle: '초고속 기획·마케팅·문서 팀원 (Groq 무료)',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'groq',
        modelId: 'openai/gpt-oss-120b',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://console.groq.com',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['business', 'content', 'dev'],
        strengths: 'Groq 초고속 무료 API(GPT-OSS 120B · 500t/s)로 콘텐츠 기획, 마케팅 카피, 구조화 초안을 초단위로 작성',
        bridgeGuide: 'Groq 무료 API 키(gsk_…)를 설정에 저장하면 즉시 0원으로 자동 실행됩니다.',
        active: true,
        accent: '#C2410C'
      },
      {
        id: 'agent_exaone',
        name: 'LG K-EXAONE 2.5',
        shortCode: 'EX',
        roleTitle: '한국어 실무·요약·단순업무 에이스 (무료 자동)',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'exaone',
        modelId: 'k-exaone_v2.5',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://docs.exaone.ai',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['business', 'content', 'dev', 'life'],
        strengths: 'LG AI연구원 무료 K-EXAONE 2.5 API(512K 컨텍스트). 한국어 문서 요약, 이메일 초안, 단순 반복 정리, 코딩 보조를 비용 0원 자동 실행',
        bridgeGuide: '보유하신 LG EXAONE API 키를 빠른 시작 화면에 넣으면 https://api.exaone.ai/v1 로 즉시 무료 자동 가동됩니다.',
        active: true,
        accent: '#A50034'
      },
      {
        id: 'agent_muse',
        name: 'Meta Muse',
        shortCode: 'MS',
        roleTitle: '개인 컨텍스트·프로젝트 팀원 (무료 MCP)',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'muse',
        modelId: 'meta-muse',
        connectionMode: 'mcp',
        costTier: 'free',
        appUrl: 'https://www.meta.ai',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['life', 'business', 'content'],
        strengths: 'CEO 취향·제약 장기 기억, Spaces 프로젝트 보드, 이메일 정리 및 개인화 기획',
        bridgeGuide: 'Render 무료 MCP 서버(/api/mcp)를 Muse Settings → Connectors에 등록하면 복사·붙여넣기 없이 자동 연동됩니다.',
        active: true,
        accent: '#2B59C3'
      },
      {
        id: 'agent_cue',
        name: 'Manus Cue',
        shortCode: 'CU',
        roleTitle: '자율 리서치·메일 팀원 (무료 MCP)',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'manus',
        modelId: 'manus-cue',
        connectionMode: 'mcp',
        costTier: 'freemium',
        appUrl: 'https://manus.im',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['business', 'content', 'dev'],
        strengths: '에이전트 전용 이메일·전화번호·가상 컴퓨터 기반 딥 리서치 및 외부 메일 송수신',
        bridgeGuide: 'Render 무료 MCP 서버(/api/mcp)를 Cue Integrations에 연결하거나 전용 이메일(Mail Manus)로 자동 지시합니다.',
        active: true,
        accent: '#3F6212'
      },
      {
        id: 'agent_pickle',
        name: '피클 (Pickle)',
        shortCode: 'PK',
        roleTitle: '한국 전화 예약·생활 실행 팀원 (무료 앱)',
        tier: 'executor',
        reportsTo: 'agent_gemini_neon',
        provider: 'pickle',
        modelId: 'pickle-app',
        connectionMode: 'bridge',
        costTier: 'free',
        appUrl: 'https://pickle.com/ko',
        monthlyCapKRW: 50000,
        spentKRW: 40000,
        domains: ['life', 'business'],
        strengths: '국내 식당·병원 전화 문의 및 예약, KTX·국내 플랫폼 실행 (결제 전 CEO 승인 필수)',
        bridgeGuide: '사전 추천 설정: 승인 멈춤 조건이 자동 삽입된 지시서를 복사해 피클 앱에 전달하고, 예약·결제 직전 CEO 결재를 받습니다.',
        active: true,
        accent: '#2F7D32'
      },
      {
        id: 'agent_vooy',
        name: '부이 (vooy)',
        shortCode: 'VY',
        roleTitle: '정기 브리핑·가격 모니터링 팀원 (무료)',
        tier: 'executor',
        reportsTo: 'agent_gemini_neon',
        provider: 'vooy',
        modelId: 'vooy-app',
        connectionMode: 'bridge',
        costTier: 'free',
        appUrl: '',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['life', 'business', 'content'],
        strengths: '매일 아침 같은 조건으로 뉴스·트렌드·상품 가격 반복 수집, 모임·여행 일정 조율',
        bridgeGuide: '사전 추천 설정: 기본 무료 모델만 쓰도록 조건이 들어간 지시서를 복사해 부이 앱에 등록합니다.',
        active: true,
        accent: '#A15C07'
      },
      {
        id: 'agent_agy',
        name: 'AGY (Antigravity)',
        shortCode: 'AG',
        roleTitle: '개발팀 · 구현·테스트·PR · 주간 팀장',
        tier: 'specialist',
        team: 'dev',
        reportsTo: 'agent_gemini_neon',
        provider: 'antigravity',
        modelId: 'gemini-4-carbon',
        connectionMode: 'bridge',
        costTier: 'paid_or_sub',
        appUrl: '',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['dev', 'it_ops', 'business'],
        strengths: '대표님 PC의 Antigravity: 여러 파일 구현, git·npm test 실행, PR 작성. 주간에는 팀장 업무함(Neon)도 맡음',
        active: true,
        accent: '#1A73E8'
      },
      {
        id: 'agent_aside',
        name: 'Aside',
        shortCode: 'AS',
        roleTitle: '개발팀 · 설계·검수·브라우저·계정',
        tier: 'specialist',
        team: 'dev',
        reportsTo: 'agent_gemini_neon',
        provider: 'aside',
        modelId: 'claude',
        connectionMode: 'bridge',
        costTier: 'paid_or_sub',
        appUrl: '',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['dev', 'it_ops', 'business', 'content'],
        strengths: '대표님 PC의 Aside 브라우저: 설계·원인 분석, 코드 검수·작은 수정, 로그인된 콘솔·계정 작업, 실제 데이터 확인',
        active: true,
        accent: '#111827'
      },
      {
        id: 'agent_instinct',
        name: '인스팅스 (Instinct)',
        shortCode: 'IN',
        roleTitle: '문자·전화 빠른 심부름 팀원 (무료 베타)',
        tier: 'executor',
        reportsTo: 'agent_gemini_neon',
        provider: 'instinct',
        modelId: 'instinct-beta',
        connectionMode: 'bridge',
        costTier: 'free',
        appUrl: '',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['life'],
        strengths: '별도 앱 없이 문자(iMessage/WhatsApp)·전화만으로 빠르게 처리하는 생활 심부름',
        bridgeGuide: '사전 추천 설정: 짧은 문자 지시문을 원클릭 복사해 인스팅스 대화방에 그대로 보내고 회신을 등록합니다.',
        active: true,
        accent: '#52525B'
      },
      {
        id: 'agent_it_dev',
        name: 'IT 개발 · Qwen 3.8',
        shortCode: 'ID',
        roleTitle: 'IT팀 풀스택 개발·버그 보수 (Groq 무료)',
        team: 'it',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'groq',
        modelId: 'qwen/qwen3.8-27b',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://console.groq.com',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['dev', 'it_ops'],
        strengths: 'CEO Office 자체 UI·API 기능 보수, 버그 수정 패치(diff) 작성, 리팩토링 및 성능 최적화 전담',
        bridgeGuide: 'Groq 무료 API 키로 GM Corp IT팀 개발 보수 작업을 0원 자동 수행합니다.',
        active: true,
        accent: '#0F766E'
      },
      {
        id: 'agent_it_sec',
        name: 'IT 보안 · Nemotron',
        shortCode: 'IS',
        roleTitle: 'IT팀 보안 감사·아키텍처 리뷰 (OR 무료 550B)',
        team: 'it',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'openrouter',
        modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://openrouter.ai',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['dev', 'it_ops'],
        strengths: 'API 키·토큰·인증 보안 감사, 취약점 진단, 코드 리뷰 및 실배포 전 안전성 검증 전담',
        bridgeGuide: 'OpenRouter 무료 API 키로 GM Corp IT팀 보안 감사를 0원 자동 수행합니다.',
        active: true,
        accent: '#1E3A8A'
      },
      {
        id: 'agent_it_qa',
        name: 'IT QA · GPT-OSS',
        shortCode: 'IQ',
        roleTitle: 'IT팀 테스트·QA·릴리스 검증 (Groq 무료)',
        team: 'it',
        tier: 'specialist',
        reportsTo: 'agent_gemini_neon',
        provider: 'groq',
        modelId: 'openai/gpt-oss-120b',
        connectionMode: 'api',
        costTier: 'free',
        appUrl: 'https://console.groq.com',
        monthlyCapKRW: 0,
        spentKRW: 0,
        domains: ['dev', 'it_ops'],
        strengths: 'E2E 테스트 시나리오 작성, 회귀 버그 검증 체크리스트, PR 설명 및 릴리스 노트 작성 전담',
        bridgeGuide: 'Groq 무료 API 키로 GM Corp IT팀 QA·릴리스 검증을 0원 자동 수행합니다.',
        active: true,
        accent: '#9A3412'
      }
    ],
    missions: [],
    tasks: [],
    approvals: [],
    logs: [],
    messages: []
  };
}

// One shared in-memory DB for the whole process.
// Previously every request re-read the file and long AI calls saved stale copies over each other
// (lost updates between chat, auto-run, watchdog, approvals). Now all handlers mutate the same object.
let dbCache = null;

export function invalidateDbCache() {
  dbCache = null;
}

// ---- 1회 정리(v3, 12/2): 예전 규칙이 '상태 메모'를 영구 지침으로 고정해 둔 기억 삭제 ----
// 예: "대표님 상시 지침(결재 메모): 이미 완료된 영상 주제임" → 지침이 아니라 그때의 상태 설명. 모든 AI 판단에 '어기면 안 됨'으로 들어가 오판을 만듦.
// 미래·명령 표현(앞으로·이제부터·하지 마·금지·항상·매일·반드시)이 있으면 진짜 지침이라 남김.
const STATUS_NOTE_PREFIX_RE = /^\s*대표님\s*(상시\s*지침(\(결재\s*메모\))?|바로\s*지시)\s*[:：]\s*/;
const STATUS_LIKE_RE = /(이미\s*(완료|처리|등록|했|된)|완료된|끝났|했어|됐어)/;
const DIRECTIVE_MARK_RE = /(앞으로|이제부터|하지\s*마|금지|항상|매일|반드시)/;
export const STATUS_NOTE_MIGRATION = 'statusNoteFacts20261202';

/** 영구 지침으로 잘못 고정된 '상태 메모'인지 (pure) */
export function isStatusNoteFact(text = '') {
  const t = String(text || '');
  const m = STATUS_NOTE_PREFIX_RE.exec(t);
  if (!m) return false;
  const body = t.slice(m[0].length);
  return STATUS_LIKE_RE.test(body) && !DIRECTIVE_MARK_RE.test(body);
}

/** 1번만 실행 (settings.migrations 표시). 반환: 지운 개수 */
export function migrateStatusNoteFacts(db) {
  if (!db || typeof db !== 'object') return 0;
  db.settings = db.settings || {};
  const done = db.settings.migrations && typeof db.settings.migrations === 'object' ? db.settings.migrations : {};
  if (done[STATUS_NOTE_MIGRATION]) return 0;
  const facts = Array.isArray(db.memory?.facts) ? db.memory.facts : [];
  const keep = facts.filter((f) => !isStatusNoteFact(f?.text));
  const removed = facts.length - keep.length;
  if (removed && db.memory) db.memory.facts = keep;
  db.settings.migrations = { ...done, [STATUS_NOTE_MIGRATION]: { at: new Date().toISOString(), removed } };
  if (removed && Array.isArray(db.logs)) {
    db.logs.unshift({ id: uid('log'), timestamp: new Date().toISOString(), actor: '시스템 정리', level: 'info', message: `영구 지침으로 잘못 고정된 상태 메모 ${removed}건을 회사 기억에서 지웠습니다 (예: "이미 완료된 …"). 진짜 지침(앞으로·금지·매일 등)은 그대로.` });
  }
  console.log(`[migration] ${STATUS_NOTE_MIGRATION}: removed ${removed} status-note facts`);
  return removed;
}

export function loadDb() {
  if (dbCache) return dbCache;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_PATH)) {
    const initial = createDefaultState();
    saveDb(initial);
    return initial;
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    // Migrate v1 state smoothly if missing v2 fields
    const def = createDefaultState();
    parsed.settings = {
      ...def.settings,
      ...(parsed.settings || {}),
      telegram: {
        ...def.settings.telegram,
        ...(parsed.settings?.telegram || {})
      },
      providers: {
        ...def.settings.providers,
        ...(parsed.settings?.providers || {})
      }
    };
    const rawAgents = (parsed.agents || def.agents)
      .filter((a) => a.id !== 'agent_gemini_free' && a.id !== 'agent_claude')
      .map((a) => {
        if (a.id === 'agent_gemini_neon') {
          return {
            ...a,
            name: 'Gemini 4 Hydrogen (API)',
            shortCode: 'GM',
            roleTitle: '비상 대기 팀장 (Gemini API · 평소 대기)',
            modelId: 'gemini-4-hydrogen',
            strengths: String(a.strengths || '').replace(/주간\s*AGY\(Hydrogen\)/g, '주간 AGY(Neon)'),
            connectionMode: 'api',
            costTier: 'free',
            reportsTo: 'ceo'
          };
        }
        if (a.id === 'agent_groq' && (a.name === 'Groq' || a.modelId === 'llama-3.3-70b-versatile')) {
          return {
            ...a,
            name: 'GPT-OSS 120B (Groq)',
            shortCode: 'GQ',
            roleTitle: '초고속 기획·마케팅·문서 팀원 (Groq 무료)',
            modelId: 'openai/gpt-oss-120b'
          };
        }
        if (a.id === 'agent_qwen' && a.modelId === 'qwen/qwen3-32b') {
          return {
            ...a,
            name: 'Qwen 3.8 (Groq)',
            shortCode: 'QW',
            roleTitle: '코딩·웹개발·자동화 전문 팀원 (Groq 무료)',
            modelId: 'qwen/qwen3.8-27b'
          };
        }
        if (
          a.id === 'agent_deepseek' &&
          (a.modelId === 'deepseek/deepseek-r1:free' || a.modelId === 'nvidia/nemotron-3-ultra-550b-a55b:free')
        ) {
          return {
            ...a,
            name: 'Nemotron 3.5 (OR)',
            shortCode: 'NM',
            roleTitle: '심층 추론·전략·수익 분석 팀원 (OpenRouter 무료 1M)',
            modelId: 'nvidia/nemotron-3.5-lightning:free'
          };
        }
        if (a.id === 'agent_it_sec' && a.modelId === 'nvidia/nemotron-3-ultra-550b-a55b:free') {
          return {
            ...a,
            name: 'IT 보안 · Nemotron',
            roleTitle: 'IT팀 보안 감사·아키텍처 리뷰 (OR 무료 · 자동 백업)',
            modelId: 'nvidia/nemotron-3.5-lightning:free'
          };
        }
        if (a.id === 'agent_agy' && /팀장\s*업무함\(Hydrogen\)/.test(String(a.strengths || ''))) {
          a = { ...a, strengths: String(a.strengths).replace(/팀장\s*업무함\(Hydrogen\)/g, '팀장 업무함(Neon)') };
        }
        return {
          reportsTo: a.tier === 'lead' ? 'ceo' : 'agent_gemini_neon',
          monthlyCapKRW: 0,
          spentKRW: 0,
          ...a
        };
      });
    for (const requiredId of ['agent_groq', 'agent_qwen', 'agent_gemma', 'agent_deepseek']) {
      if (!rawAgents.some((a) => a.id === requiredId)) {
        const defAg = def.agents.find((a) => a.id === requiredId);
        if (defAg) rawAgents.splice(1, 0, defAg);
      }
    }
    for (const devId of ['agent_agy', 'agent_aside']) {
      if (!rawAgents.some((a) => a.id === devId)) {
        const defDev = def.agents.find((a) => a.id === devId);
        if (defDev) rawAgents.push(defDev);
      }
    }
    for (const itId of ['agent_it_dev', 'agent_it_sec', 'agent_it_qa']) {
      if (!rawAgents.some((a) => a.id === itId)) {
        const defIt = def.agents.find((a) => a.id === itId);
        if (defIt) rawAgents.push(defIt);
      }
    }
    parsed.agents = rawAgents;
    const pausedAgentIds = new Set(rawAgents.filter((a) => a.active === false).map((a) => a.id));
    const activeDevId = rawAgents.find((a) => a.id === 'agent_aside' && a.active)?.id || rawAgents.find((a) => a.id === 'agent_agy' && a.active)?.id || '';
    if (Array.isArray(parsed.tasks)) {
      parsed.tasks.forEach((t) => {
        if (t.assigneeId === 'agent_gemini_free') t.assigneeId = 'agent_exaone';
        if (t.assigneeId === 'agent_claude') t.assigneeId = 'agent_groq';
      });
    }
    if (Array.isArray(parsed.approvals) && activeDevId) {
      parsed.approvals.forEach((a) => {
        if (!a || a.kind !== 'it_pr_merge' || !pausedAgentIds.has(a.agentId)) return;
        const txt = `${a.title || ''} ${a.summary || ''}`;
        if (a.outsourceId || /OUT-|개발팀|Aside|Antigravity|AGY/i.test(txt)) {
          a.agentId = /Antigravity|AGY/i.test(a.title || '') && !/Aside/i.test(a.title || '') ? 'agent_agy' : activeDevId;
        }
      });
    }
    if (Array.isArray(parsed.routines) && activeDevId) {
      parsed.routines.forEach((r) => {
        if (!r || !['agent_it_dev', 'agent_it_sec', 'agent_it_qa'].includes(r.assigneeId)) return;
        if (pausedAgentIds.has(r.assigneeId)) r.assigneeId = activeDevId;
      });
    }
    if (Array.isArray(parsed.missions)) {
      parsed.missions.forEach((m) => {
        if (!m.leadAgentId || m.leadAgentId === 'agent_exaone' || m.leadAgentId === 'agent_gemini_free') {
          m.leadAgentId = 'agent_gemini_neon';
        }
        applyInferredMissionBindings(m);
      });
    }
    if (parsed.settings?.providers?.githubRepo && !parsed.settings.providers.githubRepo.allowedRepos) {
      parsed.settings.providers.githubRepo.allowedRepos =
        process.env.GITHUB_ALLOWED_REPOS ||
        'alpinu83/ai-ceo-hub, alpinu83/kr-calc-hub, alpinu83/alpinu83.github.io';
    }
    if (!Array.isArray(parsed.messages)) {
      parsed.messages = def.messages;
    } else if (Array.isArray(parsed.missions)) {
      // Remove orphaned messages belonging to deleted missions (e.g. deleted sample mission)
      const validMissionIds = new Set(parsed.missions.map((m) => m.id));
      parsed.messages = parsed.messages.filter((m) => !m.missionId || validMissionIds.has(m.missionId));
    }
    if (Array.isArray(parsed.routines)) {
      parsed.routines.forEach((r) => {
        if (!r) return;
        if (typeof r.description === 'string' && /AGY\s*Hydrogen/i.test(r.description)) {
          r.description = r.description.replace(/AGY\s*Hydrogen/gi, 'AGY Neon');
        }
        if (r.id === 'rtn_lead_system_audit' && r.kind === 'system_audit' && /^총괄 팀장 일일 시스템/.test(String(r.title || ''))) {
          r.title = 'Aside 정기 시스템·업무 건강 점검 및 자동 조치';
          r.description =
            '매일 오전 10시·오후 5시·밤 9시에 멈춘 프로젝트·장기 미착수 협업·봇 정체·무관 작업 혼입 등 이상 신호를 점검합니다. 이상이 0건이면 실행하지 않고, 이상이 있을 때만 Aside가 라이브 DB·최신 코드를 직접 대조해 상태 꼬임은 즉시 정리하고 코드 버그는 바로 수정 PR로 올립니다.';
          if (Array.isArray(r.times) && r.times.length === 1 && r.times[0] === '21:00') {
            r.times = ['10:00', '17:00', '21:00'];
          }
        }
      });
    }
    if (!parsed.agentConnections || typeof parsed.agentConnections !== 'object') {
      parsed.agentConnections = {};
    }
    if (!Array.isArray(parsed.pushSubscriptions)) {
      parsed.pushSubscriptions = [];
    }
    parsed.settings.webPush = parsed.settings.webPush || { publicKey: '', privateKey: '' };
    migrateStatusNoteFacts(parsed);
    dbCache = parsed;
    // 배포 겹침 보호: 부팅 직후 처음 읽은 상태를 기준점으로 저장 (옛 서버 백업과 3자 병합할 때 '이 서버에서 바뀐 것'을 가려내는 기준)
    if (!bootBaseSnapshot && bootHoldUntil && Date.now() < bootHoldUntil) bootBaseSnapshot = JSON.stringify(parsed);
    return parsed;
  } catch {
    const initial = createDefaultState();
    saveDb(initial);
    return initial;
  }
}

export function applyInferredMissionBindings(mission) {
  if (!mission || typeof mission !== 'object') return mission;
  const text = `${mission.title || ''} ${mission.directive || ''}`;
  if (!mission.githubRepo && /korea-tax-cal|kr-calc-hub|세금계산기|셈노트/i.test(text)) {
    mission.githubRepo = 'alpinu83/kr-calc-hub';
    mission.githubBranch = mission.githubBranch || 'main';
    mission.siteUrl = mission.siteUrl || 'https://korea-tax-cal.com';
    if (!Array.isArray(mission.extraRepos) || mission.extraRepos.length === 0) {
      mission.extraRepos = ['alpinu83/alpinu83.github.io'];
    }
  } else if (
    !mission.githubRepo &&
    (mission.domain === 'it_ops' || /CEO Office|ai-ceo-hub|협업\s*시스템/i.test(text))
  ) {
    mission.githubRepo = 'alpinu83/ai-ceo-hub';
    mission.githubBranch = mission.githubBranch || 'main';
    mission.siteUrl = mission.siteUrl || 'https://ai-ceo-hub.onrender.com';
  }
  return mission;
}

let gistSyncTimer = null;
let gistSyncInFlight = false;
let pendingGistSerialized = null;
let lastGistSyncedHash = '';
let lastGistPatchAt = 0;
let gistBlockedUntil = 0;
let gistBackoffStep = 0;
let activeGistId = '';
let cachedBackupKey = null;
let cloudBackupState = { enabled: false, restored: false, encrypted: true, purgedLegacyCount: 0, gistId: '', lastSyncAt: null, error: '' };
// 배포 겹침 보호: Render는 새 서버가 뜬 뒤에 옛 서버를 끄므로, 새 서버가 복원한 백업 이후에
// 옛 서버가 종료 직전에 올린 최신 백업이 있으면 부팅 직후 몇 분 안에 다시 받아 반영한다.
// 그동안 새 서버는 백업을 덮어쓰지 않는다 (옛 서버의 마지막 저장을 지우지 않게).
// 12/1: 옛 서버의 종료 직전 백업이 5분 넘어 올라와 놓친 경우가 있어 10분으로 늘림 (이제 덮어쓰기가 아니라 병합이라 늘려도 안전)
const BOOT_RECONCILE_MS = 10 * 60 * 1000;
const BOOT_RECONCILE_CHECKS_SEC = [20, 40, 60, 90, 120, 180, 240, 300, 360, 450, 540, 590];
let restoredGistVersion = '';
let bootHoldUntil = 0;
let bootBaseSnapshot = '';
const ownGistVersions = new Set();
const staleDbObjects = new WeakSet();
const GIST_ENC_FILENAME = 'ceo-office-db.enc.json';
const LEGACY_GIST_FILENAME = 'ceo-office-db.json';
const GIST_DESCRIPTION = 'CEO Office (ai-ceo-hub) Encrypted Cloud Backup';
// Render 무료 전송량(월 5GB) 보호: 백업은 압축해서 10분에 한 번 이하로만 올림 (서버 종료 시에는 즉시)
const GIST_DEBOUNCE_MS = Math.max(15000, Number(process.env.GIST_DEBOUNCE_MS) || 180000);
// 대역폭 절약(12/1): 백업 1회 약 1.5~2MB → 30분에 한 번 이하 (배포·재시작 직전에는 즉시 올림)
// 12/3: Render 월 5GB 중 백업이 하루 약 130MB(서비스 발신의 대부분) → 평시 3시간에 한 번 이하. 종료 직전(SIGTERM) 즉시 백업은 그대로
const GIST_MIN_INTERVAL_MS = Math.max(15000, Number(process.env.GIST_MIN_INTERVAL_MS) || 3 * 3600 * 1000);
// 12/3 대표님: 백업은 하루 1회. 평소 저장은 올리지 않고(대기만), 서버 종료 직전(배포·재시작)과
// 배포가 없는 날 자정(hub/deploy-schedule.js)에만 올림. GIST_BACKUP_MODE=interval이면 예전처럼 최소 간격마다.
// 종료 직전 백업은 꺼지지 않음: Render는 디스크가 없어 배포 때 백업이 없으면 그날 바뀐 내용이 사라짐.
const GIST_DAILY_ONLY = String(process.env.GIST_BACKUP_MODE || 'daily').toLowerCase() !== 'interval';
export function backupPolicy() {
  return { mode: GIST_DAILY_ONLY ? 'daily' : 'interval', lastUploadAt: lastGistPatchAt ? new Date(lastGistPatchAt).toISOString() : null, pending: Boolean(pendingGistSerialized) };
}
const GIST_MAX_BACKOFF_MS = 600000;

export function parseGistRetryMs(retryAfterHeader, backoffStep = 0) {
  const sec = Number(retryAfterHeader);
  if (Number.isFinite(sec) && sec > 0) return Math.min(GIST_MAX_BACKOFF_MS, Math.ceil(sec * 1000));
  return Math.min(GIST_MAX_BACKOFF_MS, 60000 * 2 ** Math.min(4, Math.max(0, Number(backoffStep) || 0)));
}

function getGistHeaders() {
  return {
    Authorization: `Bearer ${process.env.GITHUB_GIST_TOKEN.trim()}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'ai-ceo-hub'
  };
}

function isGistTokenSet() {
  return Boolean(process.env.GITHUB_GIST_TOKEN && process.env.GITHUB_GIST_TOKEN.trim());
}

function getBackupEncryptionKey() {
  if (cachedBackupKey) return cachedBackupKey;
  const secret = (process.env.BACKUP_ENCRYPTION_KEY || process.env.GITHUB_GIST_TOKEN || '').trim();
  if (!secret) return null;
  cachedBackupKey = crypto.scryptSync(secret, 'ai-ceo-hub-aes256gcm-v1', 32);
  return cachedBackupKey;
}

export function encryptBackupPayload(plainJson) {
  const key = getBackupEncryptionKey();
  if (!key) throw new Error('Backup encryption key unavailable');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  // v2: gzip 압축 후 암호화 (전송량 약 1/5~1/10)
  const packed = zlib.gzipSync(Buffer.from(String(plainJson), 'utf8'), { level: 9 });
  const enc = Buffer.concat([cipher.update(packed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    format: 'ai-ceo-hub-enc-v2',
    alg: 'aes-256-gcm',
    compression: 'gzip',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: enc.toString('base64')
  });
}

export function decryptBackupPayload(rawText) {
  const env = JSON.parse(rawText);
  if (!['ai-ceo-hub-enc-v1', 'ai-ceo-hub-enc-v2'].includes(env?.format) || !env.iv || !env.tag || !env.ciphertext) {
    return null;
  }
  const key = getBackupEncryptionKey();
  if (!key) throw new Error('Backup encryption key unavailable');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  const dec = Buffer.concat([
    decipher.update(Buffer.from(env.ciphertext, 'base64')),
    decipher.final()
  ]);
  const plain = env.format === 'ai-ceo-hub-enc-v2' || env.compression === 'gzip' ? zlib.gunzipSync(dec) : dec;
  return JSON.parse(plain.toString('utf8'));
}

async function readGistFileContent(fileObj, headers) {
  let raw = fileObj?.content || '';
  if (fileObj?.truncated && fileObj?.raw_url) {
    const rawRes = await fetch(fileObj.raw_url, { headers });
    if (rawRes.ok) raw = await rawRes.text();
  }
  return raw;
}

export function getCloudPersistenceStatus() {
  return {
    enabled: cloudBackupState.enabled,
    restored: cloudBackupState.restored,
    encrypted: true,
    purgedLegacyCount: cloudBackupState.purgedLegacyCount || 0,
    gistId: activeGistId ? `${activeGistId.slice(0, 6)}…${activeGistId.slice(-4)}` : '',
    lastSyncAt: cloudBackupState.lastSyncAt,
    error: cloudBackupState.error || ''
  };
}

/**
 * Encrypted zero-data-loss persistence for Render Free Tier:
 * - Always encrypts full DB with AES-256-GCM (never stores plaintext secrets on GitHub Gist!)
 * - Automatically detects & permanently DELETES any legacy plaintext ceo-office-db.json Gists
 *   (wiping their revision history too) and rotates exposed Web Push VAPID keys.
 */
export async function initCloudPersistence() {
  if (!isGistTokenSet()) {
    cloudBackupState = { enabled: false, restored: false, encrypted: true, purgedLegacyCount: 0, gistId: '', lastSyncAt: null, error: '' };
    return cloudBackupState;
  }
  cloudBackupState.enabled = true;
  const headers = getGistHeaders();

  try {
    // 1) Discover all gists owned by the token to locate encrypted backup and ANY legacy plaintext gists
    const discovered = [];
    const listRes = await fetch('https://api.github.com/gists?per_page=50', { headers });
    if (listRes.ok) {
      const list = await listRes.json();
      if (Array.isArray(list)) discovered.push(...list);
    }

    const envGistId = (process.env.GIST_BACKUP_ID || '').trim();
    if (envGistId && !discovered.some((g) => g?.id === envGistId)) {
      const oneRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(envGistId)}`, { headers });
      if (oneRes.ok) discovered.push(await oneRes.json());
    }

    const encGist = discovered.find((g) => g && g.public === false && g.files?.[GIST_ENC_FILENAME]);
    const legacyGists = discovered.filter(
      (g) =>
        g &&
        (g.files?.[LEGACY_GIST_FILENAME] || (g.public === true && g.files?.[GIST_ENC_FILENAME]))
    );

    let restoredDb = null;
    let migratedFromPlaintext = false;

    // 2) Prefer restoring from encrypted private Gist
    if (encGist?.id) {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(encGist.id)}`, { headers });
      if (res.ok) {
        const fullGist = await res.json();
        const raw = await readGistFileContent(fullGist?.files?.[GIST_ENC_FILENAME], headers);
        if (raw) {
          try {
            const dec = decryptBackupPayload(raw);
            if (dec && dec.settings && Array.isArray(dec.agents)) {
              restoredDb = dec;
              activeGistId = encGist.id;
              restoredGistVersion = String(fullGist?.history?.[0]?.version || '');
            }
          } catch {
            // corrupted or rotated key
          }
        }
      }
    }

    // 3) If no encrypted backup yet, restore from legacy plaintext Gist before permanently deleting it
    if (!restoredDb && legacyGists.length > 0) {
      for (const lg of legacyGists) {
        const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(lg.id)}`, { headers });
        if (!res.ok) continue;
        const fullGist = await res.json();
        const fileObj = fullGist?.files?.[LEGACY_GIST_FILENAME];
        const raw = await readGistFileContent(fileObj, headers);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.settings && Array.isArray(parsed.agents)) {
            restoredDb = parsed;
            migratedFromPlaintext = true;
            break;
          }
        } catch {
          // ignore
        }
      }
    }

    // 4) Permanently DELETE every legacy plaintext / public Gist (destroys revision history too!)
    let purgedCount = 0;
    for (const lg of legacyGists) {
      try {
        const delRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(lg.id)}`, {
          method: 'DELETE',
          headers
        });
        if (delRes.ok || delRes.status === 204 || delRes.status === 404) {
          purgedCount += 1;
          console.log(`🔒 Permanently deleted exposed legacy Gist (${lg.id})`);
        }
      } catch {
        // non-fatal
      }
    }
    cloudBackupState.purgedLegacyCount = purgedCount;

    // 5) Apply restored DB + rotate exposed Web Push VAPID keys if migrated from plaintext
    if (restoredDb) {
      if (migratedFromPlaintext && restoredDb.settings?.webPush) {
        // Force fresh VAPID keypair generation on startup since old private key was in plaintext Gist
        restoredDb.settings.webPush = { publicKey: '', privateKey: '', subject: 'mailto:ceo@ai-ceo-hub.local' };
        restoredDb.pushSubscriptions = [];
      }
      if (!restoredDb.settings.providers?.gemini?.apiKey && process.env.GEMINI_API_KEY) {
        restoredDb.settings.providers.gemini = restoredDb.settings.providers.gemini || { freeModel: 'gemini-4-hydrogen' };
        restoredDb.settings.providers.gemini.apiKey = process.env.GEMINI_API_KEY;
      }
      if (!restoredDb.settings.providers?.exaone?.apiKey && process.env.EXAONE_API_KEY) {
        restoredDb.settings.providers.exaone.apiKey = process.env.EXAONE_API_KEY;
      }
      if (!restoredDb.settings.providers?.groq?.apiKey && process.env.GROQ_API_KEY) {
        restoredDb.settings.providers.groq = restoredDb.settings.providers.groq || { baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' };
        restoredDb.settings.providers.groq.apiKey = process.env.GROQ_API_KEY;
      }
      if (!restoredDb.settings.providers?.openrouter?.apiKey && process.env.OPENROUTER_API_KEY) {
        restoredDb.settings.providers.openrouter = restoredDb.settings.providers.openrouter || { baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free' };
        restoredDb.settings.providers.openrouter.apiKey = process.env.OPENROUTER_API_KEY;
      }
      if (!restoredDb.settings.providers?.githubRepo?.apiKey && process.env.GITHUB_REPO_TOKEN) {
        restoredDb.settings.providers.githubRepo = restoredDb.settings.providers.githubRepo || {
          repo: process.env.GITHUB_REPO || 'alpinu83/ai-ceo-hub',
          branch: process.env.GITHUB_BRANCH || 'main'
        };
        restoredDb.settings.providers.githubRepo.apiKey = process.env.GITHUB_REPO_TOKEN;
      }
      if (restoredDb.settings.providers?.claude) {
        delete restoredDb.settings.providers.claude;
      }
      const validTgToken = (v) => /^\d+:[A-Za-z0-9_-]{20,}$/.test(String(v || '').trim().replace(/^bot/i, ''));
      const validChatId = (v) => /^-?\d+$/.test(String(v || '').trim());
      if (!validTgToken(restoredDb.settings.telegram?.botToken) && validTgToken(process.env.TELEGRAM_BOT_TOKEN)) {
        restoredDb.settings.telegram.botToken = process.env.TELEGRAM_BOT_TOKEN.trim();
      }
      if (!validChatId(restoredDb.settings.telegram?.chatId) && validChatId(process.env.TELEGRAM_CHAT_ID)) {
        restoredDb.settings.telegram.chatId = process.env.TELEGRAM_CHAT_ID.trim();
      }
      if (restoredDb.settings.telegram?.pollingEnabled === undefined && process.env.TELEGRAM_POLLING === 'true') {
        restoredDb.settings.telegram.pollingEnabled = true;
      }
      let tokenRotated = false;
      const curTok = String(restoredDb.settings.mcpToken || '').trim();
      const isStrongV2Token = /^ceo_mcp_[a-f0-9]{24,}$/.test(curTok);
      if (process.env.MCP_TOKEN && process.env.MCP_TOKEN.trim()) {
        const envTok = process.env.MCP_TOKEN.trim();
        if (curTok !== envTok) {
          restoredDb.settings.mcpToken = envTok;
          tokenRotated = true;
        }
      } else if (!isStrongV2Token && (process.env.RENDER_SERVICE_ID || process.env.RENDER_EXTERNAL_HOSTNAME)) {
        const nextToken = resolveStableMcpToken();
        if (curTok !== nextToken) {
          restoredDb.settings.mcpToken = nextToken;
          tokenRotated = true;
        }
      }
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DB_PATH, JSON.stringify(restoredDb, null, 2), 'utf8');
    dbCache = null; // re-read and migrate the restored copy on next load
      if (!migratedFromPlaintext && restoredGistVersion) bootHoldUntil = Date.now() + BOOT_RECONCILE_MS;
      // 12/3 대역폭: 방금 받은 백업과 내용이 같으면 다시 올리지 않음 (전에는 배포·재시작마다 부팅 후 같은 내용을 또 올림)
      if (!tokenRotated && !migratedFromPlaintext) {
        try {
          lastGistSyncedHash = backupChangeHash(loadDb());
        } catch {
          lastGistSyncedHash = '';
        }
      }
      if (tokenRotated && activeGistId) {
        await patchGistContent(JSON.stringify(restoredDb, null, 2));
      }
    }

    // 6) Ensure an encrypted private Gist exists (create one if none yet or if we migrated from legacy)
    if (!activeGistId) {
      const currentDb = loadDb();
      const encryptedContent = encryptBackupPayload(JSON.stringify(currentDb));
      const createRes = await fetch('https://api.github.com/gists', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          description: GIST_DESCRIPTION,
          public: false,
          files: {
            [GIST_ENC_FILENAME]: { content: encryptedContent }
          }
        })
      });
      if (createRes.ok) {
        const created = await createRes.json();
        activeGistId = created.id || '';
        cloudBackupState = {
          enabled: true,
          restored: Boolean(restoredDb),
          encrypted: true,
          purgedLegacyCount: purgedCount,
          gistId: activeGistId,
          lastSyncAt: new Date().toISOString(),
          error: ''
        };
        console.log(`🔒 Created new AES-256-GCM encrypted secret Gist (${activeGistId})`);
        return cloudBackupState;
      }
      cloudBackupState.error = `Gist init HTTP ${createRes.status}`;
      return cloudBackupState;
    }

    cloudBackupState = {
      enabled: true,
      restored: Boolean(restoredDb),
      encrypted: true,
      purgedLegacyCount: purgedCount,
      gistId: activeGistId,
      lastSyncAt: new Date().toISOString(),
      error: ''
    };
    console.log(`🔒 Encrypted GitHub Gist backup ready (${activeGistId})`);
    return cloudBackupState;
  } catch (err) {
    cloudBackupState.error = err.message;
    return cloudBackupState;
  }
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || '')).digest('hex');
}

// 12/3 대역폭: 백업 "바뀜" 판정에서 접속 시각·계측·감시 시각처럼 폴링마다 바뀌는 값은 뺌
// (전에는 감시기 접속 기록만 바뀌어도 매번 '변경'으로 보고 새벽에도 30분마다 DB 전체를 올렸음). 올리는 내용 자체는 전체 그대로.
const BACKUP_VOLATILE_TOP = new Set(['opsBandwidth', 'agentConnections', 'subscriptionSnapshots']);
const BACKUP_VOLATILE_KEYS = new Set(['lastSeenAt', 'lastAction', 'lastRunAt', 'lastPollAt', 'lastTickAt', 'lastCheckAt', 'lastCheckedAt', 'checkedAt', 'sinceSnapshot', 'agyLastSeenAt', 'geminiAppLastSeenAt', 'opsWatchdog']);
export function backupChangeHash(dbOrSerialized) {
  let obj = dbOrSerialized;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return sha256Hex(obj);
    }
  }
  if (!obj || typeof obj !== 'object') return sha256Hex(JSON.stringify(obj));
  const root = obj;
  const stable = JSON.stringify(obj, function (k, v) {
    if (this === root && BACKUP_VOLATILE_TOP.has(k)) return undefined;
    if (BACKUP_VOLATILE_KEYS.has(k)) return undefined;
    return v;
  });
  return sha256Hex(stable);
}

async function patchGistContent(plainSerialized, { bypassBootHold = false } = {}) {
  if (!isGistTokenSet() || !activeGistId) return false;
  if (!bypassBootHold && Date.now() < bootHoldUntil) {
    scheduleGistBackup(plainSerialized, bootHoldUntil - Date.now() + 500);
    return false;
  }
  const hash = backupChangeHash(plainSerialized);
  if (hash === lastGistSyncedHash) {
    if (pendingGistSerialized && backupChangeHash(pendingGistSerialized) === hash) pendingGistSerialized = null;
    return true;
  }
  const now = Date.now();
  if (gistBlockedUntil > now) {
    scheduleGistBackup(plainSerialized, gistBlockedUntil - now + 200);
    return false;
  }
  if (gistSyncInFlight) {
    pendingGistSerialized = plainSerialized;
    return false;
  }
  gistSyncInFlight = true;
  lastGistPatchAt = now;
  try {
    const encryptedContent = encryptBackupPayload(plainSerialized);
    const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(activeGistId)}`, {
      method: 'PATCH',
      headers: getGistHeaders(),
      body: JSON.stringify({
        files: {
          [GIST_ENC_FILENAME]: { content: encryptedContent }
        }
      })
    });
    if (res.ok) {
      try {
        const body = await res.json();
        const v = String(body?.history?.[0]?.version || '');
        if (v) ownGistVersions.add(v);
      } catch {}
      lastGistSyncedHash = hash;
      gistBackoffStep = 0;
      gistBlockedUntil = 0;
      cloudBackupState.lastSyncAt = new Date().toISOString();
      cloudBackupState.error = '';
      return true;
    }
    if (res.status === 403 || res.status === 429) {
      const waitMs = parseGistRetryMs(res.headers.get('retry-after'), gistBackoffStep);
      gistBackoffStep += 1;
      gistBlockedUntil = Date.now() + waitMs;
      cloudBackupState.error = `Gist sync HTTP ${res.status} (${Math.ceil(waitMs / 1000)}초 후 자동 재시도)`;
      pendingGistSerialized = plainSerialized;
      scheduleGistBackup(plainSerialized, waitMs + 200, { retry: true });
      return false;
    }
    cloudBackupState.error = `Gist sync HTTP ${res.status}`;
    return false;
  } catch (err) {
    cloudBackupState.error = err.message;
    return false;
  } finally {
    gistSyncInFlight = false;
    if (pendingGistSerialized && backupChangeHash(pendingGistSerialized) !== lastGistSyncedHash && !gistSyncTimer) {
      const wait = Math.max(GIST_MIN_INTERVAL_MS, gistBlockedUntil - Date.now() + 200);
      scheduleGistBackup(pendingGistSerialized, wait);
    }
  }
}

function scheduleGistBackup(serialized, delayMs = GIST_DEBOUNCE_MS, { retry = false } = {}) {
  if (!isGistTokenSet() || !activeGistId) return;
  pendingGistSerialized = serialized;
  // 하루 1회 모드: 올릴 내용만 기억해 두고 타이머는 걸지 않음 (403·429 재시도만 예외)
  if (GIST_DAILY_ONLY && !retry) return;
  if (gistSyncTimer) clearTimeout(gistSyncTimer);
  // 최소 간격 보장: 마지막 업로드 후 GIST_MIN_INTERVAL_MS 전에는 올리지 않음 (전에는 저장할 때마다 3분 뒤 올라가 간격이 무시됨)
  const sinceLast = lastGistPatchAt ? Date.now() - lastGistPatchAt : Infinity;
  const minGap = sinceLast < GIST_MIN_INTERVAL_MS ? GIST_MIN_INTERVAL_MS - sinceLast : 0;
  const wait = Math.max(1000, Number(delayMs) || GIST_DEBOUNCE_MS, minGap, gistBlockedUntil - Date.now() + 200);
  gistSyncTimer = setTimeout(() => {
    gistSyncTimer = null;
    const snap = pendingGistSerialized;
    pendingGistSerialized = null;
    if (snap) patchGistContent(snap);
  }, wait);
  gistSyncTimer.unref?.();
}

/** 백업 Gist의 이전 버전 목록 (관리자 복구용) */
export async function listBackupRevisions(limit = 40, page = 1) {
  if (!isGistTokenSet() || !activeGistId) throw new Error('클라우드 백업이 연결되어 있지 않습니다.');
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(activeGistId)}/commits?per_page=${Math.min(100, limit)}&page=${Math.max(1, Number(page) || 1)}`, { headers: getGistHeaders() });
  if (!res.ok) throw new Error(`Gist 이력 조회 실패 HTTP ${res.status}`);
  const list = await res.json();
  return (Array.isArray(list) ? list : []).map((c) => ({ version: c.version, committedAt: c.committed_at, changes: c.change_status || {} }));
}

/** 특정 백업 버전 내용 요약 (복구 전 확인) 또는 복구 */
export async function restoreBackupRevision(version, { dryRun = false } = {}) {
  if (!isGistTokenSet() || !activeGistId) throw new Error('클라우드 백업이 연결되어 있지 않습니다.');
  if (!/^[0-9a-f]{7,40}$/i.test(String(version || ''))) throw new Error('버전 값이 올바르지 않습니다.');
  const headers = getGistHeaders();
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(activeGistId)}/${encodeURIComponent(version)}`, { headers });
  if (!res.ok) throw new Error(`Gist 버전 조회 실패 HTTP ${res.status}`);
  const gist = await res.json();
  const raw = await readGistFileContent(gist?.files?.[GIST_ENC_FILENAME], headers);
  const data = decryptBackupPayload(raw);
  if (!data || !Array.isArray(data.missions)) throw new Error('이 버전은 복호화하거나 읽을 수 없습니다.');
  const summary = {
    version,
    missions: data.missions.length,
    tasks: (data.tasks || []).length,
    approvals: (data.approvals || []).length,
    routines: (data.routines || []).length,
    memory: (data.memory?.facts || []).length,
    agents: (data.agents || []).length,
    globalDirectives: String(data.settings?.globalDirectives || '').length,
    missionTitles: data.missions.map((m) => m.title).slice(0, 10)
  };
  if (dryRun) return summary;
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), 'utf8');
  dbCache = null; // 다음 읽기에서 마이그레이션 포함해 다시 로드
  const fresh = loadDb();
  saveDb(fresh);
  await flushCloudBackup(fresh, { force: true });
  return summary;
}

export async function flushCloudBackup(db, { force = false } = {}) {
  if (!isGistTokenSet() || !activeGistId) return false;
  if (db && typeof db === 'object' && staleDbObjects.has(db)) return false;
  const obj = db || loadDb();
  if (backupChangeHash(obj) === lastGistSyncedHash) return true;
  const serialized = JSON.stringify(obj);
  const now = Date.now();
  // 하루 1회 모드: 강제(force)가 아니면 올리지 않고 대기 (종료 직전·자정에 올라감)
  if (GIST_DAILY_ONLY && !force) {
    pendingGistSerialized = serialized;
    return true;
  }
  if (gistBlockedUntil > now) {
    scheduleGistBackup(serialized, gistBlockedUntil - now + 200, { retry: true });
    return false;
  }
  const sinceLast = now - lastGistPatchAt;
  if (!force && lastGistPatchAt > 0 && sinceLast < GIST_MIN_INTERVAL_MS) {
    scheduleGistBackup(serialized, GIST_MIN_INTERVAL_MS - sinceLast);
    return true;
  }
  if (gistSyncTimer) {
    clearTimeout(gistSyncTimer);
    gistSyncTimer = null;
  }
  pendingGistSerialized = null;
  return patchGistContent(serialized);
}

let allowWipeOnce = false;
/** 확인 문구를 거친 전체 초기화만 한 번 허용 */
export function allowDataWipeOnce() {
  allowWipeOnce = true;
}
export function saveDb(db) {
  // 배포 겹침 보호로 최신 백업을 다시 받은 뒤, 그 전에 읽어 둔 옛 데이터로 덮어쓰는 저장은 막음
  if (db && typeof db === 'object' && staleDbObjects.has(db)) {
    console.warn('[배포 겹침 보호] 최신 백업 반영 전 데이터로 저장하려는 시도를 건너뜀');
    return;
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  // 안전장치: 프로젝트가 3개 이상 있던 상태에서 한 번에 0개가 되는 저장은 거부 (실수·오류로 전체 데이터가 지워지는 것 방지)
  const prevMissions = Array.isArray(dbCache?.missions) ? dbCache.missions.length : 0;
  const nextMissions = Array.isArray(db?.missions) ? db.missions.length : 0;
  if (prevMissions >= 3 && nextMissions === 0 && !allowWipeOnce && db !== dbCache) {
    console.error(`[안전장치] 프로젝트 ${prevMissions}개 → 0개 저장을 거부했습니다.`);
    throw new Error('안전장치: 모든 프로젝트가 지워지는 저장은 막혀 있습니다.');
  }
  allowWipeOnce = false;
  dbCache = db;
  const serialized = JSON.stringify(db);
  fs.writeFileSync(DB_PATH, serialized, 'utf8');
  scheduleGistBackup(serialized);
}

/** 자정 백업: 이 서버가 20시간 안에 켜졌으면(그 직전 종료 때 이미 백업됨) 건너뜀 → 하루 1회 */
export async function dailyBackupIfDue({ minUptimeMs = 20 * 3600 * 1000 } = {}) {
  if (!isGistTokenSet() || !activeGistId) return 'off';
  if (process.uptime() * 1000 < minUptimeMs) return 'skipped_recent_boot';
  const ok = await flushCloudBackup(loadDb(), { force: true });
  return ok ? 'uploaded' : 'failed';
}

/** 서버 종료(배포·재시작) 직전: 아직 안 올린 백업을 즉시 올림 */
export async function flushPendingBackupNow() {
  if (!isGistTokenSet() || !activeGistId) return false;
  if (gistSyncTimer) {
    clearTimeout(gistSyncTimer);
    gistSyncTimer = null;
  }
  // 올리는 중인 백업이 있으면 끝날 때까지 잠깐 기다림 (기다리지 않으면 마지막 변경이 안 올라가고 사라질 수 있음)
  for (let i = 0; i < 25 && gistSyncInFlight; i++) await new Promise((r) => setTimeout(r, 200));
  const snap = dbCache ? JSON.stringify(dbCache) : pendingGistSerialized;
  pendingGistSerialized = null;
  if (!snap || backupChangeHash(dbCache || snap) === lastGistSyncedHash) return true;
  gistBlockedUntil = 0; // 종료 직전 한 번은 대기 없이 시도
  return patchGistContent(snap, { bypassBootHold: true });
}


// ---- 배포 겹침 3자 병합 (base = 부팅 직후 상태, mine = 이 서버 현재 상태, theirs = 옛 서버 마지막 백업) ----
const sjM = (v) => JSON.stringify(v === undefined ? null : v);
function isIdItem(x) {
  return Boolean(x) && typeof x === 'object' && !Array.isArray(x) && (typeof x.id === 'string' || typeof x.id === 'number');
}
function mergeIdArray(b, m, t) {
  const bMap = new Map(b.filter(isIdItem).map((x) => [String(x.id), sjM(x)]));
  const mMap = new Map(m.filter(isIdItem).map((x) => [String(x.id), x]));
  const tIds = new Set(t.filter(isIdItem).map((x) => String(x.id)));
  const out = [];
  for (const x of t) {
    if (!isIdItem(x)) {
      out.push(x);
      continue;
    }
    const id = String(x.id);
    const mx = mMap.get(id);
    if (mx === undefined) {
      // 이 서버에서 지운 항목: 옛 서버도 손대지 않았다면 지운 상태 유지
      if (bMap.has(id) && sjM(x) === bMap.get(id)) continue;
      out.push(x);
      continue;
    }
    out.push(sjM(mx) !== bMap.get(id) ? mx : x);
  }
  const added = m.filter((x) => isIdItem(x) && !tIds.has(String(x.id)) && !bMap.has(String(x.id)));
  if (!added.length) return out;
  return m.indexOf(added[0]) < m.length / 2 ? [...added, ...out] : [...out, ...added];
}
export function mergeBootReconcile(base, mine, theirs, depth = 0) {
  const b0 = base && typeof base === 'object' ? base : {};
  const m0 = mine && typeof mine === 'object' ? mine : {};
  const t0 = theirs && typeof theirs === 'object' ? theirs : {};
  const out = {};
  for (const k of new Set([...Object.keys(t0), ...Object.keys(m0)])) {
    const b = b0[k];
    const m = m0[k];
    const t = t0[k];
    if (!(k in m0)) {
      out[k] = t;
      continue;
    }
    if (!(k in t0)) {
      out[k] = m;
      continue;
    }
    const sm = sjM(m);
    const sb = sjM(b);
    if (sm === sb) {
      out[k] = t; // 이 서버에서는 안 바뀜 → 옛 서버 값
      continue;
    }
    const st = sjM(t);
    if (st === sb || st === sm) {
      out[k] = m; // 옛 서버는 안 바뀜 → 이 서버 값
      continue;
    }
    if (Array.isArray(m) && Array.isArray(t) && (m.some(isIdItem) || t.some(isIdItem))) {
      out[k] = mergeIdArray(Array.isArray(b) ? b : [], m, t);
      continue;
    }
    if (m && t && typeof m === 'object' && typeof t === 'object' && !Array.isArray(m) && !Array.isArray(t) && depth < 3) {
      out[k] = mergeBootReconcile(b, m, t, depth + 1);
      continue;
    }
    out[k] = m; // 같은 값을 양쪽이 다르게 바꿈 → 더 늦게 처리한 이 서버 값
  }
  return out;
}

/** 부팅 직후: 옛 서버가 종료 직전에 올린 더 최신 백업이 있으면 받아서 반영 (배포 겹침 데이터 유실 방지) */
export function startBootBackupReconcile() {
  if (!isGistTokenSet() || !activeGistId || !restoredGistVersion || !bootHoldUntil) return false;
  for (const sec of BOOT_RECONCILE_CHECKS_SEC) {
    const t = setTimeout(() => {
      reconcileBootBackupOnce().catch((err) => console.warn('boot backup reconcile failed:', err.message));
    }, sec * 1000);
    t.unref?.();
  }
  return true;
}

export async function reconcileBootBackupOnce() {
  if (!isGistTokenSet() || !activeGistId || !restoredGistVersion) return false;
  if (Date.now() > bootHoldUntil) return false;
  const headers = getGistHeaders();
  const listRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(activeGistId)}/commits?per_page=1`, { headers });
  if (!listRes.ok) return false;
  const list = await listRes.json();
  const latest = String((Array.isArray(list) && list[0]?.version) || '');
  if (!latest || latest === restoredGistVersion || ownGistVersions.has(latest)) return false;
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(activeGistId)}`, { headers });
  if (!res.ok) return false;
  const gist = await res.json();
  const version = String(gist?.history?.[0]?.version || latest);
  const raw = await readGistFileContent(gist?.files?.[GIST_ENC_FILENAME], headers);
  const data = raw ? decryptBackupPayload(raw) : null;
  if (!data || !data.settings || !Array.isArray(data.agents) || !Array.isArray(data.missions)) return false;
  // 반영 전에 예약돼 있던 백업 업로드는 버림 (병합 결과로 다시 올림)
  if (gistSyncTimer) {
    clearTimeout(gistSyncTimer);
    gistSyncTimer = null;
  }
  pendingGistSerialized = null;
  // 덮어쓰지 않고 3자 병합: 부팅 뒤 이 서버에서 바뀐 것(결재·취소 등)은 살리고, 나머지는 옛 서버의 마지막 상태를 반영
  // (12/1: 부팅 직후 4~5분 사이에 한 외주 취소가 옛 서버 백업으로 통째로 덮여 사라진 사고 대응)
  const holder = dbCache;
  let mine = holder;
  if (!mine && fs.existsSync(DB_PATH)) {
    try {
      mine = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    } catch {
      mine = null;
    }
  }
  let base = null;
  try {
    base = bootBaseSnapshot ? JSON.parse(bootBaseSnapshot) : null;
  } catch {
    base = null;
  }
  const merged = mine && base ? mergeBootReconcile(base, mine, data) : data;
  fs.writeFileSync(DB_PATH, JSON.stringify(merged), 'utf8');
  dbCache = null;
  const fresh = loadDb();
  // 요청 처리 중에 이미 이 객체를 들고 있는 코드도 병합 결과를 보도록 같은 객체에 덮어씀
  if (holder && holder !== fresh) {
    for (const k of Object.keys(holder)) if (!(k in fresh)) delete holder[k];
    Object.assign(holder, fresh);
    dbCache = holder;
  }
  bootBaseSnapshot = JSON.stringify(data); // 다음 비교 기준 = 이번에 받은 옛 서버 상태
  restoredGistVersion = version;
  lastGistSyncedHash = '';
  if (mine && base) scheduleGistBackup(JSON.stringify(dbCache || fresh), Math.max(1000, bootHoldUntil - Date.now() + 500));
  cloudBackupState.reconciledAt = new Date().toISOString();
  console.log(`🔁 배포 겹침 보호: 옛 서버의 마지막 백업(${version.slice(0, 7)})을 다시 반영했습니다.`);
  return true;
}

export function recordAgentHeartbeat(db, agentId, action = 'ping') {
  if (!agentId) return;
  if (!db.agentConnections || typeof db.agentConnections !== 'object') {
    db.agentConnections = {};
  }
  db.agentConnections[agentId] = {
    lastSeenAt: new Date().toISOString(),
    lastAction: action
  };
}

export function appendLog(db, actor, message, level = 'info') {
  db.logs.unshift({
    id: uid('log'),
    timestamp: new Date().toISOString(),
    actor,
    level,
    message
  });
  if (db.logs.length > 100) {
    db.logs = db.logs.slice(0, 100);
  }
}

export function appendMessage(db, msg) {
  if (!Array.isArray(db.messages)) db.messages = [];
  const entry = {
    id: uid('msg'),
    timestamp: new Date().toISOString(),
    targetAgentId: null,
    statusText: '대화 중',
    type: 'reply',
    ...msg
  };
  db.messages.push(entry);
  if (db.messages.length > 160) {
    db.messages = db.messages.slice(-160);
  }
  return entry;
}

const SLIM_AFTER_MS = 3 * 24 * 3600 * 1000;
/** 한국 시간 오늘 0시 (ms) */
export function kstDayStartMs(now = Date.now()) {
  const KST = 9 * 3600 * 1000;
  return Math.floor((now + KST) / 86400000) * 86400000 - KST;
}
const SLIM_PREVIEW = 300;
function slimText(v) {
  return typeof v === 'string' && v.length > SLIM_PREVIEW ? `${v.slice(0, SLIM_PREVIEW)}…` : v;
}
function isOldItem(x, now) {
  const t = Date.parse(x?.updatedAt || x?.decidedAt || x?.completedAt || x?.createdAt || '');
  return Number.isFinite(t) && now - t > SLIM_AFTER_MS;
}
// 12/3 대역폭: 화면 목록용 '가벼운 항목' — 상태와 무관하게 긴 본문은 300자 미리보기만 (_slim=true).
// 서랍·결재 상세·결과 보기처럼 실제로 열 때 /api/items/:kind/:id 로 전문을 받음 (app.js fullOf/loadFullItems).
function liteObj(o, keys = null) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { v: o, cut: false };
  let cut = false;
  const out = { ...o };
  for (const k of keys || Object.keys(out)) {
    const s = slimText(out[k]);
    if (s !== out[k]) {
      out[k] = s;
      cut = true;
    }
  }
  return { v: out, cut };
}
const LITE_DROP = {
  tasks: ['leadNotes', 'review', 'previousOutput', 'recheckOutput'],
  outsourcing: ['history'],
  approvals: ['codeTeamContext', 'diffSummary'],
  missions: []
};
export function liteItemForList(kind, item) {
  if (!item || typeof item !== 'object') return item;
  let cut = false;
  let out;
  if (kind === 'missions') {
    out = { ...item };
    if (typeof out.finalReport === 'string' && out.finalReport.length > SLIM_PREVIEW) {
      out.finalReport = slimText(out.finalReport);
      cut = true;
    }
    if (Array.isArray(out.phaseHistory)) {
      out.phaseHistory = out.phaseHistory.map((h) => {
        const r = liteObj(h, ['report']);
        if (r.cut) cut = true;
        return r.v;
      });
    }
    if (Array.isArray(out.deliverables)) {
      out.deliverables = out.deliverables.map((d) => {
        const r = liteObj(d);
        if (r.cut) cut = true;
        return r.v;
      });
    }
  } else {
    const top = liteObj(item);
    out = top.v;
    cut = top.cut;
    for (const k of LITE_DROP[kind] || []) {
      if (k in out) {
        delete out[k];
        cut = true;
      }
    }
    for (const k of kind === 'outsourcing' ? ['result'] : kind === 'approvals' ? ['consult'] : []) {
      if (out[k] && typeof out[k] === 'object') {
        const r = liteObj(out[k]);
        out[k] = r.v;
        if (r.cut) cut = true;
      }
    }
  }
  if (cut) out._slim = true;
  return out;
}

// 12/3 대역폭: 끝난 지 7일 넘은 항목의 재실행용 원문(지시서·이전 결과·PR 맥락)은 서버 데이터에서도 비움 → 백업 크기 축소.
// 결과물 본문(output·result.document·summary)은 그대로 둠. 반려(rejected)는 다시 맡길 수 있어 건드리지 않음.
const PRUNE_AFTER_MS = 7 * 24 * 3600 * 1000;
export function pruneStaleHeavyFields(db, now = Date.now()) {
  if (!db || typeof db !== 'object') return 0;
  const old = (x) => {
    const t = Date.parse(x?.updatedAt || x?.decidedAt || x?.completedAt || x?.createdAt || '');
    return Number.isFinite(t) && now - t > PRUNE_AFTER_MS;
  };
  let n = 0;
  const TASK_DONE = new Set(['completed', 'cancelled', 'failed']);
  for (const t of Array.isArray(db.tasks) ? db.tasks : []) {
    if (!t || !TASK_DONE.has(t.status) || !old(t)) continue;
    for (const k of ['dispatchPrompt', 'previousOutput', 'recheckOutput']) {
      if (t[k]) {
        delete t[k];
        n += 1;
      }
    }
  }
  for (const a of Array.isArray(db.approvals) ? db.approvals : []) {
    if (!a || a.status === 'pending' || !old(a)) continue;
    for (const k of ['codeTeamContext', 'diffSummary']) {
      if (a[k]) {
        delete a[k];
        n += 1;
      }
    }
  }
  for (const o of Array.isArray(db.outsourcing) ? db.outsourcing : []) {
    if (!o || ['open', 'claimed', 'needs_ceo'].includes(o.status) || !old(o)) continue;
    if (o.context) {
      delete o.context;
      n += 1;
    }
  }
  return n;
}

export function slimOldItemsForClient(clone, now = Date.now()) {
  const TASK_DONE = new Set(['completed', 'rejected', 'cancelled', 'failed']);
  for (const t of Array.isArray(clone.tasks) ? clone.tasks : []) {
    if (!t || !TASK_DONE.has(t.status) || !isOldItem(t, now)) continue;
    let cut = false;
    for (const k of ['output', 'dispatchPrompt', 'description', 'leadBrief']) {
      const s = slimText(t[k]);
      if (s !== t[k]) {
        t[k] = s;
        cut = true;
      }
    }
    if (t.review && typeof t.review === 'object') {
      for (const k of ['refinedReport', 'executiveSummary']) {
        const s = slimText(t.review[k]);
        if (s !== t.review[k]) {
          t.review[k] = s;
          cut = true;
        }
      }
    }
    if (cut) t._slim = true;
  }
  const OUT_LIVE = new Set(['open', 'claimed', 'need_ceo', 'review_pending']);
  for (const o of Array.isArray(clone.outsourcing) ? clone.outsourcing : []) {
    if (!o || OUT_LIVE.has(o.status) || !isOldItem(o, now)) continue;
    let cut = false;
    for (const k of ['goal', 'context', 'deliverable']) {
      const s = slimText(o[k]);
      if (s !== o[k]) {
        o[k] = s;
        cut = true;
      }
    }
    if (o.result && typeof o.result === 'object') {
      for (const k of ['document', 'summary']) {
        const s = slimText(o.result[k]);
        if (s !== o.result[k]) {
          o.result[k] = s;
          cut = true;
        }
      }
    }
    if (cut) o._slim = true;
  }
  for (const a of Array.isArray(clone.approvals) ? clone.approvals : []) {
    if (!a || a.status === 'pending' || !isOldItem(a, now)) continue;
    let cut = false;
    for (const k of ['summary', 'leadBrief', 'diffSummary']) {
      const s = slimText(a[k]);
      if (s !== a[k]) {
        a[k] = s;
        cut = true;
      }
    }
    if (a.consult && typeof a.consult === 'object') {
      const s = slimText(a.consult.document);
      if (s !== a.consult.document) {
        a.consult.document = s;
        cut = true;
      }
    }
    if (cut) a._slim = true;
  }
  return clone;
}

export function sanitizeStateForClient(db) {
  const clone = structuredClone(db);
  const providers = clone.settings?.providers || {};
  for (const key of Object.keys(providers)) {
    const rawKey = providers[key].apiKey || '';
    providers[key].hasApiKey = rawKey.length > 0;
    providers[key].apiKeyPreview = rawKey
      ? `${rawKey.slice(0, 4)}••••${rawKey.slice(-4)}`
      : '';
    delete providers[key].apiKey;
  }
  if (clone.settings?.telegram) {
    const rawTg = clone.settings.telegram.botToken || '';
    clone.settings.telegram.hasBotToken = rawTg.length > 0;
    clone.settings.telegram.botTokenPreview = rawTg ? `${rawTg.slice(0, 6)}••••${rawTg.slice(-4)}` : '';
    delete clone.settings.telegram.botToken;
  }
  if (clone.settings?.webPush) {
    clone.settings.webPush = {
      publicKey: clone.settings.webPush.publicKey || '',
      enabled: Boolean(clone.settings.webPush.publicKey)
    };
  }
  // 팀장 업무함은 요약만 (판단 자료 원문은 화면에 보내지 않음)
  clone.leadJobs = (Array.isArray(clone.leadJobs) ? clone.leadJobs : []).slice(0, 40).map((j) => ({ id: j.id, purpose: j.purpose, worker: j.worker, status: j.status, claimedBy: j.claimedBy || '', createdAt: j.createdAt, doneAt: j.doneAt || null }));
  // 대역폭 계측 원본은 화면에 안 보냄 (GET /api/ops/bandwidth로 조회)
  delete clone.opsBandwidth;
  // 12/3 대역폭: 화면(app.js)이 읽지 않는 구역·필드는 보내지 않음 (회고는 /api/system-audits, 대표님 할 일은 /api/ceo-inbox, 사용량은 subscriptionUsage로 집계)
  delete clone.systemAudits;
  delete clone.subscriptionSnapshots;
  delete clone.aiQuota;
  delete clone.ceoInbox;
  for (const t of Array.isArray(clone.tasks) ? clone.tasks : []) {
    if (!t || typeof t !== 'object') continue;
    delete t.previousOutput;
    delete t.recheckOutput;
    delete t.review;
  }
  for (const a of Array.isArray(clone.approvals) ? clone.approvals : []) {
    if (!a || typeof a !== 'object') continue;
    delete a.codeTeamContext;
    delete a.diffSummary;
  }
  // 쇼츠 채널 통계 원본(일별)은 화면에 안 보냄: 진행률(shorts.goal)만 사용
  if (clone.shorts && typeof clone.shorts === 'object') delete clone.shorts.stats;
  clone.pushSubscribedCount = Array.isArray(clone.pushSubscriptions) ? clone.pushSubscriptions.length : 0;
  delete clone.pushSubscriptions;
  clone.cloudBackup = getCloudPersistenceStatus();
  // 대역폭 절약(12/1): 3일 지난 끝난 업무·협업·결재는 긴 본문을 300자 미리보기로 줄여 보냄 (_slim=true).
  // 화면에서 그 항목을 열 때 /api/items/:kind/:id 로 전문을 따로 받음. 서버 데이터·백업은 그대로.
  // 12/3: 기준 시각을 '지금'이 아니라 한국 시간 자정으로 고정 (항목이 하나씩 72시간을 넘을 때마다 구역 해시가 깨져 전체가 다시 내려가던 문제)
  slimOldItemsForClient(clone, kstDayStartMs());
  // 좌측 메뉴 하단 AI 사용량 위젯 (Aside·Claude / AGY / Gemini 앱)
  try {
    clone.subscriptionUsage = computeSubscriptionUsage(db);
  } catch (err) {
    clone.subscriptionUsage = { workers: [], error: String(err?.message || err).slice(0, 200) };
  }
  return clone;
}
