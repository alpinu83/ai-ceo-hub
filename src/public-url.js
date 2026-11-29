// 이 서버의 공개 주소를 한 곳에서 결정 (호스팅을 옮겨도 코드 수정 없이 환경변수만 바꾸면 됨)
// 우선순위: PUBLIC_URL > Fly.io(FLY_APP_NAME) > Render(RENDER_EXTERNAL_URL) > 기존 기본값
export const DEFAULT_PUBLIC_URL = 'https://ai-ceo-hub.onrender.com';

export const PUBLIC_URL = String(
  process.env.PUBLIC_URL ||
    (process.env.FLY_APP_NAME ? `https://${process.env.FLY_APP_NAME}.fly.dev` : '') ||
    process.env.RENDER_EXTERNAL_URL ||
    DEFAULT_PUBLIC_URL
).replace(/\/+$/, '');

export const PUBLIC_HOST = PUBLIC_URL.replace(/^https?:\/\//, '');
