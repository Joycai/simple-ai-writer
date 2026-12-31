// ── 全局状态 ───────────────────────────────────────────────────────────────

export const S = {
  auth: false,
  anonymous: false,
  /// 匿名模式下，操作者点过「仍然进入」没有。默认 false：一台关掉了鉴权的服务器
  /// 直接把后台放进来，等于把它最该被看见的状态藏了起来。
  anonymousAck: false,
  adminConfigured: true,
  username: '',
  expiresAtMs: 0,
  view: 'overview',
  param: '',
  returnTo: '',
  offline: false,
  refreshedAt: '',
  cache: {},
};

// Registered once by the shell so a 401 or reconnect can redraw it.
let draw;
export function onRender(callback) { draw = callback; }

export function render() { draw(); }

export function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function parseHash() {
  const raw = (location.hash || '#/overview').slice(2);
  const [view, ...rest] = raw.split('/');
  return { view: view || 'overview', param: decodeURIComponent(rest.join('/') || '') };
}

export async function route() {
  const { view, param } = parseHash();
  S.view = view;
  S.param = param;
  render();
}
