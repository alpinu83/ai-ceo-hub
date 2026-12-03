// v2026-12-03 sync-message
// Network-First PWA Service Worker + Native Web Push Notification Handler for CEO Office

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request).catch(() => {
      if (event.request.mode === 'navigate') {
        return new Response(
          '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CEO Office</title><body style="font-family:sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f5f5f3;color:#141413"><div style="text-align:center;padding:24px"><h2>오프라인 상태입니다</h2><p>네트워크 연결 후 다시 열어주세요.</p><button onclick="location.reload()" style="padding:10px 18px;border-radius:10px;border:none;background:#141413;color:#fff;font-size:15px">새로고침</button></div></body></html>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
      return new Response('', { status: 503 });
    })
  );
});

function swBaseUrl() {
  return self.registration?.scope || new URL('./', self.location.href).href;
}

// Receive Web Push (works even when app is closed / phone screen is locked!)
self.addEventListener('push', (event) => {
  let data = { title: 'CEO Office', body: '새 알림이 도착했습니다.', url: './?view=approvals', tag: 'ceo-office' };
  if (event.data) {
    try {
      data = { ...data, ...event.data.json() };
    } catch {
      data.body = event.data.text();
    }
  }
  // 알림 본문 오른쪽 큰 아이콘: 앱 아이콘(검은 바탕)은 원형으로 잘려 작게 보이면 검은 점처럼 보임 → 밝은 청록 바탕 전용 이미지 (12/2: 까맣게만 보이던 문제)
  const iconUrl = new URL('./icons/notify-192.png', swBaseUrl()).href;
  // 상단 상태바 아이콘(badge): 안드로이드 흰색 실루엣 전용 CEO Office C· 로고 (기존 가방 모양이 선물바구니와 헷갈려 교체)
  const badgeUrl = new URL('./icons/badge-96.png?v=20261202c', swBaseUrl()).href;

  event.waitUntil(
    self.registration.showNotification(data.title || 'CEO Office', {
      body: data.body || '',
      icon: iconUrl,
      badge: badgeUrl,
      vibrate: [120, 60, 120],
      tag: data.tag || 'ceo-office',
      renotify: true,
      data: { url: data.url || './', view: data.view || 'command' }
    })
  );
});

// Focus or open CEO Office directly to the target tab (approvals / missions) when tapped
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const baseUrl = swBaseUrl();
  const targetUrl = new URL(event.notification.data?.url || './', baseUrl).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url.startsWith(baseUrl) && 'focus' in client) {
          // 12/3 대역폭: 열린 창을 새로고침하지 않고(전체 상태를 다시 받지 않음) 화면 전환만 요청 → 앱이 바뀐 것만 동기화
          client.postMessage({ type: 'ceo-open', url: targetUrl, view: event.notification.data?.view || '' });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
