import { S, route } from "./navigation.js";
import { api } from "./api.js";
import { clockNow, clear, pageHead, el, append, stamp, ago, icon, ICON } from "./view.js";
import { copyable, reportError, modal, toast, confirmDanger } from "./dialogs.js";

// ── 07-6 Token ─────────────────────────────────────────────────────────────

export async function renderTokens(body) {
  const data = await api('/tokens');
  S.refreshedAt = clockNow();
  clear(body);

  const head = pageHead('Token',
    el('span.tag', { text: '同步 API 凭据' }),
    el('span.grow'),
    !data.fromEnv && el('button.btn.btn-primary', { text: '+ 新建 token', onClick: () => createTokenModal() }));
  body.parentNode.insertBefore(head, body);

  if (data.fromEnv) {
    body.appendChild(el('div.hint-line', { style: 'margin-bottom:14px' },
      el('b', null, '这份列表由环境变量 AIW_KB_TOKENS 提供，是只读的。'),
      ' 配置文件里的 [[tokens]] 当前没有生效，在这里也改不了。去掉那个环境变量并重启，才能在后台管理它们。'));
  }

  const grid = 'grid-template-columns:minmax(0,1fr) 140px 110px minmax(0,1.2fr) 150px';
  const table = el('div.table');
  table.appendChild(el('div.th', { style: grid },
    el('span', null, '名称 / 用途'), el('span', null, '值'), el('span', null, '创建时间'),
    el('span', null, '最后使用'), el('span')));

  if (!data.tokens.length) {
    table.appendChild(el('div.empty', null,
      el('b', null, '一个 token 都没有'),
      el('p', null, '没有 token，app 就连不上这台服务器。新建一个，然后把它填进 设置 → 知识库同步。')));
  }

  for (const token of data.tokens) {
    const valueSlot = el('span.mono.faint', { style: 'cursor:pointer', text: token.prefix + '…' });
    valueSlot.addEventListener('click', async () => {
      if (valueSlot.dataset.shown) return;
      try {
        const full = await api(`/tokens/${encodeURIComponent(token.id)}/reveal`);
        clear(valueSlot);
        valueSlot.dataset.shown = '1';
        valueSlot.style.cursor = 'auto';
        append(valueSlot, [el('span', { style: 'word-break:break-all', text: full.value }), copyable(full.value, 'token')]);
      } catch (e) { reportError(e); }
    });
    valueSlot.title = '点击显示全文';

    table.appendChild(el('div.tr', { style: grid },
      el('span', null,
        el('span', { text: token.name }),
        token.fromEnv ? el('span.tag', { style: 'margin-left:6px' }, '环境变量') : null),
      valueSlot,
      el('span.mono.faint', { style: 'font-size:11.5px', text: token.createdAtMs ? stamp(token.createdAtMs) : '—' }),
      el('span', { style: 'font-size:11.5px' },
        token.lastUsedAtMs
          ? el('span', null, ago(token.lastUsedAtMs),
              token.lastUsedDevice ? el('span.faint', { text: ' · ' + token.lastUsedDevice }) : null)
          : el('span.faint', null, '从未（或重启前）')),
      el('span', { style: 'display:flex; gap:6px; justify-content:flex-end' },
        token.fromEnv ? el('span.faint', { style: 'font-size:11.5px' }, '不可编辑') : [
          el('button.btn', { text: '改名', onClick: () => renameTokenModal(token) }),
          el('button.btn.btn-danger', { text: '吊销', onClick: () => revokeTokenModal(token) }),
        ])));
  }

  body.appendChild(el('div.panel', { style: 'padding:6px 22px 14px' }, table));

  body.appendChild(el('div.grid-2', { style: 'margin-top:16px' },
    el('div.panel', null,
      el('h3', null, '轮换一个 token（不中断任何机器）'),
      rotationStep('1 · 新建', '生成新 token，旧的先留着，新旧并存。'),
      rotationStep('2 · 逐台换', '在每台机器的 app 设置里换成新 token。'),
      rotationStep('3 · 核对', '看上面的「最后使用」，确认旧 token 不再被用到。'),
      rotationStep('4 · 吊销旧的', '吊销后仍用旧 token 的机器会立刻开始报 401。')),
    el('div.panel', null,
      el('h3', null, '为什么这里能看到全文？'),
      el('p.note', null,
        'token 是明文存在配置文件 ', el('span.mono', { text: data.configPath }),
        ' 里的——它必须能和客户端递过来的值逐字节比对，而这台服务器通常就在你自己的网络里。',
        '保护它的是文件权限，不是加密：Linux 上应当是 ', el('span.mono', null, '600'), '（维护页的健康自检会检查这一条）。'),
      el('p.note', { style: 'margin-top:10px' },
        '所以列表默认只显示前缀，点一下才展开——这是为了让这一页可以被截图，不是因为服务端也不知道。'),
      el('p.note', { style: 'margin-top:10px' },
        '改动立即生效，', el('b', null, '不需要重启'), '：token 是每个请求现读的。'))));
}

