import { S, go, route } from "./navigation.js";
import { api } from "./api.js";
import { clockNow, clear, el, icon, ICON, bytes, append, stamp } from "./view.js";
import { copyable, confirmDanger, toast, dismiss, codeBlock } from "./dialogs.js";

// ── 07-4 / 07-5 知识库详情 + 条目抽屉 ──────────────────────────────────────

const PAGE_SIZE = 200;

export async function renderKbDetail(body) {
  const id = S.param;
  if (!id) { go('#/kbs'); return; }
  const data = await api('/kbs/' + encodeURIComponent(id));
  S.refreshedAt = clockNow();
  clear(body);

  const kb = data.kb;
  const head = el('div.page-head', null,
    el('div', { style: 'width:100%' },
      el('div', { style: 'font-size:12px; color:var(--muted); margin-bottom:6px' },
        el('a', { href: '#/kbs' }, '知识库'), ' / ', el('span', { text: kb.name })),
      el('div', { style: 'display:flex; align-items:baseline; gap:12px; flex-wrap:wrap' },
        el('h1', { text: kb.name }),
        el('span.mono.faint', { text: kb.id }),
        el('span.grow'),
        el('span.refreshed', { text: '最后刷新于 ' + S.refreshedAt }),
        el('button.btn', { onClick: () => route() }, icon(ICON.refresh, 13)),
        el('a.btn.btn-tinted', {
          href: `/admin/api/kbs/${encodeURIComponent(kb.id)}/backup.tar.gz`,
          style: 'text-decoration:none',
        }, '下载整库备份'))));
  body.parentNode.insertBefore(head, body);

  body.appendChild(el('div.strip', null,
    el('span.mono', { title: kb.digest || '', style: 'cursor:pointer' },
      'digest ' + (kb.digest || '').slice(0, 12)),
    kb.digest ? copyable(kb.digest, 'digest') : null,
    el('div.sep'),
    el('span', null, el('b', { text: data.entries.length.toLocaleString() }), ' 条'),
    el('div.sep'),
    el('span', null, el('b', { text: bytes(kb.bytes) })),
    el('div.sep'),
    el('span.faint', { style: 'font-size:11.5px', text: kb.lastDevice ? '最后写入来自 ' + kb.lastDevice : '还没有被写过' }),
    el('span.grow'),
    el('span.mono.faint', { style: 'font-size:10.5px', text: `GET /v1/kbs/${kb.id}/manifest` })));

  if (!data.entries.length) { body.appendChild(emptyKb(kb)); return; }

  // 筛选状态放在闭包里，不进全局 —— 它只对这一次渲染有意义。
  let category = '';
  let needle = '';
  const selected = new Set();

  const search = el('input.search.wide', { type: 'text', placeholder: '按 path 搜索' });
  const chips = el('div.chips');
  const table = el('div.table');
  const bulk = el('div', { class: 'hidden' });

  const drawChips = () => {
    clear(chips);
    chips.appendChild(el('button.chip' + (category === '' ? '.on' : ''), {
      text: `全部 ${data.entries.length.toLocaleString()}`,
      onClick: () => { category = ''; drawChips(); drawTable(); },
    }));
    for (const cat of data.categories) {
      chips.appendChild(el('button.chip' + (category === cat.name ? '.on' : ''), {
        text: `${cat.name} ${cat.count.toLocaleString()}`,
        onClick: () => { category = cat.name; drawChips(); drawTable(); },
      }));
    }
  };

  const drawBulk = () => {
    clear(bulk);
    bulk.className = selected.size ? 'strip' : 'hidden';
    if (!selected.size) return;
    append(bulk, [
      el('span', null, '已选 ', el('b', { text: String(selected.size) }), ' 条'),
      el('span.grow'),
      el('button.btn.btn-danger', {
        text: '批量删除',
        onClick: () => confirmDanger({
          title: `删除选中的 ${selected.size} 个条目？`,
          body: '这些条目会从服务器上永久消失。本地副本不受影响，但之后拉不回来了。',
          confirmLabel: `删除 ${selected.size} 条`,
          onConfirm: async () => {
            const result = await api(`/kbs/${encodeURIComponent(kb.id)}/entries/delete`, {
              method: 'POST',
              body: { paths: [...selected] },
            });
            toast(`已删除 ${result.deleted} 条` + (result.failed.length ? `，${result.failed.length} 条失败` : ''),
              result.failed.length > 0);
            route();
          },
        }),
      }),
      el('button.icon-btn', { onClick: () => { selected.clear(); drawTable(); } }, icon(ICON.close, 14)),
    ]);
  };

  const drawTable = () => {
    clear(table);
    const rows = data.entries.filter((entry) =>
      (!category || entry.path.startsWith(category + '/')) &&
      (!needle || entry.path.toLowerCase().includes(needle)));

    table.appendChild(el('div.th', { style: rowGrid() },
      el('span'), el('span', null, '路径 PATH'), el('span', null, 'HASH'),
      el('span.right', null, '体积'), el('span', null, '更新时间'), el('span')));

    if (!rows.length) {
      table.appendChild(el('div.empty', null,
        el('b', { text: `没有匹配「${needle}」的条目` }),
        el('p', null, '搜索只按 path 匹配——服务端不解析条目内容，正文里的词搜不到。'),
        el('button.btn', { text: '清除搜索', onClick: () => { search.value = ''; needle = ''; drawTable(); } })));
      drawBulk();
      return;
    }

    // 一次只挂 200 行，滚到底再挂下一批。三千个条目全渲染是三千个 DOM 节点，
    // 每次敲一下筛选框就重建一遍 —— 分批不是优化，是这一页能用的前提。
    let drawn = 0;
    let lastGroup = null;
    const sentinel = el('div', { style: 'height:1px' });

    const drawBatch = () => {
      const slice = rows.slice(drawn, drawn + PAGE_SIZE);
      for (const entry of slice) {
        const group = entry.path.split('/')[0];
        if (group !== lastGroup) {
          lastGroup = group;
          const stats = data.categories.find((c) => c.name === group);
          table.insertBefore(el('div.group', null,
            el('b', { text: group + '/' }),
            stats && el('span', { text: `${stats.count.toLocaleString()} 条 · ${bytes(stats.bytes)}` })), sentinel);
        }
        table.insertBefore(entryRow(kb, entry, selected, drawBulk), sentinel);
      }
      drawn += slice.length;
      if (drawn >= rows.length) {
        sentinel.textContent = '';
        observer.disconnect();
      }
    };

    const observer = new IntersectionObserver((items) => {
      if (items.some((i) => i.isIntersecting) && drawn < rows.length) drawBatch();
    }, { root: null, rootMargin: '400px' });

    table.appendChild(sentinel);
    drawBatch();
    observer.observe(sentinel);
    drawBulk();
  };

  search.addEventListener('input', () => { needle = search.value.trim().toLowerCase(); drawTable(); });

  body.appendChild(el('div', { style: 'display:flex; gap:12px; align-items:center; margin-top:16px; flex-wrap:wrap' },
    search, chips));
  body.appendChild(el('div.panel', { style: 'margin-top:12px; padding:6px 22px 14px' }, table));
  body.appendChild(bulk);
  drawChips();
  drawTable();
}

