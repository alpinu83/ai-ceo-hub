// hub/shorts.js: 유튜브 쇼츠 자동 제작 연결 (뉴스 후보 → 대표님 선택 → 대본 결재 → 자동 제작기 → 비공개 업로드 보고)
// 영상 제작·업로드는 GitHub 저장소 alpinu83/shorts-factory(GitHub Actions)가 하고, 이 서버와는 전용 토큰(SHORTS_HOOK_TOKEN)으로만 주고받음.
import { appendLog, flushCloudBackup, loadDb, saveDb, uid } from '../store.js';
import { sendTelegramText } from '../telegram.js';
import { buildDispatchPrompt } from '../orchestrator.js';
import { getGithubRepoConfig } from '../it-devops.js';
import { autoStartLiveMissionTasks, leadSay } from './missions.js';
import { botConnected, isAgentExhausted } from '../lead-engine.js';
import { DEV_TEAM, dispatchDevTeamTask } from './dev-policy.js';

export const SHORTS_FACTORY_REPO = 'alpinu83/shorts-factory';
const MAX_CANDIDATES = 60;
const JOB_LEASE_MS = 60 * 60 * 1000;

export function shortsHookToken() {
  return String(process.env.SHORTS_HOOK_TOKEN || '').trim();
}

export function ensureShorts(db) {
  db.shorts = db.shorts && typeof db.shorts === 'object' ? db.shorts : {};
  db.shorts.candidates = Array.isArray(db.shorts.candidates) ? db.shorts.candidates : [];
  db.shorts.jobs = Array.isArray(db.shorts.jobs) ? db.shorts.jobs : [];
  const cutoff = Date.now() - 48 * 3600000;
  for (const c of db.shorts.candidates) {
    newsFirst(c);
    // 최근 1~2일 기사만 후보로 (지난 뉴스는 자동으로 빠짐)
    const at = Date.parse(c.publishedAt || '') || Date.parse(c.createdAt || '') || 0;
    if (c.status === 'new' && at && at < cutoff) c.status = 'expired';
  }
  return db.shorts;
}

const isYoutubeUrl = (u = '') => /(?:youtube\.com|youtu\.be)\//i.test(String(u));
/**
 * 다른 채널 영상은 쓰지 않음: 유튜브 인기 영상은 "화제도" 신호로만 남기고,
 * 후보의 제목·링크·출처는 같은 이슈를 다룬 언론 기사로 바꿈. 기사가 없으면 후보에서 뺌.
 */
export function newsFirst(c) {
  if (!c || c.newsFirst) return c;
  c.newsFirst = true;
  if (c.kind !== 'youtube' && !isYoutubeUrl(c.url)) return c;
  const article = (c.related || []).find((x) => x?.url && !isYoutubeUrl(x.url));
  c.signal = { youtubeViews: c.views || null, channel: c.source || '', videoTitle: c.title, videoUrl: c.url };
  if (!article) {
    if (c.status === 'new') c.status = 'dropped';
    c.dropReason = '같은 이슈를 다룬 언론 기사를 찾지 못함 (유튜브 영상만으로는 후보로 쓰지 않음)';
    return c;
  }
  c.title = clip(String(article.title || '').replace(/\s*-\s*[^-]{1,30}$/, ''), 160) || c.title;
  c.url = article.url;
  c.source = article.source || '언론 기사';
  c.related = (c.related || []).filter((x) => x !== article && !isYoutubeUrl(x?.url));
  return c;
}

/** 쇼츠 프로젝트: 설정에 지정된 것, 없으면 이름에 "쇼츠"가 들어간 진행 중 프로젝트 */
export function findShortsMission(db) {
  const id = db.settings?.shorts?.missionId;
  return (
    (id && db.missions.find((m) => m.id === id)) ||
    db.missions.find((m) => m.mode === 'project' && /쇼츠|shorts/i.test(m.title) && m.status !== 'completed') ||
    // 단발 모드로 바꿔도(팀장 자동 진행 끔) 쇼츠 자동 운영(후보 선택·대본·제작)은 계속 돌도록 이름으로도 찾음
    db.missions.find((m) => /쇼츠|shorts/i.test(m.title) && m.status !== 'completed') ||
    null
  );
}

