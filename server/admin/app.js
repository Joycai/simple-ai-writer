import { ICON, clear, el, icon, duration } from "./view.js";
import { onRender, S, route, go } from "./navigation.js";
import { ApiError, api, boot } from "./api.js";
import { loginView } from "./login.js";
import { dismiss, toast } from "./dialogs.js";
import { renderOverview } from "./overview.js";
import { renderKbDetail } from "./entries.js";
import { renderKbs } from "./knowledge.js";
import { renderTokens } from "./tokens.js";
import { renderActivity } from "./activity.js";
import { renderConfigs } from "./configs.js";
import { renderMaintenance } from "./maintenance.js";
import { renderConfig } from "./settings.js";

// ── 路由与外壳 ─────────────────────────────────────────────────────────────

const VIEWS = [
  { id: 'overview', label: '总览', icon: ICON.overview },
  { id: 'kbs', label: '知识库', icon: ICON.kbs },
  { id: 'tokens', label: 'Token', icon: ICON.token },
  { id: 'activity', label: '活动日志', icon: ICON.activity },
  { id: 'configs', label: '配置备份', icon: ICON.configs },
  { id: 'maintenance', label: '维护与备份', icon: ICON.wrench },
  { id: 'config', label: '配置', icon: ICON.config },
];

function render() {
  const root = document.getElementById('root');
  root.className = '';
  clear(root);
  if (!S.auth) { root.appendChild(loginView()); return; }
  root.appendChild(shell());
}

function shell() {
  const body = el('div.page-body', null, el('div.skeleton', { style: 'height:80px' }));
  const nav = navPanel();
  const wrap = el('div.shell', null,
    nav,
    el('div.main', null,
      el('div#offline-banner.offline' + (S.offline ? '' : '.hidden'), null,
        icon(ICON.warn, 14),
        el('span', null, '服务器不可达——正在每 5 秒重试。页面上的数据是断线前的快照，操作已禁用。'),
        el('span.grow'),
        el('button.btn', { text: '立即重试', onClick: () => route() })),
      mobileBar(nav),
      body));

  const view = VIEWS.find((v) => v.id === S.view) || VIEWS[0];
  const renderer = RENDERERS[view.id];
  Promise.resolve()
    .then(() => renderer(body))
    .catch((e) => {
      clear(body);
      body.appendChild(el('div.panel', null,
        el('h3', null, '这一页没能加载出来'),
        el('p.note', { text: e?.message || String(e) }),
        el('div.btn-row', { style: 'margin-top:14px' },
          el('button.btn', { text: '重试', onClick: () => route() }))));
      if (!(e instanceof ApiError)) console.error(e);
    });
  return wrap;
}

function mobileBar(nav) {
  return el('div.sheet-nav', null,
    el('button.icon-btn', {
      onClick: () => {
        nav.classList.add('open');
        // 关的时候两件事要一起发生：侧栏滑出去（CSS 里 240ms），遮罩淡掉（同样 240ms）。
        // 原来遮罩是同步 remove 的，于是侧栏最后那 240ms 是悬在一张亮着的页面上滑走的。
        const scrim = el('div.nav-scrim', { onClick: () => { nav.classList.remove('open'); dismiss(scrim); } });
        document.body.appendChild(scrim);
      },
    }, icon(ICON.menu, 18)),
    el('b', { text: (VIEWS.find((v) => v.id === S.view) || VIEWS[0]).label }),
    el('span.grow'),
    S.cache.version ? el('span.faint.mono', { text: 'v' + S.cache.version }) : null);
}

function navPanel() {
  const items = VIEWS.map((view) =>
    el('button.nav-item' + (view.id === S.view ? '.on' : ''), {
      onClick: () => { S.navOpen = false; document.querySelector('.nav-scrim')?.remove(); go('#/' + view.id); },
    }, icon(view.icon, 15), el('span', { text: view.label })));

  return el('nav.nav', null,
    el('div.nav-head', null,
      el('b', null, 'KB Admin'),
      el('div', { text: location.host })),
    el('div.nav-items', null, items),
    el('div.nav-foot', null,
      el('div.avatar', { text: (S.username || '?').slice(0, 1).toUpperCase() }),
      el('div.who', null,
        el('b', { text: S.username || '匿名' }),
        el('span', { text: S.anonymous ? '匿名模式' : (S.expiresAtMs ? '会话剩 ' + duration(S.expiresAtMs - Date.now()) : '') })),
      el('button.icon-btn', { title: '切换主题', onClick: cycleTheme }, icon(ICON.moon, 15)),
      !S.anonymous && el('button.icon-btn', {
        title: '退出登录',
        onClick: async () => {
          try { await api('/logout', { method: 'POST' }); } catch { /* 本来就没登录 */ }
          S.auth = false;
          render();
        },
      }, icon(ICON.logout, 15))));
}

function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const current = document.documentElement.dataset.theme || 'auto';
  const next = order[(order.indexOf(current) + 1) % order.length];
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('aiw-kb-theme', next); } catch { /* 无痕模式 */ }
  toast({ auto: '主题：跟随系统', light: '主题：纸面', dark: '主题：夜间' }[next]);
}

// ── 启动 ───────────────────────────────────────────────────────────────────

const RENDERERS = {
  overview: renderOverview,
  kbs: (body) => (S.param ? renderKbDetail(body) : renderKbs(body)),
  tokens: renderTokens,
  activity: renderActivity,
  configs: renderConfigs,
  maintenance: renderMaintenance,
  config: renderConfig,
};

(async function start() {
  onRender(render);
  try {
    const saved = localStorage.getItem('aiw-kb-theme');
    if (saved) document.documentElement.dataset.theme = saved;
  } catch { /* 无痕模式没有 localStorage */ }

  window.addEventListener('hashchange', route);
  await boot();
  route();
})();
