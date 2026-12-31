import { S } from "./navigation.js";

/* KB Admin — 一个没有构建步骤的单页应用。
 *
 * 一条贯穿全文件的规则：**所有来自服务端的名字都用文本节点渲染，不用 innerHTML。**
 * 知识库名、条目路径、设备名（X-Source-Device）全都是客户端上传的字符串，服务端
 * 明确说过它不解析、不清洗它们。这里是它们唯一一次被显示的地方，所以下面的 `el()`
 * 只接受字符串和节点，永远不拼 HTML —— 一次疏忽就等于把 XSS 交给任何能推送条目的人。
 */
'use strict';

// ── 微型渲染器 ─────────────────────────────────────────────────────────────

/**
 * el('div#id.row.on', {onClick, title}, ...children)
 *
 * `#id` and `.class` are parsed out of the tag string here rather than passed
 * as props, because `createElement('div#offline-banner')` is an
 * InvalidCharacterError in a browser — the selector has to be taken apart
 * before the tag name reaches the DOM.
 */
export function el(spec, props, ...kids) {
  const [head, ...classes] = String(spec).split('.');
  const [tag, id] = head.split('#');
  const node = document.createElement(tag || 'div');
  if (id) node.id = id;
  if (classes.length) node.className = classes.join(' ');
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = [node.className, value].filter(Boolean).join(' ');
      else if (key === 'text') node.textContent = value;
      else if (key === 'style') node.setAttribute('style', value);
      else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key in node && typeof node[key] !== 'function') node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
  }
  append(node, kids);
  return node;
}

export function append(node, kids) {
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false) continue;
    if (Array.isArray(kid)) append(node, kid);
    else if (kid instanceof Node) node.appendChild(kid);
    else node.appendChild(document.createTextNode(String(kid)));
  }
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** 一个线性图标。d 用 | 分成多条 path，全部继承 currentColor。 */
export function icon(d, size = 15) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.style.flex = 'none';
  for (const one of d.split('|')) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', one);
    svg.appendChild(path);
  }
  return svg;
}

export const ICON = {
  overview: 'M4 13h7V4H4zM13 20h7v-9h-7zM4 20h7v-4H4zM13 8h7V4h-7z',
  kbs: 'M4 5.5A2 2 0 016 4h12v16H6a2 2 0 01-2-2z|M8 8h7M8 12h7',
  token: 'M15 7a4 4 0 11-3.5 5.9L7 17.4V21H3v-4l8.5-8.5A4 4 0 0115 7z',
  activity: 'M3 12h4l3 7 4-14 3 7h4',
  wrench: 'M14.5 4a5 5 0 00-6.2 6.2L3 15.5 8.5 21l5.3-5.3A5 5 0 0020 9.5l-3 3-2.5-2.5 3-3A5 5 0 0014.5 4z',
  config: 'M12 15a3 3 0 100-6 3 3 0 000 6z|M4.6 15.5a1.6 1.6 0 00-1.5-1.1H3a2 2 0 010-4h.1a1.6 1.6 0 001.5-1.1 1.6 1.6 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.6 1.6 0 001.8.3 1.6 1.6 0 001.1-1.5V3a2 2 0 014 0v.1a1.6 1.6 0 001.1 1.5 1.6 1.6 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.6 1.6 0 00-.3 1.8 1.6 1.6 0 001.5 1.1H21a2 2 0 010 4h-.1a1.6 1.6 0 00-1.5 1.1 1.6 1.6 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.6 1.6 0 00-1.8-.3 1.6 1.6 0 00-1.1 1.5V21a2 2 0 01-4 0v-.1a1.6 1.6 0 00-1.1-1.5 1.6 1.6 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.6 1.6 0 00.3-1.8z',
  configs: 'M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z|M4 7v10c0 1.7 3.6 3 8 3s8-1.3 8-3V7|M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  logout: 'M9 20H5a2 2 0 01-2-2V6a2 2 0 012-2h4|M16 17l5-5-5-5|M21 12H9',
  refresh: 'M21 12a9 9 0 11-2.6-6.4|M21 3v6h-6',
  copy: 'M9 9h10v10H9z|M5 15V5h10',
  download: 'M12 3v12|M7 11l5 5 5-5|M4 21h16',
  trash: 'M4 7h16|M9 7V5h6v2|M6 7l1 13h10l1-13',
  close: 'M6 6l12 12|M18 6L6 18',
  warn: 'M12 3l10 17H2z|M12 10v5|M12 17.4v.1',
  ok: 'M20 6L9 17l-5-5',
  menu: 'M4 7h16|M4 12h16|M4 17h16',
  eye: 'M2.5 12C5 7 8.5 4.8 12 4.8S19 7 21.5 12C19 17 15.5 19.2 12 19.2S5 17 2.5 12z|M12 15a3 3 0 100-6 3 3 0 000 6z',
  moon: 'M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z',
};

// ── 格式化 ─────────────────────────────────────────────────────────────────

export function bytes(n) {
  if (n === null || n === undefined) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return unit === 0 ? `${n} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function pad(n) { return String(n).padStart(2, '0'); }

export function stamp(ms, withSeconds) {
  if (!ms) return '—';
  const d = new Date(ms);
  const date = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}${withSeconds ? ':' + pad(d.getSeconds()) : ''}`;
  return `${date} ${time}`;
}

export function clockNow() {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function ago(ms) {
  if (!ms) return '从未';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `今天 ${stamp(ms).slice(6)}`;
  if (diff < 172_800_000) return '昨天';
  return stamp(ms);
}

export function duration(ms) {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return `${Math.max(1, Math.floor(ms / 60_000))} 分钟`;
  if (hours < 48) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export const ACTIONS = {
  'create': ['创建', 'ok'],
  'replace': ['替换', 'ok'],
  'delete': ['删除', 'warn'],
  'download': ['下载', 'muted'],
  'create-kb': ['建库', 'ok'],
  'config-create': ['建配置档', 'ok'],
  'config-upload': ['推配置', 'ok'],
  'config-download': ['拉配置', 'muted'],
  'config-rename': ['配置改名', 'muted'],
  'config-delete': ['删配置', 'bad'],
  'delete-kb': ['删库', 'bad'],
  'rename-kb': ['改名', 'muted'],
  'unauthorized': ['被拒', 'bad'],
  'admin-login': ['后台登录', 'muted'],
  'config': ['改配置', 'muted'],
  'restart': ['重启', 'muted'],
};

export function pageHead(title, ...extras) {
  return el('div.page-head', null, el('h1', { text: title }), extras);
}

export function refreshButton(onClick) {
  return [
    el('span.grow'),
    el('span.refreshed', { text: S.refreshedAt ? '最后刷新于 ' + S.refreshedAt : '' }),
    el('button.btn', { onClick }, icon(ICON.refresh, 13), el('span', { style: 'margin-left:6px' }, '刷新')),
  ];
}
