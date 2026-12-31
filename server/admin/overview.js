import { S, route, go } from "./navigation.js";
import { api } from "./api.js";
import { clockNow, clear, pageHead, refreshButton, el, duration, icon, ICON, bytes, ACTIONS, stamp } from "./view.js";
import { copyable } from "./dialogs.js";

// ── 07-2 总览 ──────────────────────────────────────────────────────────────

export async function renderOverview(body) {
  const data = await api('/overview');
  S.refreshedAt = clockNow();
  S.cache.version = data.server.version;
  clear(body);

  const head = pageHead('总览', ...refreshButton(() => route()));
  body.parentNode.insertBefore(head, body);

  const server = data.server;
  body.appendChild(el('div.strip', null,
    el('div', { style: 'display:flex; align-items:center; gap:9px' },
      el('span.dot.ok.live'),
      el('b', { style: 'font-size:13px' }, '运行中'),
      el('span.faint', { style: 'font-size:11.5px' },
        `v${server.version} · 已运行 ${duration(server.uptimeMs)}`)),
    el('div.sep'),
    el('div.kv', null, el('label', null, '监听'), el('div', { text: server.bind })),
    el('div.sep'),
    el('div.kv', null, el('label', null, '数据目录'),
      el('div', null, el('span', { text: server.dataDir }), copyable(server.dataDir, '路径'))),
    el('div.sep'),
    el('div.kv', null, el('label', null, '配置文件'),
      el('div', null, el('span', { text: server.configPath }), copyable(server.configPath, '路径')))));

  const stats = data.stats;
  body.appendChild(el('div.grid-4', { style: 'margin-top:16px' },
    tile('知识库', stats.kbs, 'GET /v1/kbs'),
    tile('条目总数', stats.entries, 'Σ kb.entryCount'),
    tile('占用空间', ...splitBytes(stats.bytes), 'Σ entries[].size'),
    tile('24h 写入', stats.writes24h, 'audit.log')));

  const recent = el('div.panel', null,
    el('h3', null, '最近活动', el('span.grow'),
      el('a', { href: '#/activity' }, '查看全部 →')));
  if (!data.recent.length) {
    recent.appendChild(el('p.note', null, '还没有任何写入。app 第一次推送之后，这里就会有东西。'));
  } else {
    for (const event of data.recent) recent.appendChild(activityLine(event));
  }

  const notices = el('div.panel', null, el('h3', null, '需要注意'));
  if (!data.notices.length) {
    notices.appendChild(el('div', { style: 'display:flex; gap:9px; align-items:center; color:var(--ok)' },
      icon(ICON.ok, 15), el('span', { style: 'font-size:12.5px' }, '没有需要处理的事。')));
  }
  for (const notice of data.notices) {
    notices.appendChild(el('div.notice' + (notice.level === 'error' ? '.error' : ''), null,
      el('b', { text: notice.title }),
      el('p', { text: notice.body }),
      // 每条警告都带一个能按的按钮 —— 一条只会说"有问题"的提示，等于没提示。
      el('button.btn', { text: notice.actionLabel, onClick: () => go('#/' + notice.action) })));
  }

  body.appendChild(el('div.split', { style: 'margin-top:16px' }, recent, notices));
}

function splitBytes(n) {
  const text = bytes(n);
  const [value, unit] = text.split(' ');
  return [value, unit];
}

function tile(label, value, unitOrSrc, maybeSrc) {
  const unit = maybeSrc === undefined ? null : unitOrSrc;
  const src = maybeSrc === undefined ? unitOrSrc : maybeSrc;
  return el('div.tile', null,
    el('label', { text: label }),
    el('b', null, String(value), unit ? el('small', { text: unit }) : null),
    el('div.src', { text: src }));
}

function activityLine(event) {
  const [label, tone] = ACTIONS[event.action] || [event.action, 'muted'];
  const bad = event.status >= 400;
  return el('div', {
    style: 'display:flex; gap:10px; align-items:baseline; padding:7px 0; border-bottom:1px solid var(--border-soft); font-size:12px',
  },
    el('span.mono.faint', { style: 'flex:none; width:40px', text: stamp(event.atMs).slice(6) }),
    el('span', { style: `flex:none; width:52px; color:var(--${tone === 'bad' ? 'err' : tone === 'ok' ? 'ok' : 'muted'})`, text: label }),
    el('span', { style: 'flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap',
      text: [event.kb, event.path].filter(Boolean).join(' / ') }),
    el('span.faint', { style: 'flex:none; font-size:11px', text: event.device || '未知设备' }),
    el('span.status' + (bad ? '.bad' : ''), { text: String(event.status) }));
}
