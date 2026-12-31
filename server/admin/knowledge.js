import { S, go, route } from "./navigation.js";
import { api } from "./api.js";
import { clockNow, clear, el, pageHead, bytes, stamp, append } from "./view.js";
import { modal, toast, reportError, confirmDanger } from "./dialogs.js";

// ── 07-3 知识库列表 ────────────────────────────────────────────────────────

export async function renderKbs(body) {
  const data = await api('/kbs');
  S.refreshedAt = clockNow();
  clear(body);

  const total = data.kbs.reduce((sum, kb) => sum + (kb.bytes || 0), 0);
  const search = el('input.search', { type: 'text', placeholder: '搜索名称或 id' });
  const sort = el('select.compact', null,
    el('option', { value: 'updated', text: '最近更新' }),
    el('option', { value: 'name', text: '名称' }),
    el('option', { value: 'bytes', text: '体积' }));

  const head = pageHead('知识库',
    el('span.tag', { text: `${data.kbs.length} 个 · ${bytes(total)}` }),
    el('span.grow'),
    search, sort,
    el('button.btn.btn-primary', { text: '+ 新建知识库', onClick: () => createKbModal() }));
  body.parentNode.insertBefore(head, body);

  const list = el('div.rows');
  const draw = () => {
    clear(list);
    const needle = search.value.trim().toLowerCase();
    let rows = data.kbs.filter((kb) =>
      !needle || kb.name.toLowerCase().includes(needle) || kb.id.toLowerCase().includes(needle));
    const mode = sort.value;
    rows.sort((a, b) => mode === 'name' ? a.name.localeCompare(b.name, 'zh')
      : mode === 'bytes' ? b.bytes - a.bytes
      : b.updatedAtMs - a.updatedAtMs);

    if (!data.kbs.length) { list.appendChild(emptyKbs()); return; }
    if (!rows.length) {
      list.appendChild(el('div.empty', null,
        el('b', { text: `没有匹配「${search.value.trim()}」的知识库` }),
        el('button.btn', { text: '清除搜索', onClick: () => { search.value = ''; draw(); } })));
      return;
    }
    for (const kb of rows) list.appendChild(kbRow(kb));
  };
  search.addEventListener('input', draw);
  sort.addEventListener('change', draw);
  draw();

  body.appendChild(list);
  body.appendChild(el('p.note', { style: 'margin-top:12px' },
    '行数据 ← GET /admin/api/kbs · 名称=kb.name · id=kb.id · 条目=kb.entryCount · 更新=kb.updatedAtMs · 设备=kb.lastDevice（可缺失）'));
}

function kbRow(kb) {
  return el('div.row', null,
    el('div.grow', { style: 'min-width:0' },
      el('div.title', null,
        el('b', { text: kb.name }),
        el('span.id', { text: kb.id })),
      el('div.meta', null,
        el('span', null, el('b', { text: String(kb.entryCount) }), ' 条'),
        el('span', null, el('b', { text: bytes(kb.bytes) })),
        el('span', null, '最后更新 ',
          el('span.mono', { text: kb.updatedAtMs ? stamp(kb.updatedAtMs) : '—' }),
          ' · ',
          kb.lastDevice
            ? el('span', { text: '来自 ' + kb.lastDevice })
            : el('span.faint', null, '设备未上报')),
        kb.digest && el('span.mono', { title: kb.digest, text: 'digest ' + kb.digest.slice(0, 8) }))),
    el('div.actions', null,
      el('button.btn', { text: '打开', onClick: () => go('#/kbs/' + encodeURIComponent(kb.id)) }),
      el('button.btn', { text: '重命名', onClick: () => renameKbModal(kb) }),
      el('button.btn.btn-danger', { text: '删除', onClick: () => deleteKbModal(kb) })));
}

function emptyKbs() {
  return el('div.empty', null,
    el('b', null, '这台服务器上还没有知识库'),
    el('div.steps', null,
      el('div.step', null, el('i', null, '1'), '在 Simple AI Writer 里打开 设置 → 知识库同步，填入这台服务器的地址和一个同步 token'),
      el('div.step', null, el('i', null, '2'), '新建或选择一个知识库，把当前项目绑定到它'),
      el('div.step', null, el('i', null, '3'), '第一次「推送到远端」之后，它就会出现在这里')),
    el('button.btn.btn-primary', { text: '也可以直接在这里新建', onClick: () => createKbModal() }));
}