function rotationStep(title, text) {
  return el('div', { style: 'padding:9px 0; border-bottom:1px solid var(--border-soft)' },
    el('div', { style: 'font:600 12px var(--sans); color:var(--accent)', text: title }),
    el('div.note', { style: 'margin-top:3px', text: text }));
}

function createTokenModal() {
  modal((close) => {
    const name = el('input', { type: 'text', placeholder: '阳台的 iPad' });
    const create = el('button.btn.btn-primary', {
      text: '生成',
      onClick: async () => {
        create.disabled = true;
        try {
          const made = await api('/tokens', { method: 'POST', body: { name: name.value.trim() } });
          close();
          showNewToken(made);
        } catch (e) { create.disabled = false; reportError(e); }
      },
    });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') create.click(); });
    return el('div', null,
      el('h3', null, '新建 token'),
      el('p', null, '起一个能认出机器的名字。「最后使用」那一列会按名字告诉你哪台还在用它。'),
      el('div.field', null, el('label', null, '名称 / 用途'), name),
      el('div.foot', null,
        el('button.btn', { text: '取消', onClick: close }),
        create));
  });
}

function showNewToken(made) {
  modal((close) => el('div', null,
    el('div', { style: 'display:flex; align-items:center; gap:9px; margin-bottom:12px; color:var(--ok)' },
      icon(ICON.ok, 16),
      el('b', { style: 'font:600 15px var(--serif); color:var(--ink)', text: `「${made.name}」已创建` })),
    el('div', {
      style: 'background:var(--code-bg); color:var(--code-ink); padding:16px; font:500 14px var(--mono); word-break:break-all',
      text: made.value,
    }),
    el('div.btn-row', { style: 'margin-top:12px' },
      el('button.btn.btn-primary', {
        text: '复制',
        onClick: async () => {
          try { await navigator.clipboard.writeText(made.value); toast('token 已复制'); }
          catch { toast('浏览器不让复制，请手动选中', true); }
        },
      })),
    el('p', { style: 'margin-top:16px' },
      '现在就把它粘进那台设备的 app 设置里。列表里默认只显示前缀，但它是明文存在配置文件里的，',
      el('b', null, '以后随时可以回来点开看'), '——丢了不用重发。'),
    el('div.foot', null, el('button.btn', { text: '完成', onClick: () => { close(); route(); } })))
  );
}

function renameTokenModal(token) {
  modal((close) => {
    const name = el('input', { type: 'text', value: token.name });
    return el('div', null,
      el('h3', null, '改名'),
      el('div.field', null, el('label', null, '名称 / 用途'), name),
      el('div.foot', null,
        el('button.btn', { text: '取消', onClick: close }),
        el('button.btn.btn-primary', {
          text: '保存',
          onClick: async () => {
            try {
              await api(`/tokens/${encodeURIComponent(token.id)}`, { method: 'PATCH', body: { name: name.value.trim() } });
              close(); toast('已改名'); route();
            } catch (e) { reportError(e); }
          },
        })));
  });
}

function revokeTokenModal(token) {
  confirmDanger({
    title: `吊销「${token.name}」？`,
    body: el('span', null,
      '使用该 token 的机器会', el('b', null, '立刻'),
      '开始收到 401，同步会中断，直到你在那台机器上换成新 token。已经推上来的数据不受影响。',
      token.lastUsedAtMs
        ? el('span', null, el('br'), el('br'), el('b', null, '最后使用：'), ago(token.lastUsedAtMs),
            token.lastUsedDevice ? ' · ' + token.lastUsedDevice : '', '——它看起来还在被使用。')
        : null),
    confirmLabel: '吊销 token',
    onConfirm: async () => {
      await api(`/tokens/${encodeURIComponent(token.id)}`, { method: 'DELETE' });
      toast('已吊销');
      route();
    },
  });
}