const normTitle = (s = '') => String(s).replace(/\s*-\s*[^-]{1,30}$/, '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase().slice(0, 60);
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 제작기가 직접 그리는 도표 장면(막대 bar · 발언 비교 compare · 일정 timeline). 형식이 틀리면 버림(카드로 대체) */
export function cleanShortsVisual(v) {
  if (!v || typeof v !== 'object') return null;
  const type = String(v.type || '').toLowerCase();
  if (type === 'bar') {
    const items = (Array.isArray(v.items) ? v.items : [])
      .map((i) => ({ label: clip(i?.label, 12), value: clip(i?.value ?? '', 16), ...(clip(i?.text, 12) ? { text: clip(i.text, 12) } : {}), ...(i?.hi ? { hi: true } : {}) }))
      .filter((i) => i.label && /\d/.test(i.value))
      .slice(0, 4);
    return items.length >= 2 ? { type, ...(clip(v.title, 20) ? { title: clip(v.title, 20) } : {}), items } : null;
  }
  if (type === 'compare') {
    const side = (s) => (s && typeof s === 'object' && clip(s.say, 60) ? { who: clip(s.who, 12), say: clip(s.say, 60), ...(clip(s.when, 14) ? { when: clip(s.when, 14) } : {}) } : null);
    const left = side(v.left);
    const right = side(v.right);
    return left && right ? { type, left, right } : null;
  }
  if (type === 'timeline') {
    const steps = (Array.isArray(v.steps) ? v.steps : [])
      .map((s) => ({ when: clip(s?.when, 12), what: clip(s?.what, 20), ...(s?.hi ? { hi: true } : {}) }))
      .filter((s) => s.what)
      .slice(0, 4);
    return steps.length >= 2 ? { type, steps } : null;
  }
  return null;
}

const VISUAL_HINT = { numbers: '막대 비교(bar)', quotes: '발언 비교(compare)', issue: '일정(timeline) 또는 막대 비교(bar)', qa: '막대 비교(bar) 또는 일정(timeline)' };

/**
 * 대표님 성향(국민의힘 지지·우파): 여당(민주당)·정부·대통령을 비판적으로 다룰 수 있는 이슈를 앞에 둠.
 * 순서만 올리고 다른 후보를 빼지는 않음. 실제 비판 논리는 대본 단계에서 기사 근거로만.
 */
const CRITIQUE_RE = /(민주당|더불어민주|여당|정부|대통령|청와대|이재명|李|국무총리|장관|탄핵|특검|국정조사|예산|부동산|집값|전월세|세금)/;
export function critiqueAngle(c) {
  return CRITIQUE_RE.test(`${c?.title || ''} ${c?.summary || ''}`);
}
const rankScore = (c) => Number(c.score || 0) * (critiqueAngle(c) ? 1.3 : 1);

/** 자동 제작기가 모아 온 뉴스 후보 저장 (같은 제목은 합치고 최신 60개만 유지) */
export function ingestCandidates(db, items = [], batchLabel = '') {
  const sh = ensureShorts(db);
  const now = new Date().toISOString();
  const added = [];
  for (const raw of Array.isArray(items) ? items.slice(0, 30) : []) {
    const title = clip(raw?.title, 160);
    if (!title) continue;
    const key = normTitle(title);
    const existing = [...added, ...sh.candidates].find((c) => normTitle(c.title) === key);
    if (existing) {
      existing.views = Math.max(Number(existing.views || 0), Number(raw.views || 0)) || existing.views;
      existing.seenAt = now;
      // 이번 수집에도 다시 올라온 기사: 지난번에 빠졌던 후보면 되살리고 최신 관심도로 갱신해 맨 위로
      if (['dropped', 'expired', 'superseded'].includes(existing.status) && raw.kind !== 'youtube') {
        Object.assign(existing, { status: 'new', url: clip(raw.url, 500) || existing.url, source: clip(raw.source, 80) || existing.source, coverage: Number(raw.coverage || 0) || existing.coverage, trends: raw.trends?.volume ? { query: clip(raw.trends.query, 60), volume: Number(raw.trends.volume) || 0 } : existing.trends, signal: raw.signal?.youtubeViews ? { youtubeViews: Number(raw.signal.youtubeViews) || 0 } : existing.signal, score: Number(raw.score || 0) || existing.score, publishedAt: clip(raw.publishedAt, 40) || existing.publishedAt, batch: clip(batchLabel, 40) });
        delete existing.dropReason;
      }
      if (existing.status === 'new' && !added.includes(existing)) added.push(existing);
      continue;
    }
    const cand = {
      id: uid('nc'),
      title,
      summary: clip(raw.summary, 300),
      url: clip(raw.url, 500),
      source: clip(raw.source, 80),
      kind: raw.kind === 'youtube' ? 'youtube' : 'news',
      views: Number(raw.views || 0) || null,
      coverage: Number(raw.coverage || 0) || null,
      related: (Array.isArray(raw.related) ? raw.related : []).slice(0, 5).map((r) => ({ title: clip(r?.title, 160), url: clip(r?.url, 500), source: clip(r?.source, 80) })),
      trends: raw.trends && raw.trends.volume ? { query: clip(raw.trends.query, 60), volume: Number(raw.trends.volume) || 0 } : null,
      signal: raw.signal && raw.signal.youtubeViews ? { youtubeViews: Number(raw.signal.youtubeViews) || 0 } : null,
      score: Number(raw.score || 0) || null,
      publishedAt: clip(raw.publishedAt, 40),
      batch: clip(batchLabel, 40),
      status: 'new',
      createdAt: now,
      seenAt: now
    };
    newsFirst(cand);
    if (cand.status === 'new') added.push(cand);
  }
  // 제작기가 보낸 순서(관심도 순)를 그대로 맨 위에, 이전 묶음의 고르지 않은 후보는 "지난 후보"로 내림
  if (added.length) {
    for (const c of sh.candidates) if (c.status === 'new' && !added.includes(c)) c.status = 'superseded';
  }
  for (const c of added) c.critique = critiqueAngle(c);
  added.sort((a, b) => rankScore(b) - rankScore(a));
  sh.candidates = [...added, ...sh.candidates.filter((c) => !added.includes(c))].slice(0, MAX_CANDIDATES);
  sh.lastCollectedAt = now;
  return added;
}

const fmtViews = (v) => (v ? (v >= 10000 ? `${(v / 10000).toFixed(1)}만회` : `${v}회`) : '');

/** 텔레그램으로 후보 목록 + 선택 버튼 */
export async function notifyCandidates(db, cands = []) {
  const tg = db.settings?.telegram || {};
  if (!tg.botToken || !tg.chatId || !cands.length) return { ok: false };
  const top = cands.slice(0, 8);
  const lines = [
    `<b>쇼츠 후보: 최근 1~2일 국내 정치 기사 ${top.length}건</b> (관심도 순)`,
    '만들 이슈를 고르면 팀이 출처 확인된 대본을 써서 결재로 올립니다. 🎯 = 여당·정부 비판 소재',
    '',
    ...top.map((c, i) => `${i + 1}. ${c.critique || critiqueAngle(c) ? '🎯 ' : ''}${esc(clip(c.title, 70))}${c.coverage ? ` · 보도 ${c.coverage}곳` : ''}${c.trends?.volume ? ` · 검색 ${fmtViews(c.trends.volume).replace('회', '')}+` : ''}${c.signal?.youtubeViews ? ` · 화제 👁 ${fmtViews(c.signal.youtubeViews)}` : ''}${c.source ? ` · ${esc(c.source)}` : ''}`)
  ];
  const keyboard = top.map((c, i) => [{ text: `🎬 ${i + 1}. ${clip(c.title, 28)}`, callback_data: `sh:pick:${c.id}` }]);
  try {
    await sendTelegramText(tg.botToken, tg.chatId, lines.join('\n'), { inline_keyboard: keyboard });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** 대본 담당: 접속 중인 봇(Cue·피클·Muse) 중 할 일이 적은 쪽 → 한도 남은 API 팀원 → 개발팀 Aside */
export function pickWriter(db) {
  const open = (id) => (db.tasks || []).filter((t) => t.assigneeId === id && !['completed', 'rejected'].includes(t.status)).length;
  const bots = ['agent_cue', 'agent_pickle', 'agent_muse'].filter((id) => botConnected(db, id, 6)).sort((a, b) => open(a) - open(b));
  if (bots.length) return db.agents.find((a) => a.id === bots[0]);
  const prefer = ['agent_gemma', 'agent_groq', 'agent_deepseek', 'agent_qwen'];
  for (const id of prefer) {
    const a = db.agents.find((x) => x.id === id && x.active);
    if (a && !isAgentExhausted(a, db.settings)) return a;
  }
  const api = db.agents.find((a) => a.active && ['groq', 'openrouter', 'gemini'].includes(a.provider) && !isAgentExhausted(a, db.settings));
  if (api) return api;
  return db.agents.find((a) => a.id === 'agent_aside' && a.active) || null;
}

// ── 팀장 자동화: 형식 순환 · 대표님 관점(구국열사의 시각) · 전문가 흉내 금지 ──
// "같은 틀 반복"(유튜브 수익화 제한 사유)으로 보이지 않도록 팀장이 영상마다 형식을 바꿔 맡기고,
// 대표님 관점 한 줄을 의견으로 표시해 넣게 함.
export const SHORTS_FORMATS = [
  { id: 'issue', name: '오늘의 쟁점', guide: '① 첫 장면은 질문형 훅: 모순·숫자로 3초 안에 궁금하게(예: "판결은 이유가 아니라면서, 왜 하필 판결 다음 날?") ② 사실: 누가·언제·무엇을, 숫자로 ③ 상대측(여당·정부) 설명을 한 줄로 공정하게 소개 ④ 그 설명과 맞지 않는 사실·본인 발언으로 모순 짚기 ⑤ 구국열사의 시각(view 장면) ⑥ 마지막 장면은 시청자에게 묻는 질문형 마무리.' },
  { id: 'numbers', name: '숫자로 보는 뉴스', guide: '① 훅: "숫자 세 개로 보는 ○○"처럼 시작 ② 숫자 1·2·3을 장면마다 하나씩, 그 숫자를 card.big에 크게 넣고 뜻을 한 문장으로 ③ 상대측(여당·정부) 설명을 한 줄로 소개 ④ 숫자끼리 맞지 않는 점·빠진 숫자 짚기 ⑤ 구국열사의 시각(view 장면) ⑥ 질문형 마무리. 숫자는 기사에 나온 것만 쓰고 계산해서 만든 숫자는 "계산하면"이라고 밝힐 것.' },
  { id: 'quotes', name: '발언 비교', guide: '① 훅: "그때는 이렇게 말했는데, 지금은?" ② 과거 발언(언제·어디서 한 말인지 밝힘) ③ 지금 발언(언제인지 밝힘) ④ 무엇이 달라졌는지 사실로만 비교, 상대측 해명이 있으면 한 줄 소개 ⑤ 구국열사의 시각(view 장면) ⑥ 질문형 마무리. 발언은 기사에 직접 인용된 것만, 시점이 확인되지 않으면 쓰지 말 것.' },
  { id: 'qa', name: '3문 3답', guide: '① 훅: "○○, 세 가지만 물어봅니다" ② 질문 1과 답 ③ 질문 2와 답 ④ 질문 3과 답(여기서 상대측 설명을 소개하고 맞지 않는 점 짚기) ⑤ 구국열사의 시각(view 장면) ⑥ 질문형 마무리. 질문은 card.big에 짧게(예: "재원은?").' }
];

export const DEFAULT_CEO_VIEW = '국민의힘 지지·우파 시각. 여당(민주당)·정부 정책을 법치, 재정 건전성, 시장경제, 안보 관점에서 비판적으로 본다. 감정적인 비난보다 "앞뒤가 맞는가, 비용은 누가 내는가, 원칙이 일관된가"를 묻는다.';
export function ceoViewProfile(db) {
  return clip(db?.settings?.shorts?.ceoView, 400) || DEFAULT_CEO_VIEW;
}

/** 팀장이 이번 영상 형식을 고름: 이슈에 맞는 형식 우선, 최근 2편과 같은 형식은 피하고, 최근 8편 중 덜 쓴 형식으로 */
export function chooseShortsFormat(db, cand = {}) {
  const recent = (db.tasks || [])
    .filter((t) => t.shorts?.format && t.shorts.kind !== 'weekly')
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map((t) => t.shorts.format);
  const last2 = recent.slice(0, 2);
  const count = (id) => recent.slice(0, 8).filter((x) => x === id).length;
  const text = `${cand.title || ''} ${cand.summary || ''}`;
  const fits = [];
  if (/\d/.test(text) && /(조|억|만|%|퍼센트|명|건|배|원|위)/.test(text)) fits.push('numbers');
  if (/(발언|말했|밝혔|주장|번복|해명|입장|["“‘])/.test(text)) fits.push('quotes');
  fits.push('issue', 'qa');
  const pool = SHORTS_FORMATS.map((f) => f.id).filter((id) => !last2.includes(id));
  const least = Math.min(...pool.map(count));
  const id = fits.find((x) => pool.includes(x) && count(x) <= least + 1) || [...pool].sort((a, b) => count(a) - count(b))[0] || 'issue';
  return SHORTS_FORMATS.find((f) => f.id === id) || SHORTS_FORMATS[0];
}

export function buildScriptFormat(format = SHORTS_FORMATS[0], viewProfile = DEFAULT_CEO_VIEW) {
  return [
  '1. 먼저 대표님이 결재 본문에서 바로 읽을 수 있도록 한국어 마크다운으로 대본 본문을 작성하세요(영상 제목, 형식, 예상 낭독 시간, 장면 1~N 자막·내레이션, 구국열사의 시각, 출처 기사 URL, 해시태그).',
  '2. 그 다음 결과물 맨 끝에 아래 형식의 JSON 코드 블록(줄바꿈 포함)을 반드시 넣으세요(자동 제작기가 이 블록만 읽습니다).',
  '```json',
  `{"title":"영상 제목(질문형 권장, 25자 이내, #Shorts 제외)","format":"${format.id}","title_lines":["화면 위 제목 1줄(15자 이내)","2줄(15자 이내)"],"scenes":[{"text":"내레이션 한두 문장","subs":["한 화면에 보일 자막\\n두 번째 줄","다음 화면 자막"],"keywords":"seoul apartment, apartment complex","card":{"big":"핵심 숫자·말(8자 이내)","small":"보조 설명(14자 이내, 생략 가능)"}},{"text":"구국열사의 시각으로 보면, ~","view":true,"keywords":"seoul night, city lights"}],"view":"구국열사의 시각 한 줄(위 view 장면 text와 같게)","argument":{"claim":"이 영상의 주장 한 문장","reasons":["근거 1(기사 사실·숫자·본인 발언)","근거 2"],"rebuttal":"상대측 설명 한 줄 → 그 설명이 맞지 않는 이유 한 줄"},"sources":["확인한 언론사 기사 URL"],"hashtags":["#정치","#뉴스"]}`,
  '```',
  `[형식] 이번 영상 형식은 "${format.name}"입니다(팀장 지정, format 값 "${format.id}" 그대로). 장면 5~6개, 대사(text) 합계 150~220자(약 30초). 길면 끝까지 보지 않고 넘깁니다(12/1 실측: 52초 영상은 40~55%가 바로 넘김).`,
  '[30초 전략] ① 첫 장면에 반드시 card(질문·숫자)를 넣어 첫 화면부터 궁금하게(예: "91/110", "같은 날", "누구 말?") ② 마지막 장면 문장이 첫 장면 문장으로 자연스럽게 이어지게(반복 재생 유도). 예: 마지막 "판사들이 내놓은 답은?" → 첫 장면 "110명 중 91명이 답했습니다." ③ 장면 하나에 사실 하나.',
  `- 구성: ${format.guide}`,
  '[논리 설계] 12/3 대표님: 인용·사실을 늘어놓기만 하고 해석과 논리 전개가 약함. 쓰기 전에 ① 주장 한 문장(시청자에게 남길 결론) ② 근거 2개(기사로 확인한 사실·숫자·당사자 본인 발언) ③ 상대측이 내세우는 이유 한 줄과 그 이유가 왜 맞지 않는지를 먼저 정하고, 마크다운 본문 맨 앞 "논리 설계" 항목과 JSON "argument"에 적으세요.',
  '- 장면은 나열이 아니라 하나로 이어지는 논증: 쟁점(무엇이 문제인가) → 상대측 설명 → 그런데(근거 1) → 게다가(근거 2) → 그래서(주장). "그런데·게다가·그래서·결국" 같은 연결어로 앞 장면이 다음 장면의 이유가 되게 쓰고, 장면을 빼면 논리가 끊길 정도로 엮을 것.',
  '- 인용은 처음 나올 때 소속·직함을 붙이고(예: "민주당 한병도 의원은"), 바로 그 장면이나 다음 장면에서 그 말이 주장에 무슨 의미인지(무엇과 모순되는지, 무엇을 빼먹었는지) 풀 것. 인용만 이어 붙이지 말 것.',
  '- 정치적 해석: 이 뉴스가 누구에게 유리·불리한지, 어떤 원칙(법치·재정·책임·일관성)과 부딪히는지, 시청자 생활(세금·예산·물가·안보)에 무엇이 걸렸는지 중 하나를 골라 근거와 함께 분명히 짚을 것.',
  '- 사실 장면은 사실만, 해석은 "그래서/결국" 장면과 구국열사의 시각 장면에서. 해석은 질문으로 흐리지 말고 근거를 붙여 "~라고 봅니다"처럼 분명하게. 질문형은 첫 장면 훅과 마지막 장면만.',
  `[구국열사의 시각] 영상마다 대표님 관점 한 줄을 반드시 넣으세요. 마지막 질문 장면 바로 앞 장면 하나에 "view": true를 표시하고, text는 "구국열사의 시각으로 보면,"처럼 의견임이 드러나게 40~70자로. 같은 문장을 JSON 최상위 "view"에도 넣으세요.`,
  `- 대표님 관점: ${viewProfile}`,
  '- 이 이슈에만 해당하는 구체적인 한마디로 쓰고, 지난 영상과 같은 문장·같은 결론을 되풀이하지 말 것. 논리 설계의 주장과 같은 방향의 결론을 의견임을 밝혀 분명하게("~라고 봅니다"). "~아닐까요"로 흐리지 말 것.',
  '[목소리] 내레이션은 "구국열사 채널"의 해설입니다. 전문가·교수·기자·변호사·AI 분석가처럼 직함이나 자격이 있는 사람인 척하지 마세요("전문가로서", "제가 취재한 바", "분석관입니다" 금지). 실존 인물의 말투 흉내 금지.',
  '[시각] 대표님 성향(국민의힘 지지·우파)에 맞춰 여당(민주당)·정부에 비판적으로. 단 억지 비판은 금지, 논리로 칠 것:',
  '- 비판 근거는 기사로 확인한 사실, 당사자 본인 발언, 출처가 밝혀진 발언(국민의힘·법조계 등)만.',
  '- 동기·의도를 단정하지 말 것: "일부러 뺐다"(X) → "이름을 올리지 않았다"(O). "판결이 싫어서 탄핵"(X) → 시점·발언의 모순을 사실로 보여주기(O).',
  '- 상대측 설명을 먼저 소개하고 반박해야 반박당하지 않음. 다른 시점의 발언은 시점을 밝히거나 빼기.',
  '- 비속어·조롱·인신공격 금지. 해석은 근거를 붙인 의견으로("~라고 봅니다"), 동기·의도 단정은 여전히 금지.',
  '[자막 subs] subs를 이어 붙이면 text와 같은 글자여야 함(띄어쓰기·따옴표 제외). 항목 하나 = 한 화면 자막, 최대 2줄(\\n), 한 줄 13자 이내.',
  '- 숫자와 단위(20조 8천억원), 이름과 직함, 꾸밈말과 꾸밈받는 말은 끊지 말 것. "했습니다."처럼 서술어만 한 화면에 따로 남기지 말 것.',
  '[카드 card] 핵심 숫자·질문을 화면 가운데 크게(장면의 절반 정도에만). big 8자 이내. 예: "152명 서명", "왜 다음 날?", "재원은?"',
  '[배경 keywords] 영어 검색어 2개를 쉼표로(앞=구체적, 뒤=대체). 잘 나오는 예: korean flag, gwanghwamun, seoul city hall, namsan tower, seoul aerial, seoul night, seoul traffic, seoul apartment, apartment complex, han river, courthouse, gavel, hourglass, calendar, coins, crowd.',
  '- 실존 인물 이름·직함을 card나 자막에 보여주는 장면에는 사람이 나오지 않는 건물·풍경 검색어(courthouse, gwanghwamun, korean flag 등)를 쓸 것. 사람 얼굴 배경 + 정치인 이름 = 그 사람으로 오해됨.',
  '- wall clock·clock(만화 숫자 타일), piggy bank(외국 지폐)처럼 엉뚱하게 나온 검색어는 피할 것.',
  '- 실존 인물 이름·정당명 금지. parliament(외국 의사당), justice scale·documents·law books(엉뚱한 영상)처럼 안 맞는 단어 금지.',
  '[사실] 사실 문장은 sources 기사로 확인한 내용만. 예고 기사로 과거형 단정 금지. sources는 언론사 원문 URL만(유튜브 링크 금지).',
  '[도표 visual] 영상마다 1~2개 장면에 제작기가 직접 그리는 도표를 넣으세요(배경 영상만 반복되면 단조로움). 도표 장면에는 card를 넣지 말 것. 수치·발언·날짜는 sources 기사에 나온 것만.',
  '- 막대 비교: "visual":{"type":"bar","title":"예산 규모(14자 이내)","items":[{"label":"2025년","value":38,"text":"38조"},{"label":"2026년","value":45,"text":"45조","hi":true}]} (항목 2~4개, value는 숫자, 강조할 항목에 hi)',
  '- 발언 비교: "visual":{"type":"compare","left":{"who":"민주당","say":"기사에 직접 인용된 말 30자 이내","when":"11/28"},"right":{"who":"국민의힘","say":"직접 인용","when":"12/1"}}',
  '- 일정: "visual":{"type":"timeline","steps":[{"when":"12/2","what":"예산안 법정 시한"},{"when":"12/9","what":"정기국회 종료","hi":true}]} (2~4단계, what 14자 이내)',
  `- 이번 형식("${format.name}")에는 ${VISUAL_HINT[format.id] || '막대 비교(bar)'}가 잘 맞습니다.`,
  '[사진 photo] 한국 기관·장소가 나오는 장면 1~2개에 위키미디어 사진 검색어(영어)를 "photo"로 넣으면 실제 사진이 배경에 섞입니다. 예: "National Assembly Proceeding Hall", "Supreme Court of Korea", "Gwanghwamun Square", "Government Complex Seoul", "Yongsan Presidential Office", "Bank of Korea". 건물·장소만(인물 이름 금지).'
  ].join('\n');
}

/** 기본 형식(오늘의 쟁점) 대본 규칙. 형식을 지정할 때는 buildScriptFormat 사용 */
export const SCRIPT_FORMAT = buildScriptFormat(SHORTS_FORMATS[0], DEFAULT_CEO_VIEW);


// ── 쇼츠 자동 운영: 대표님이 단계마다 누르지 않아도 후보 선택 → 대본 → 제작·비공개 업로드까지. 공개만 대표님이 ──
const UPLOAD_LIMIT_RETRY_MS = 3 * 3600000;
/** 유튜브 채널 일일 업로드 한도(uploadLimitExceeded) 오류인지 */
export function isUploadLimitError(err = '') {
  return /uploadLimitExceeded|exceeded the number of videos/i.test(String(err || ''));
}
const kstShortTime = (iso) => new Date(iso).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 자동 운영 설정(settings.shorts.autopilot). 기본 켜짐: 수집마다 2편, 하루 최대 5편, 점검 통과 대본은 결재 없이 제작, 관문 자동 통과 */
export function shortsAutopilot(db) {
  const a = db?.settings?.shorts?.autopilot || {};
  const n = (v, d, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
  return { enabled: a.enabled !== false, perBatch: n(a.perBatch, 2, 0, 5), dailyMax: n(a.dailyMax, 5, 0, 10), autoApproveScript: a.autoApproveScript !== false, autoGate: a.autoGate !== false };
}

/** 자동 운영 중인 쇼츠 프로젝트인지 (관문 결재 자동 통과용) */
export function isShortsAutopilotMission(db, mission) {
  const ap = shortsAutopilot(db);
  if (!ap.enabled || !ap.autoGate || !mission) return false;
  return findShortsMission(db)?.id === mission.id;
}

/** 정기 수집(아침·저녁) 직후 팀장이 관심도 상위 후보를 골라 대본 작업을 만듦 (최근 3일 고른 이슈와 비슷하면 건너뜀) */
export function autoPickCandidates(db, now = Date.now()) {
  const ap = shortsAutopilot(db);
  if (!ap.enabled || !ap.perBatch || !findShortsMission(db)) return [];
  const sh = ensureShorts(db);
  const pickedWithin = (ms) => sh.candidates.filter((c) => c.status === 'picked' && now - (Date.parse(c.pickedAt || '') || 0) < ms);
  const room = Math.min(ap.perBatch, Math.max(0, ap.dailyMax - pickedWithin(24 * 3600000).length));
  const recentKeys = pickedWithin(3 * 24 * 3600000).map((c) => normTitle(c.title).slice(0, 12));
  const out = [];
  for (const c of sh.candidates.filter((x) => x.status === 'new').sort((a, b) => rankScore(b) - rankScore(a))) {
    if (out.length >= room) break;
    const key = normTitle(c.title).slice(0, 12);
    if (recentKeys.includes(key)) continue;
    const res = pickCandidate(db, c.id, { auto: true });
    if (res.ok) {
      out.push(res);
      recentKeys.push(key);
    }
  }
  return out;
}

/** 결재 없이 진행하는 자동 운영 대본이 제작으로 넘어가도 되는지 (안 되면 결재로 돌림) */
export function shortsAutoApproveCheck(task) {
  if (task?.shorts?.kind === 'weekly') return { ok: false, reason: '주간 정리 긴 영상은 대표님 확인' };
  const s = parseShortsScript(task?.output || '');
  if (!s) return { ok: false, reason: '대본에서 제작용 JSON 블록을 읽지 못함' };
  const blocking = (s.lint || []).filter((x) => /출처 기사 URL 없음|30초를 넘김|자격을 가진 사람인 척/.test(x));
  return blocking.length ? { ok: false, reason: blocking.join(' / ') } : { ok: true };
}

/** 자동 선택 알림 */
export async function notifyAutoPicks(db, picks = []) {
  const tg = db.settings?.telegram || {};
  if (!tg.botToken || !tg.chatId || !picks.length) return { ok: false };
  const lines = [
    `<b>쇼츠 자동 운영: 이슈 ${picks.length}건을 팀장이 골랐습니다</b>`,
    ...picks.map((p, i) => `${i + 1}. ${p.candidate.critique ? '🎯 ' : ''}${esc(clip(p.candidate.title, 70))}`),
    '대본 점검을 통과하면 결재 없이 비공개로 올라갑니다. 공개는 스튜디오에서 확인 후 해 주세요.'
  ];
  try {
    await sendTelegramText(tg.botToken, tg.chatId, lines.join('\n'));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** 대표님이 후보를 고르면 대본 작업을 만들어 바로 실행 (결재 필요) */
export function pickCandidate(db, candId, opts = {}) {
  const sh = ensureShorts(db);
  const cand = sh.candidates.find((c) => c.id === candId);
  if (!cand) return { ok: false, error: '후보를 찾을 수 없습니다.' };
  if (cand.status === 'picked') return { ok: false, error: '이미 선택된 후보입니다.', taskId: cand.taskId };
  const mission = findShortsMission(db);
  if (!mission) return { ok: false, error: '"쇼츠" 프로젝트가 없습니다.' };
  const writer = pickWriter(db);
  if (!writer) return { ok: false, error: '대본을 쓸 AI 팀원이 없습니다.' };
  const now = new Date().toISOString();
  const isGoogleNewsRedirect = (u = '') => /news\.google\.com\/(?:rss\/)?articles\//i.test(String(u));
  const rawSources = [
    cand.url ? { source: cand.source || '출처', title: cand.title, url: cand.url } : null,
    ...(cand.related || []).map((r) => (r?.url ? { source: r.source || '관련 기사', title: r.title || '', url: r.url } : null))
  ].filter(Boolean);
  // 언론사 직접 URL을 news.google.com 리다이렉트 URL보다 먼저 배치
  rawSources.sort((a, b) => Number(isGoogleNewsRedirect(a.url)) - Number(isGoogleNewsRedirect(b.url)));
  const hasGoogleRedirect = rawSources.some((s) => isGoogleNewsRedirect(s.url));
  const srcLines = rawSources.map((s) => `- ${s.source}: ${s.title ? `${s.title} ` : ''}${s.url}`);
  const format = chooseShortsFormat(db, cand);
  const task = {
    id: uid('tsk'),
    missionId: mission.id,
    phase: Number(mission.phase) || 1,
    title: `쇼츠 대본: ${clip(cand.title, 60)}`,
    description: [
      `${opts.auto ? '팀장이 관심도 순으로 고른' : '대표님이 고른'} 이슈로 구국열사 채널 쇼츠 대본(약 30초)을 쓰세요. 시각: 대표님 성향(국민의힘 지지·우파)에 맞춰 여당(민주당)·정부에 비판적인 분석형 해설. 단 억지가 아니라 기사 사실과 본인 발언의 모순으로 논리적으로.`,
      `이슈: ${cand.title}${cand.signal?.youtubeViews ? ` (유튜브 화제도: 관련 영상 조회 ${fmtViews(cand.signal.youtubeViews)})` : ''}${cand.summary ? `\n요약: ${cand.summary}` : ''}`,
      '※ 다른 유튜브 채널 영상의 화면·음성·자막·대사·구성은 절대 가져오지 마세요(저작권 신고 = 채널 경고). 화제도 참고만 하고, 사실은 아래 언론 기사로만 확인해 직접 쓰세요.',
      srcLines.length ? `참고 출처:\n${srcLines.join('\n')}` : '참고 출처: 없음 → 확인 가능한 기사만 쓰고 sources에 URL을 넣을 것',
      hasGoogleRedirect ? '※ 참고 URL이 news.google.com 리다이렉트 링크라 봇 브라우저에서 바로 열리지 않으면, 기사 제목과 언론사명으로 네이버 뉴스·언론사 원문 페이지를 직접 검색해 확인한 뒤 실제 언론사 원문 URL을 sources에 넣으세요.' : '',
      '',
      buildScriptFormat(format, ceoViewProfile(db))
    ].filter((line) => line !== undefined).join('\n'),
    assigneeId: writer.id,
    status: writer.connectionMode === 'api' ? 'queued' : 'awaiting_bridge',
    // 대표님이 직접 고른 이슈는 결재로, 자동 운영(팀장이 고른 이슈)은 점검 통과 시 결재 없이 제작
    requiresApproval: !(opts.auto && shortsAutopilot(db).autoApproveScript),
    estimatedCostKRW: 0,
    acceptance: [
      '맨 끝에 title·format·title_lines·scenes(5~6개, 장면마다 text·subs·keywords)·view·sources·hashtags가 들어간 JSON 코드 블록이 있음',
      '대사 합계 150~220자(약 30초), 첫 장면에 card, 마지막 문장이 첫 문장으로 이어짐',
      `팀장이 정한 형식 "${format.name}" 구성을 따름`,
      '마지막 질문 앞에 "구국열사의 시각" 장면(view: true) 하나가 의견임을 밝힌 채 들어감(이 이슈에만 해당하는 내용)',
      '전문가·기자 등 자격을 가진 사람인 척하는 표현이 없음',
      '첫 장면이 질문형 훅이고, 상대측 설명을 소개한 뒤 사실·본인 발언의 모순으로 비판함(의도·동기 단정 없음)',
      '논리 설계(주장 1문장·근거 2개·상대측 설명 반박)가 있고, 장면이 쟁점 → 상대 설명 → 근거 → 결론으로 이어짐(인용 나열 아님)',
      '사실 문장은 출처 기사로 확인된 내용만 쓰고, 의견·해설은 의견임이 드러남',
      '실존 인물 비방·모욕 표현, 확인 안 된 의혹 단정, 언론사 영상·사진 사용 계획이 없음'
    ],
    shorts: { candidateId: cand.id, format: format.id, ...(opts.auto ? { auto: true } : {}) },
    createdAt: now,
    updatedAt: now
  };
  task.dispatchPrompt = buildDispatchPrompt(writer, task, mission);
  db.tasks.unshift(task);
  if (DEV_TEAM[writer.id]) dispatchDevTeamTask(db, task);
  cand.status = 'picked';
  cand.taskId = task.id;
  cand.pickedAt = now;
  // 대표님이 이미 뉴스 후보를 선택했으므로 "뉴스 후보 선정·선택" 마일스톤이 진행 중/관문이면 자동으로 완료 처리하고 다음(대본) 단계로 넘김
  const milestones = Array.isArray(mission.plan?.milestones) ? mission.plan.milestones : [];
  const pickMs = milestones.find((x) => ['doing', 'gate'].includes(x.status) && /(후보|뉴스.*선정|대표님.*선택)/.test(`${x.title || ''} ${x.doneWhen || ''}`));
  if (pickMs) {
    pickMs.status = 'done';
    pickMs.doneAt = now;
    pickMs.decisionNote = `쇼츠 이슈 선택 완료: ${clip(cand.title, 60)}`;
    for (const a of db.approvals || []) {
      if (a.kind === 'stage_gate' && a.missionId === mission.id && a.milestoneId === pickMs.id && a.status === 'pending') {
        a.status = 'approved';
        a.ceoNote = '대표님 쇼츠 뉴스 선택으로 자동 통과';
        a.decidedAt = now;
      }
    }
    const nextMs = milestones.find((x) => x.status === 'todo');
    if (nextMs) {
      nextMs.status = 'doing';
      task.milestoneId = nextMs.id;
    }
  }
  leadSay(db, mission, '쇼츠 이슈 선택', `${opts.auto ? '자동 운영으로 팀장이' : '대표님이'} "${clip(cand.title, 60)}"을(를) 골랐습니다. 이번 형식은 "${format.name}"(같은 틀 반복 방지)으로 정해 ${writer.name}에게 대본을 맡겼고, 구국열사의 시각 한 줄을 넣어 결재로 올리겠습니다.`);
  appendLog(db, opts.auto ? '총괄 팀장' : 'CEO', `쇼츠 이슈 선택${opts.auto ? '(자동 운영)' : ''}: "${clip(cand.title, 60)}" → 대본 작업(${writer.name})`, 'info');
  return { ok: true, task, mission, candidate: cand };
}

// ── 쇼츠 대본 점검·자동 보정 (Aside 수동 제작에서 검증한 규칙: 자막 줄바꿈·숫자 카드·배경 검색어·출처) ──
const SUB_LINE = 13; // 자막 한 줄 최대 글자
const TITLE_LINE = 15; // 화면 위 제목 한 줄 최대 글자
const plain = (s = '') => String(s).replace(/[\s'"‘’“”]/g, '');
// 엉뚱한 배경이 나오는 검색어 → 잘 나오는 검색어로 교체
const KEYWORD_FIX = { parliament: 'seoul skyline', 'national assembly': 'seoul skyline', 'justice scale': 'courthouse', 'law books': 'courthouse', documents: 'wall clock', paperwork: 'wall clock', 'meeting room': 'seoul night', 'family home': 'seoul apartment', 'empty chair': 'seoul night', 'wall clock': 'hourglass', clock: 'hourglass', 'piggy bank': 'coins', savings: 'coins' };

/** 말 단위로 13자 이내 줄을 만들고 2줄씩 한 화면으로 (숫자+단위는 붙여 둠) */
export function autoSubs(text = '') {
  const toks = String(text).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const words = [];
  for (const t of toks) {
    const prev = words[words.length - 1];
    // "20조 8천억원", "12월 3일"처럼 숫자 덩어리는 한 줄에
    if (prev && /\d[\d,.]*(조|억|천|만|월|년)$/.test(prev) && /^\d/.test(t)) words[words.length - 1] = `${prev}\u00a0${t}`;
    // "산행 중", "할 수", "검토 중입니다"처럼 앞말에 붙는 말은 앞에 붙임
    else if (prev && /^(중|수|것|등|때|뿐|듯|씩)\S{0,4}$/.test(t)) words[words.length - 1] = `${prev}\u00a0${t}`;
    // "세 가지", "두 사람"처럼 한 글자 말은 뒷말과 붙여 둠
    else if (prev && prev.replace(/\u00a0/g, '').length === 1) words[words.length - 1] = `${prev}\u00a0${t}`;
    else words.push(t);
  }
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + ' ' + w).length <= SUB_LINE) cur = `${cur} ${w}`;
    else {
      lines.push(cur);
      cur = w;
    }
    // 쉼표·마침표에서 줄을 끊으면 읽기 편함
    if (/[,.?!]$/.test(cur) && cur.length >= 6) {
      lines.push(cur);
      cur = '';
    }
  }
  if (cur) lines.push(cur);
  const chunks = [];
  for (let i = 0; i < lines.length; i += 2) chunks.push(lines.slice(i, i + 2));
  // 마지막 화면에 짧은 서술어("밝혔습니다.")만 남으면 앞 화면과 합치거나, 앞 화면 둘째 줄을 데려와 함께 보여줌
  const last = chunks[chunks.length - 1];
  if (chunks.length > 1 && last.length === 1 && last[0].replace(/\u00a0/g, ' ').length <= 6) {
    const prev = chunks[chunks.length - 2];
    if ((prev[prev.length - 1] + ' ' + last[0]).length <= SUB_LINE + 2) {
      prev[prev.length - 1] = `${prev[prev.length - 1]} ${last[0]}`;
      chunks.pop();
    } else if (prev.length === 2) {
      last.unshift(prev.pop());
    }
  }
  return chunks.map((c) => c.join('\n').replace(/\u00a0/g, ' '));
}

const wrapTitle = (t = '') => {
  const out = [];
  let cur = '';
  for (const w of String(t).split(/\s+/).filter(Boolean)) {
    if (!cur) cur = w;
    else if ((cur + ' ' + w).length <= TITLE_LINE) cur = `${cur} ${w}`;
    else {
      out.push(cur);
      cur = w;
    }
    // 쉼표·물음표에서 줄을 끊음 ("…아니라면서," / "왜 하필 다음 날?")
    if (/[,?]$/.test(cur) && cur.length >= 6 && out.length === 0) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out.slice(0, 2);
};

// AI 음성이 자격 있는 사람인 척하는 표현 (유튜브: 민감한 주제의 AI 페르소나는 수익화 제한)
const PERSONA_RE = /(전문가로서|전문가인 제가|교수입니다|박사입니다|기자입니다|변호사입니다|변호사로서|분석관입니다|AI 분석가|제가 취재한|현장에서 전해 드립니다|여의도 소식통에 따르면)/;
export function personaIssues(texts = []) {
  const hits = [...new Set(texts.map((t) => String(t || '').match(PERSONA_RE)?.[0]).filter(Boolean))];
  return hits.length ? [`자격을 가진 사람인 척하는 표현: ${hits.join(', ')} (수익화 제한 위험, 고쳐야 함)`] : [];
}

/** 대본 점검: 고칠 수 있는 건 고치고, 고친 내용·남은 문제를 issues로 */
export function lintShortsScript(script) {
  const issues = [];
  if (!script) return { script, issues: ['대본 JSON 없음'] };
  // 구국열사의 시각: 최상위 view만 있고 표시된 장면이 없으면 마지막 질문 앞에 넣음
  if (script.view && !script.scenes.some((s) => s.view)) {
    const at = Math.max(0, script.scenes.length - 1);
    script.scenes.splice(at, 0, { text: script.view, keywords: 'seoul night, city lights', view: true });
    issues.push('구국열사의 시각 장면을 마지막 질문 앞에 자동으로 넣음');
  }
  if (!script.scenes.some((s) => s.view)) issues.push('구국열사의 시각(대표님 관점 한 줄) 없음: 같은 틀 반복으로 보일 수 있음');
  issues.push(...personaIssues(script.scenes.map((s) => s.text)));
  const titleLines = Array.isArray(script.title_lines) ? script.title_lines.map((x) => clip(x, 30)).filter(Boolean).slice(0, 2) : [];
  if (!titleLines.length || titleLines.some((l) => l.length > TITLE_LINE)) {
    script.title_lines = wrapTitle(script.title);
    if (titleLines.length) issues.push('화면 제목 줄이 길어 자동으로 다시 나눔');
  } else script.title_lines = titleLines;
  let chars = 0;
  script.scenes.forEach((s, i) => {
    chars += s.text.length;
    const n = i + 1;
    const subsOk =
      Array.isArray(s.subs) &&
      s.subs.length &&
      plain(s.subs.join('')) === plain(s.text) &&
      s.subs.every((c) => String(c).split('\n').length <= 2 && String(c).split('\n').every((l) => l.trim().length <= SUB_LINE + 1));
    if (!subsOk) {
      if (Array.isArray(s.subs) && s.subs.length) issues.push(`장면 ${n}: 자막이 대사와 다르거나 길어 자동으로 다시 끊음`);
      s.subs = autoSubs(s.text);
    }
    const kw = String(s.keywords || '').toLowerCase();
    const fixed = kw.split(',').map((k) => k.trim()).filter(Boolean).map((k) => KEYWORD_FIX[k] || k);
    if (fixed.join(', ') !== kw.split(',').map((k) => k.trim()).filter(Boolean).join(', ')) issues.push(`장면 ${n}: 엉뚱한 배경이 나오는 검색어를 교체`);
    s.keywords = [...new Set(fixed)].join(', ') || 'seoul city, city';
    if (s.card) {
      const big = clip(s.card.big, 30);
      const small = clip(s.card.small, 30);
      if (!big) delete s.card;
      else {
        if (big.replace(/["'“”]/g, '').length > 9 || small.length > 16) issues.push(`장면 ${n}: 카드 글자가 길어 잘라냄`);
        s.card = { big: big.slice(0, 10), ...(small ? { small: small.slice(0, 16) } : {}) };
      }
    }
  });
  if (chars > 240) issues.push(`대사 합계 ${chars}자: 30초를 넘김(권장 150~220자)`);
  if (chars < 120) issues.push(`대사 합계 ${chars}자: 짧음(권장 150~220자)`);
  if (script.scenes[0] && !script.scenes[0].card) issues.push('첫 장면 카드 없음: 첫 화면부터 질문·숫자 카드 권장');
  if (!script.sources.length) issues.push('출처 기사 URL 없음: 사실 확인 필요');
  if (!script.argument?.claim) issues.push('논리 설계(주장·근거) 없음: 인용·사실 나열이 되기 쉬움');
  else if ((script.argument.reasons || []).length < 2) issues.push('근거가 2개 미만: 주장을 받칠 사실·발언 보강 권장');
  if (!script.scenes.some((s) => s.card || s.visual)) issues.push('숫자 카드 없음(권장: 장면 절반 정도)');
  if (!script.scenes.some((s) => s.visual)) issues.push('도표 장면(visual) 없음: 숫자·발언·일정 비교가 있으면 1개 권장');
  return { script, issues };
}

/** 대본 결과물에서 JSON 블록 읽기 (무료 모델의 흔한 실수: 코드 블록 누락·끝 쉼표 등은 너그럽게) */
export function parseShortsScript(output = '') {
  const text = String(output || '');
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  const brace = text.lastIndexOf('{"title"');
  if (brace >= 0) blocks.push(text.slice(brace, text.lastIndexOf('}') + 1));
  for (const b of blocks.reverse()) {
    try {
      const obj = JSON.parse(b.replace(/,\s*([}\]])/g, '$1'));
      const scenes = (Array.isArray(obj.scenes) ? obj.scenes : [])
        .map((s) => ({
          text: clip(s?.text, 160),
          keywords: clip(s?.keywords || 'city, crowd', 80),
          ...(Array.isArray(s?.subs) ? { subs: s.subs.map((x) => String(x || '').replace(/\r/g, '').trim()).filter(Boolean).slice(0, 8) } : {}),
          ...(s?.card && typeof s.card === 'object' ? { card: { big: clip(s.card.big, 30), small: clip(s.card.small, 30) } } : {}),
          ...(cleanShortsVisual(s?.visual) ? { visual: cleanShortsVisual(s.visual) } : {}),
          ...(clip(s?.photo, 80) ? { photo: clip(s.photo, 80) } : {}),
          ...(s?.view === true ? { view: true } : {})
        }))
        .filter((s) => s.text.length >= 4)
        .slice(0, 10);
      if (!obj.title || scenes.length < 3) continue;
      const allSources = (Array.isArray(obj.sources) ? obj.sources : []).map((u) => clip(u, 400)).filter((u) => /^https?:\/\//.test(u));
      const script = {
        title: clip(obj.title, 90),
        ...(Array.isArray(obj.title_lines) ? { title_lines: obj.title_lines } : {}),
        ...(SHORTS_FORMATS.some((f) => f.id === obj.format) ? { format: obj.format } : {}),
        ...(clip(obj.view, 160) ? { view: clip(obj.view, 160) } : {}),
        ...(obj.argument && typeof obj.argument === 'object' && clip(obj.argument.claim, 160)
          ? { argument: { claim: clip(obj.argument.claim, 160), reasons: (Array.isArray(obj.argument.reasons) ? obj.argument.reasons : []).map((r) => clip(r, 160)).filter(Boolean).slice(0, 3), rebuttal: clip(obj.argument.rebuttal, 200) } }
          : {}),
        scenes,
        // 다른 채널 영상은 출처로 쓰지 않음
        sources: allSources.filter((u) => !isYoutubeUrl(u)).slice(0, 6),
        hashtags: (Array.isArray(obj.hashtags) ? obj.hashtags : []).map((h) => clip(h, 30)).filter(Boolean).slice(0, 8)
      };
      const { issues } = lintShortsScript(script);
      if (allSources.some(isYoutubeUrl)) issues.unshift('유튜브 링크는 출처에서 제외함');
      script.lint = issues;
      return script;
    } catch {
      // 다음 블록 시도
    }
  }
  return null;
}

// ── 주 1회 긴 영상 "이번 주 정리" (8~15분, 가로 16:9) ──
export const WEEKLY_CHARS = { min: 2800, max: 5200 };
export function buildWeeklyFormat(viewProfile = DEFAULT_CEO_VIEW) {
  return [
    '1. 먼저 대표님이 결재 본문에서 읽을 수 있게 한국어 마크다운으로 대본을 쓰세요(영상 제목, 챕터별 내레이션, 구국열사의 시각, 출처 기사 URL, 해시태그).',
    '2. 그 다음 맨 끝에 아래 형식의 JSON 코드 블록을 반드시 넣으세요(자동 제작기가 이 블록만 읽습니다).',
    '```json',
    '{"kind":"weekly","title":"이번 주 정치 정리: 핵심 질문(40자 이내)","chapters":[{"heading":"챕터 제목(16자 이내)","scenes":[{"text":"내레이션 2~4문장(60~180자)","keywords":"seoul skyline, city","card":{"big":"핵심 숫자(10자 이내)","small":"보조(16자 이내)"}}]}],"view":"이번 주 전체에 대한 구국열사의 시각 2~3문장","sources":["언론사 기사 URL"],"hashtags":["#정치","#주간정리"]}',
    '```',
    `[분량] 내레이션 합계 ${WEEKLY_CHARS.min.toLocaleString()}~${WEEKLY_CHARS.max.toLocaleString()}자(약 8~15분). 장면 하나 text 60~180자.`,
    '[구성] ① 오프닝 챕터: 이번 주 핵심 질문 하나로 시작(30초) ② 이슈별 챕터 3~6개(각 1.5~2.5분): 사실(누가·언제·무엇, 숫자) → 상대측(여당·정부) 설명 한 줄 → 맞지 않는 사실·발언 → 짧은 정리 ③ "구국열사의 시각" 챕터: 의견임을 밝히고 이번 주를 한 맥락으로 ④ 마무리 챕터: 다음 주에 볼 것 + 구독 요청 한 문장.',
    `[구국열사의 시각] 대표님 관점: ${viewProfile} 의견은 "~라고 봅니다"처럼 의견으로, 사실과 섞지 말 것.`,
    '[논리] 이슈 챕터마다 주장 한 문장을 먼저 정하고 사실 → 상대측 설명 → 맞지 않는 근거 → 그래서(주장) 순서로 연결어(그런데·그래서·결국)를 써서 이어 쓸 것. 인용만 늘어놓지 말고, 인용 뒤에는 그 말이 무엇과 모순되는지 바로 풀 것.',
    '[목소리] "구국열사 채널"의 해설. 전문가·교수·기자 등 자격을 가진 사람인 척 금지. 비속어·조롱·인신공격 금지, 동기·의도 단정 금지.',
    '[사실] 사실 문장은 sources 기사로 확인한 내용만. sources는 언론사 원문 URL만(유튜브 링크 금지). 다른 채널 영상의 화면·음성·대사는 쓰지 말 것.',
    '[배경 keywords] 영어 검색어 2개를 쉼표로(앞=구체적, 뒤=대체). 실존 인물 이름·정당명 금지. 예: seoul skyline, courthouse, seoul apartment, coins, crowd, han river.'
  ].join('\n');
}

/** 주간 정리 대본 JSON 읽기 + 점검 */
export function parseWeeklyScript(output = '') {
  const text = String(output || '');
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  const brace = text.lastIndexOf('{"kind"');
  if (brace >= 0) blocks.push(text.slice(brace, text.lastIndexOf('}') + 1));
  for (const b of blocks.reverse()) {
    try {
      const obj = JSON.parse(b.replace(/,\s*([}\]])/g, '$1'));
      const chapters = (Array.isArray(obj.chapters) ? obj.chapters : [])
        .map((ch) => ({
          heading: clip(ch?.heading, 30) || '이번 주 이슈',
          scenes: (Array.isArray(ch?.scenes) ? ch.scenes : [])
            .map((s) => ({
              text: clip(s?.text, 400),
              keywords: clip(s?.keywords || 'seoul city, city', 80),
              ...(s?.card && typeof s.card === 'object' && clip(s.card.big, 30) ? { card: { big: clip(s.card.big, 12), ...(clip(s.card.small, 30) ? { small: clip(s.card.small, 18) } : {}) } } : {}),
              ...(s?.view === true ? { view: true } : {})
            }))
            .filter((s) => s.text.length >= 4)
            .slice(0, 20)
        }))
        .filter((ch) => ch.scenes.length)
        .slice(0, 10);
      if (!obj.title || chapters.length < 2) continue;
      const allSources = (Array.isArray(obj.sources) ? obj.sources : []).map((u) => clip(u, 400)).filter((u) => /^https?:\/\//.test(u));
      const script = {
        kind: 'weekly',
        title: clip(obj.title, 90),
        chapters,
        ...(clip(obj.view, 600) ? { view: clip(obj.view, 600) } : {}),
        sources: allSources.filter((u) => !isYoutubeUrl(u)).slice(0, 15),
        hashtags: (Array.isArray(obj.hashtags) ? obj.hashtags : []).map((h) => clip(h, 30)).filter(Boolean).slice(0, 10)
      };
      const issues = [];
      if (script.view && !chapters.some((ch) => /시각/.test(ch.heading) || ch.scenes.some((s) => s.view))) {
        const at = Math.max(1, chapters.length - 1);
        chapters.splice(at, 0, { heading: '구국열사의 시각', scenes: [{ text: script.view, keywords: 'seoul night, city lights', view: true }] });
        issues.push('구국열사의 시각 챕터를 자동으로 넣음');
      }
      if (!script.view && !chapters.some((ch) => /시각/.test(ch.heading))) issues.push('구국열사의 시각(대표님 관점) 없음');
      for (const ch of chapters) for (const s of ch.scenes) {
        const kw = s.keywords.toLowerCase().split(',').map((k) => k.trim()).filter(Boolean).map((k) => KEYWORD_FIX[k] || k);
        s.keywords = [...new Set(kw)].join(', ') || 'seoul city, city';
      }
      const chars = chapters.reduce((a, ch) => a + ch.scenes.reduce((x, s) => x + s.text.length, 0), 0);
      script.chars = chars;
      if (chars < WEEKLY_CHARS.min) issues.push(`내레이션 ${chars}자: 짧음(8분 미만 예상, 권장 ${WEEKLY_CHARS.min}~${WEEKLY_CHARS.max}자)`);
      if (chars > WEEKLY_CHARS.max) issues.push(`내레이션 ${chars}자: 김(15분 넘을 수 있음)`);
      if (chapters.length < 3) issues.push('챕터가 3개보다 적음(유튜브 챕터 표시는 3개 이상 필요)');
      if (!script.sources.length) issues.push('출처 기사 URL 없음');
      if (allSources.some(isYoutubeUrl)) issues.unshift('유튜브 링크는 출처에서 제외함');
      issues.push(...personaIssues(chapters.flatMap((ch) => ch.scenes.map((s) => s.text))));
      script.lint = issues;
      return script;
    } catch {
      // 다음 블록 시도
    }
  }
  return null;
}

/** 결재 승인된 대본 → 제작 대기열 */
export function queueShortsJob(db, task) {
  if (!task?.shorts) return null;
  const sh = ensureShorts(db);
  const weekly = task.shorts.kind === 'weekly';
  const script = weekly ? parseWeeklyScript(task.output) : parseShortsScript(task.output);
  if (script && !weekly && !script.format && task.shorts.format) script.format = task.shorts.format;
  const now = new Date().toISOString();
  const job = {
    id: uid('sj'),
    taskId: task.id,
    missionId: task.missionId,
    candidateId: task.shorts.candidateId || '',
    kind: weekly ? 'weekly' : 'short',
    status: script ? 'queued' : 'needs_fix',
    script,
    error: script ? '' : '대본에서 제작용 JSON 블록을 읽지 못했습니다.',
    createdAt: now,
    updatedAt: now
  };
  sh.jobs.unshift(job);
  sh.jobs = sh.jobs.slice(0, 80);
  task.shorts.jobId = job.id;
  if (script?.lint?.length) job.lint = script.lint;
  appendLog(db, '쇼츠 제작', script ? `"${script.title}" 제작 대기열 등록 (${weekly ? `주간 정리, 챕터 ${script.chapters.length}개` : `장면 ${script.scenes.length}개`}${script.lint?.length ? `, 자동 점검 ${script.lint.length}건: ${clip(script.lint.join(' / '), 160)}` : ''})` : `"${task.title}" 제작 보류: ${job.error}`, script ? 'info' : 'warning');
  return job;
}

/** 승인 직후 제작기를 바로 깨움 (GitHub 토큰에 권한이 없으면 15분 주기 점검이 가져감) */
export async function kickShortsFactory(settings) {
  try {
    const { token } = getGithubRepoConfig(settings);
    if (!token) return { ok: false, skipped: true };
    const res = await fetch(`https://api.github.com/repos/${SHORTS_FACTORY_REPO}/actions/workflows/make-shorts.yml/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'ai-ceo-hub' },
      body: JSON.stringify({ ref: 'main' })
    });
    return { ok: res.status === 204, status: res.status };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** 제작기가 가져갈 작업 (가져간 작업은 1시간 동안 다른 실행이 못 가져감) */
export function claimJobs(db, limit = 2) {
  const sh = ensureShorts(db);
  const now = Date.now();
  const out = [];
  for (const j of sh.jobs) {
    if (out.length >= limit) break;
    const stale = j.status === 'rendering' && now - Date.parse(j.claimedAt || 0) > JOB_LEASE_MS;
    if (j.status !== 'queued' && !stale) continue;
    if (j.retryAfter && Date.parse(j.retryAfter) > now) continue; // 유튜브 업로드 한도 대기
    j.status = 'rendering';
    delete j.retryAfter;
    j.claimedAt = new Date().toISOString();
    j.attempts = Number(j.attempts || 0) + 1;
    out.push(j);
  }
  return out.map((j) => {
    const cand = sh.candidates.find((c) => c.id === j.candidateId);
    return { id: j.id, kind: j.kind || 'short', script: j.script, issue: cand ? { title: cand.title, url: cand.url, source: cand.source } : null };
  });
}

/** 제작기 결과 보고: 비공개 업로드 링크를 결과물로 남기고 텔레그램으로 알림 */
export async function recordJobResult(db, jobId, body = {}) {
  const sh = ensureShorts(db);
  const job = sh.jobs.find((j) => j.id === jobId);
  if (!job) return { ok: false, status: 404, error: '제작 작업을 찾을 수 없습니다.' };
  const now = new Date().toISOString();
  job.updatedAt = now;
  const mission = db.missions.find((m) => m.id === job.missionId);
  const task = db.tasks.find((t) => t.id === job.taskId);
  const what = job.kind === 'weekly' ? '주간 정리 영상' : '쇼츠';
  if (body.ok && body.videoId) {
    job.status = 'uploaded';
    job.video = { id: clip(body.videoId, 40), url: clip(body.url || (job.kind === 'weekly' ? `https://youtu.be/${body.videoId}` : `https://youtube.com/shorts/${body.videoId}`), 200), channelTitle: clip(body.channelTitle, 60), privacy: clip(body.privacy || 'private', 20), durationSec: Number(body.durationSec || 0) || null };
    job.runUrl = clip(body.runUrl, 300);
    if (task) task.output = `${task.output || ''}\n\n---\n**쇼츠 제작 완료 (비공개 업로드)**: ${job.video.url}`.trim();
    if (mission) {
      mission.deliverables = Array.isArray(mission.deliverables) ? mission.deliverables : [];
      mission.deliverables.unshift({ id: job.id, taskId: job.taskId, title: `${what}: ${job.script?.title || ''}`, agentName: '쇼츠 자동 제작기', summary: job.video.url, score: null, gaps: [], createdAt: now });
      leadSay(db, mission, `${what} 업로드`, `"${job.script?.title || ''}" ${what}을(를) 구국열사 채널에 비공개로 올렸습니다: ${job.video.url} — 확인 후 YouTube 스튜디오에서 공개해 주세요.`);
    }
    appendLog(db, '쇼츠 제작', `"${job.script?.title || ''}" ${what} 비공개 업로드 완료 ${job.video.url}`, 'success');
  } else if (isUploadLimitError(body.error)) {
    // 유튜브 채널 일일 업로드 한도(uploadLimitExceeded): 영상 문제가 아니므로 실패로 세지 않고 3시간 뒤 다시 올림
    job.status = 'queued';
    job.attempts = Math.max(0, Number(job.attempts || 0) - 1);
    job.retryAfter = new Date(Date.now() + UPLOAD_LIMIT_RETRY_MS).toISOString();
    job.limitHits = Number(job.limitHits || 0) + 1;
    job.error = '유튜브 채널 업로드 한도 도달(24시간 기준) → 3시간 뒤 자동 재시도';
    job.runUrl = clip(body.runUrl, 300);
    appendLog(db, '쇼츠 제작', `"${job.script?.title || ''}" 업로드 한도 대기 → ${kstShortTime(job.retryAfter)} 이후 자동 재시도`, 'warning');
  } else {
    job.status = Number(job.attempts || 0) >= 2 ? 'failed' : 'queued';
    job.error = clip(body.error || '제작 실패', 400);
    job.runUrl = clip(body.runUrl, 300);
    appendLog(db, '쇼츠 제작', `"${job.script?.title || ''}" 제작 ${job.status === 'failed' ? '실패' : '실패 → 재시도 대기'}: ${job.error}`, 'warning');
  }
  const tg = db.settings?.telegram || {};
  if (tg.botToken && tg.chatId) {
    const msg =
      job.status === 'uploaded'
        ? `<b>${what} 비공개 업로드 완료</b>\n${esc(job.script?.title || '')}\n${esc(job.video.url)}\n확인 후 YouTube 스튜디오에서 공개로 바꿔 주세요.`
        : `<b>${what} ${job.retryAfter ? '업로드 한도 대기(자동 재시도)' : `제작 ${job.status === 'failed' ? '실패' : '실패(재시도 예정)'}`}</b>\n${esc(job.script?.title || '')}\n사유: ${esc(job.error)}${job.runUrl ? `\n기록: ${esc(job.runUrl)}` : ''}`;
    sendTelegramText(tg.botToken, tg.chatId, msg).catch(() => {});
  }
  return { ok: true, job };
}

/** 텔레그램 버튼: sh:pick:<후보ID> */
export async function handleShortsCallback(action, id) {
  if (action !== 'pick') return { ok: false, text: '알 수 없는 동작입니다.' };
  const db = loadDb();
  const res = pickCandidate(db, id);
  if (!res.ok) return { ok: false, text: res.error };
  saveDb(db);
  await flushCloudBackup(db);
  autoStartLiveMissionTasks(res.mission.id).catch(() => {});
  return { ok: true, text: `선택됨: ${clip(res.candidate.title, 60)}\n대본을 쓰는 중입니다. 결재로 올라오면 확인해 주세요.` };
}
