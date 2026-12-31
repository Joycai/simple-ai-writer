import { S, route } from "./navigation.js";
import { api } from "./api.js";
import { clockNow, clear, pageHead, el, refreshButton, stamp, ACTIONS } from "./view.js";

// ── 07-7 活动日志 ──────────────────────────────────────────────────────────

const ACTIVITY_FILTER = { kb: '', device: '', action: '', hours: 24, failures: false };

export async function renderActivity(body) {
  const kbs = await api('/kbs');
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(ACTIVITY_FILTER)) {
    if (value !== '' && value !== false) query.set(key, String(value));
  }
  const data = await api('/activity?' + query.toString());
  S.refreshedAt = clockNow();
  clear(body);

  const head = pageHead('活动日志',
    el('span.tag', { text: 'audit.log' }),
    ...refreshButton(() => route()));
  body.parentNode.insertBefore(head, body);

  // 图表：单色赭石，最高的一根深一档。不用第二种颜色 —— 这里没有第二个维度。
  const peak = Math.max(1, ...data.histogram);
  const chart = el('div.panel', null,
    el('h3', null, '写入次数', el('span.grow'),
      el('span.faint', { style: 'font-weight:400; font-size:11px' }, '仅统计 创建 / 替换 / 删除')),
    el('div.hist', null, data.histogram.map((count) =>
      el('i' + (count === peak && count > 0 ? '.peak' : ''), {
        style: `height:${Math.max(2, Math.round(count / peak * 60))}px`,
        title: `${count} 次`,
      }))),
    el('div.hist-axis', null,
      el('span', { text: stamp(data.sinceMs) }),
      el('span', { text: '→' }),
      el('span', null, '现在')));
  body.appendChild(chart);

  const select = (value, options, onChange) => {
    const node = el('select.compact');
    for (const [key, label] of options) {
      node.appendChild(el('option', { value: key, text: label, selected: key === String(value) }));
    }
    node.addEventListener('change', () => { onChange(node.value); route(); });
    return node;
  };

  const failures = el('input', { type: 'checkbox', checked: ACTIVITY_FILTER.failures });
  failures.addEventListener('change', () => { ACTIVITY_FILTER.failures = failures.checked; route(); });

  body.appendChild(el('div', { style: 'display:flex; gap:10px; align-items:center; margin-top:16px; flex-wrap:wrap' },
    select(ACTIVITY_FILTER.kb, [['', '全部知识库'], ...kbs.kbs.map((kb) => [kb.id, kb.name])],
      (v) => { ACTIVITY_FILTER.kb = v; }),
    select(ACTIVITY_FILTER.device, [['', '全部设备'], ...data.devices.map((d) => [d, d])],
      (v) => { ACTIVITY_FILTER.device = v; }),
    select(ACTIVITY_FILTER.action, [['', '全部动作'], ...Object.entries(ACTIONS).map(([k, v]) => [k, v[0]])],
      (v) => { ACTIVITY_FILTER.action = v; }),
    select(ACTIVITY_FILTER.hours, [['24', '最近 24 小时'], ['168', '最近 7 天'], ['720', '最近 30 天']],
      (v) => { ACTIVITY_FILTER.hours = Number(v); }),
    el('label.checkbox', null, failures, '只看失败（4xx / 5xx）'),
    el('span.grow'),
    el('span.faint', { style: 'font-size:11.5px', text: `${data.events.length} 条 · 时间倒序` })));

  const grid = 'grid-template-columns:132px 74px minmax(0,120px) minmax(0,1fr) 120px 78px 52px';
  const table = el('div.table');
  table.appendChild(el('div.th', { style: grid },
    el('span', null, '时间'), el('span', null, '动作'), el('span', null, '知识库'),
    el('span', null, '条目路径'), el('span', null, '设备'), el('span', null, 'TOKEN'),
    el('span.right', null, '结果')));

  if (!data.events.length) {
    table.appendChild(el('div.empty', null,
      el('b', null, '这段时间里没有任何活动'),
      el('p', null, '日志记录在 ', el('span.mono', null, '<data>/audit.log'),
        ' 里，服务重启不会丢；但它是这个功能上线之后才开始记的。')));
  }

  let lastDetail = null;
  for (const event of data.events) {
    const [label, tone] = ACTIONS[event.action] || [event.action, 'muted'];
    const bad = event.status >= 400;
    table.appendChild(el('div.tr', { style: grid },
      el('span.mono.faint', { style: 'font-size:11.5px', text: stamp(event.atMs, true) }),
      el('span', { style: 'display:flex; align-items:center; gap:6px' },
        el('span.dot' + (tone === 'bad' ? '.err' : tone === 'ok' ? '.ok' : ''), { style: 'width:6px; height:6px' }),
        el('span', { text: label })),
      el('span.mono', { style: 'font-size:11.5px; overflow:hidden; text-overflow:ellipsis', text: event.kb || '—' }),
      el('span', { style: 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap', text: event.path || '—' }),
      el('span.faint', { style: 'font-size:11.5px; overflow:hidden; text-overflow:ellipsis', text: event.device || '未知设备' }),
      el('span.mono.faint', { style: 'font-size:11px', text: event.token ? event.token + '…' : '无 token' }),
      el('span.right', null, el('span.status' + (bad ? '.bad' : ''), { text: String(event.status) }))));

    // 412 这一行要自己解释自己：它是并发保护在正常工作，不是故障。
    if (event.status === 412) {
      table.appendChild(el('div.explain', null,
        el('b', null, 'precondition_failed：'),
        '这台机器带的 If-Match 已经过期——另一台机器在它确认之后写入了同一个条目。',
        el('b', null, '这是并发保护在正常工作，不是故障。'),
        ' app 会重新拉取 manifest 后重试；响应里附带了当前实际的 currentHash。'));
    } else if (event.detail && bad && event.detail !== lastDetail) {
      // 连续相同的说明只出现一次：一串被同一个失效 token 打出来的 401，
      // 逐行重复同一句话会把真正不一样的那一行淹掉。
      table.appendChild(el('div.explain', { text: event.detail }));
    }
    lastDetail = bad ? event.detail : null;
  }

  body.appendChild(el('div.panel', { style: 'margin-top:12px; padding:6px 22px 14px' }, table));
  body.appendChild(el('p.note', { style: 'margin-top:10px' },
    '设备 = 客户端自报的 X-Source-Device · token 按前缀关联 · 事件持久化在 ',
    el('span.mono', null, '<data>/audit.log'), '，超过 8 MB 自动轮转。'));
}