function rowGrid() {
  return 'grid-template-columns:32px minmax(0,1fr) 150px 84px 110px 96px';
}

function entryRow(kb, entry, selected, onSelectionChange) {
  const box = el('input', {
    type: 'checkbox',
    checked: selected.has(entry.path),
    onClick: (e) => {
      e.stopPropagation();
      if (box.checked) selected.add(entry.path); else selected.delete(entry.path);
      row.classList.toggle('on', box.checked);
      onSelectionChange();
    },
  });
  const row = el('div.tr' + (selected.has(entry.path) ? '.on' : ''), {
    style: rowGrid(),
    onClick: () => entryDrawer(kb, entry),
  },
    el('span', { style: 'display:grid; place-items:center' }, box),
    el('span', { style: 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap', text: entry.path }),
    el('span.mono.faint', { title: entry.hash, text: entry.hash.slice(0, 12) }),
    el('span.right.mono', { style: 'font-size:11.5px', text: bytes(entry.size) }),
    el('span.mono.faint', { style: 'font-size:11.5px', text: stamp(entry.updatedAtMs) }),
    el('span', { style: 'display:flex; gap:4px; justify-content:flex-end' },
      el('a.icon-btn', {
        title: '下载 zip',
        href: entryUrl(kb.id, entry.path),
        onClick: (e) => e.stopPropagation(),
      }, icon(ICON.download, 13)),
      el('button.icon-btn', {
        title: '删除',
        onClick: (e) => { e.stopPropagation(); deleteEntry(kb, entry); },
      }, icon(ICON.trash, 13))));
  return row;
}

function entryUrl(kbId, path) {
  const [category, ...rest] = path.split('/');
  return `/admin/api/kbs/${encodeURIComponent(kbId)}/entries/${encodeURIComponent(category)}/${encodeURIComponent(rest.join('/'))}`;
}

function deleteEntry(kb, entry) {
  confirmDanger({
    title: '删除这个条目？',
    body: el('span', null,
      el('span.mono', { text: entry.path }),
      ' 会从服务器上永久删除。本地副本不受影响 —— 但下一次「从远端拉取」会把它在本地也镜像掉。'),
    onConfirm: async () => {
      await api(entryUrl(kb.id, entry.path).replace('/admin/api', ''), { method: 'DELETE' });
      toast('已删除 ' + entry.path);
      route();
    },
  });
}

function emptyKb(kb) {
  return el('div.panel', { style: 'margin-top:16px' },
    el('div.empty', null,
      el('b', null, '这个库还是空的'),
      el('p', null, '它已经可以被绑定。在 app 里把项目绑定到 ',
        el('span.mono', { text: kb.id }),
        '，第一次推送后条目会出现在这里。服务端不解析条目内容，这里只会展示路径、hash、体积和时间。'),
      el('div', { style: 'display:inline-flex; gap:10px; align-items:center; font-size:11.5px' },
        el('span.mono.faint', { text: 'digest ' + (kb.digest || '').slice(0, 12) }),
        el('span.faint', null, '空库指纹（空串 sha256）'))));
}

function entryDrawer(kb, entry) {
  const wrap = el('div.drawer-wrap');
  const close = () => { dismiss(wrap); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  document.addEventListener('keydown', onKey);

  const [category, ...rest] = entry.path.split('/');
  const name = rest.join('/');
  const base = location.origin;
  const curl = `# 下载\ncurl -H "Authorization: Bearer $TOKEN" \\\n  -o "${name}.zip" \\\n  "${base}/v1/kbs/${kb.id}/entries/${category}/${name}"\n\n# 替换（带并发保护）\ncurl -X PUT \\\n  -H "Authorization: Bearer $TOKEN" \\\n  -H "X-Entry-Hash: <新 hash>" \\\n  -H 'If-Match: "${entry.hash}"' \\\n  --data-binary @"${name}.zip" \\\n  "${base}/v1/kbs/${kb.id}/entries/${category}/${name}"`;

  wrap.appendChild(el('aside.drawer', null,
    el('div.drawer-head', null,
      el('div.path', null,
        el('div', { text: category + '/' }),
        el('b', { text: name })),
      el('button.icon-btn', { onClick: close }, icon(ICON.close, 16))),
    el('div.drawer-body', null,
      el('span.tag', { text: category }),
      el('dl.kv-list', { style: 'margin-top:16px' },
        el('dt', null, 'hash'),
        el('dd', null, el('span.mono', { style: 'word-break:break-all', text: entry.hash }), copyable(entry.hash, 'hash')),
        el('dt', null, '体积'),
        el('dd', null, el('span.mono', { text: entry.size.toLocaleString() + ' B' }), ' （', bytes(entry.size), '）'),
        el('dt', null, '更新时间'),
        el('dd', null, el('span.mono', { text: stamp(entry.updatedAtMs, true) }),
          el('span.faint', { style: 'margin-left:6px; font-size:11px' }, '(updatedAtMs)')),
        el('dt', null, '写入设备'),
        el('dd', null, kb.lastDevice || '未上报',
          el('span.faint', { style: 'margin-left:6px; font-size:11px' }, '(X-Source-Device)'))),
      el('p.note', { style: 'margin-top:16px' },
        '这个 hash 是客户端算出来的。服务端只把它当不透明令牌存储和比对，从不自己计算，也不解析 zip 里的内容。'),
      el('div.btn-row', { style: 'margin-top:18px' },
        el('a.btn.btn-primary', { href: entryUrl(kb.id, entry.path), style: 'text-decoration:none' }, '下载 zip'),
        el('button.btn.btn-danger', { text: '删除', onClick: () => { close(); deleteEntry(kb, entry); } })),
      el('div', { style: 'margin-top:20px; font-size:10.5px; letter-spacing:.12em; color:var(--muted); margin-bottom:8px' }, 'CURL'),
      codeBlock(curl),
      el('p.note', { style: 'margin-top:8px' },
        'If-Match 不符 → 412 precondition_failed，响应里带上当前实际的 currentHash。'))));

  document.body.appendChild(wrap);
}