/**
 * 服务端 `slug_for_kb_name` 的预览。
 *
 * 名字里一个 ASCII 字符都没有时，服务端用的是 `kb-<名称摘要前 6 位>`——那要算
 * sha256，这里不算：预览一个算错的 id 比不预览更糟。这种情况直接说明它会长什么样。
 */
function slugPreview(name) {
  let out = '', lastDash = false;
  for (const ch of name.toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) { out += ch; lastDash = false; }
    else if (!lastDash && out) { out += '-'; lastDash = true; }
  }
  out = out.replace(/-+$/, '').slice(0, 48);
  return out || null;
}

function createKbModal() {
  modal((close) => {
    const name = el('input', { type: 'text', placeholder: '东海奇谭' });
    const id = el('input', { type: 'text', placeholder: 'ascii-slug', autocomplete: 'off' });
    const preview = el('div.note', { style: 'margin-top:6px' });
    const errorSlot = el('div');
    const update = () => {
      clear(preview);
      const chosen = id.value.trim() || slugPreview(name.value.trim());
      if (chosen) {
        append(preview, ['将创建为 ', el('span.mono', { text: chosen })]);
      } else if (name.value.trim()) {
        append(preview, ['将创建为 ', el('span.mono', null, 'kb-<名称摘要>'),
          el('span.faint', null, '　（名称里没有 ASCII 字符，id 由服务端按名称生成）')]);
      }
    };
    name.addEventListener('input', update);
    id.addEventListener('input', update);
    update();

    const create = el('button.btn.btn-primary', {
      text: '创建',
      onClick: async () => {
        clear(errorSlot);
        create.disabled = true;
        try {
          const kb = await api('/kbs', {
            method: 'POST',
            body: { name: name.value.trim(), id: id.value.trim() || undefined },
          });
          close();
          toast(`已创建「${kb.name}」`);
          go('#/kbs/' + encodeURIComponent(kb.id));
        } catch (e) {
          create.disabled = false;
          errorSlot.appendChild(el('div.error-line', null,
            el('b.mono', { text: e.code }), ' ', el('span', { text: e.message })));
        }
      },
    });

    return el('div', null,
      el('h3', null, '新建知识库'),
      errorSlot,
      el('div.field', null, el('label', null, '显示名'), name),
      el('div.field', null,
        el('label', null, 'ID（可选，留空由服务端生成）'), id, preview),
      el('div.foot', null,
        el('button.btn', { text: '取消', onClick: close }),
        create));
  });
}

function renameKbModal(kb) {
  modal((close) => {
    const name = el('input', { type: 'text', value: kb.name });
    return el('div', null,
      el('h3', null, '重命名'),
      el('p', null, '只改显示名。', el('b', null, 'id 不能改'),
        '——它是每台机器的绑定地址和每个 URL 的一部分，改掉等于把所有机器悄悄解绑。'),
      el('div.field', null, el('label', null, '显示名'), name),
      el('div.field', null, el('label', null, 'ID（不可改）'),
        el('div.mono.faint', { text: kb.id })),
      el('div.foot', null,
        el('button.btn', { text: '取消', onClick: close }),
        el('button.btn.btn-primary', {
          text: '保存',
          onClick: async () => {
            try {
              await api('/kbs/' + encodeURIComponent(kb.id), { method: 'PATCH', body: { name: name.value } });
              close();
              toast('已改名');
              route();
            } catch (e) { reportError(e); }
          },
        })));
  });
}

function deleteKbModal(kb) {
  confirmDanger({
    title: `删除「${kb.name}」？`,
    body: el('span', null,
      '服务器上这 ', el('b', { text: String(kb.entryCount) }), ' 个条目（',
      el('b', { text: bytes(kb.bytes) }), '）会被永久删除，', el('b', null, '没有回收站'),
      '。这不会影响任何一台机器上的本地副本——但之后它们再也拉不回来了。'),
    typeToConfirm: kb.id,
    confirmLabel: '永久删除',
    onConfirm: async () => {
      await api('/kbs/' + encodeURIComponent(kb.id), { method: 'DELETE' });
      toast(`已删除「${kb.name}」`);
      go('#/kbs');
    },
  });
}
