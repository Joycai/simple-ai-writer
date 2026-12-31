import { S, render, route } from "./navigation.js";

// ── 与服务端说话 ───────────────────────────────────────────────────────────

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || '请求失败');
    this.status = status;
    this.code = code;
  }
}

export async function api(path, options = {}) {
  const init = {
    method: options.method || 'GET',
    credentials: 'same-origin',
    headers: {},
  };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch('/admin/api' + path, init);
  } catch (e) {
    setOffline(true);
    throw new ApiError(0, 'offline', '连不上服务器');
  }
  setOffline(false);
  if (response.status === 204) return null;
  const text = await response.text();
  let payload = null;
  if (text) { try { payload = JSON.parse(text); } catch { payload = null; } }
  if (!response.ok) {
    // 401 在这里统一处理：任何一个请求发现会话没了，就整页回到登录，
    // 并记住当前 hash —— 重新登录后回到原来那一页，不丢上下文。
    if (response.status === 401 && !options.noAuthRedirect) {
      S.auth = false;
      S.returnTo = location.hash || '#/overview';
      render();
    }
    throw new ApiError(response.status, (payload && payload.code) || 'error', payload && payload.message);
  }
  return payload;
}

export function setOffline(value) {
  if (S.offline === value) return;
  S.offline = value;
  const banner = document.getElementById('offline-banner');
  if (banner) {
    banner.classList.toggle('hidden', !value);
    // .arriving 只在"刚刚断线"这一刻挂上（回线时摘掉，好让下一次断线重新播）。
    // 挂在 CSS 的 .offline 上就会变成"横幅存在就播"，于是断线期间每点一次
    // 导航都重播一遍 —— shell 是整个重建的。
    banner.classList.toggle('arriving', value);
  }
  if (value) startReconnect();
}

let reconnectTimer = null;
function startReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setInterval(async () => {
    try {
      await fetch('/health', { cache: 'no-store' });
      clearInterval(reconnectTimer);
      reconnectTimer = null;
      setOffline(false);
      route();
    } catch { /* 还没回来，下一轮再试 */ }
  }, 5000);
}

export async function boot() {
  try {
    const me = await api('/session', { noAuthRedirect: true });
    S.anonymous = !!me.anonymous;
    // 匿名模式下服务端认为谁都算已登录，但这里仍然停在警告卡上，直到操作者
    // 自己点过一次 —— 见 anonymousCard()。
    S.auth = me.anonymous ? S.anonymousAck : !!me.authenticated;
    S.adminConfigured = me.adminConfigured !== false;
    S.username = me.username || (me.anonymous ? '匿名' : S.username);
    S.expiresAtMs = me.expiresAtMs || 0;
  } catch {
    S.auth = false;
  }
}
