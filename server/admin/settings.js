import { S, route } from "./navigation.js";
import { api, setOffline } from "./api.js";
import { clockNow, clear, pageHead, el, append, icon, ICON } from "./view.js";
import { copyable, toast, reportError, modal, codeBlock } from "./dialogs.js";

// ── 07-9 配置 ──────────────────────────────────────────────────────────────

export async function renderConfig(body) {
  const data = await api('/config');
  S.refreshedAt = clockNow();
  clear(body);

  const head = pageHead('配置',
    el('span.tag', { text: 'aiw-kb.toml' }),
    el('span.grow'),
    el('button.btn', { text: '查看原始 TOML', onClick: () => rawTomlModal(data.file) }));
  body.parentNode.insertBefore(head, body);

  const origin = {
    'cli': '来自 --config',
    'env': '来自 AIW_KB_CONFIG',
    'next-to-exe': '可执行文件同目录',
    'system-default': '系统默认位置',
  }[data.file.origin] || data.file.origin;

  body.appendChild(el('div.strip', null,
    el('div.kv', { style: 'min-width:0' },
      el('label', null, '配置文件'),
      el('div', null, el('span', { style: 'word-break:break-all', text: data.file.path }), copyable(data.file.path, '路径'))),
    el('div.sep'),
    el('div.kv', null, el('label', null, '来源'), el('div', { text: origin })),
    el('div.sep'),
    el('div.kv', null, el('label', null, '可写'),
      el('div', null, data.file.writable
        ? el('span', { style: 'color:var(--ok)' }, '是')
        : el('span', { style: 'color:var(--err)' }, '否——这里保存不了')))));

  if (data.file.error) {
    body.appendChild(el('div.notice.error', { style: 'margin-top:14px' },
      el('b', null, '配置文件解析失败，服务正在用默认值运行'),
      el('p', { text: data.file.error })));
  }

  // 待保存的改动。收在这里而不是每改一格就写一次盘：一次保存是一个用户动作，
  // 写一半再失败，会把文件留在没人要求过的状态。
  const pending = new Map();
  const saveBar = el('div', { class: 'hidden' });

  const drawSaveBar = () => {
    clear(saveBar);
    if (!pending.size) { saveBar.className = 'hidden'; return; }
    saveBar.className = 'save-bar';
    const restartKeys = [...pending.keys()]
      .map((key) => data.rows.find((r) => r.key === key))
      .filter((row) => row && row.needsRestart)
      .map((row) => row.label);
    append(saveBar, [
      el('b', { style: 'font-size:12.5px', text: `${pending.size} 项待保存` }),
      restartKeys.length
        ? el('span.faint', { style: 'font-size:11.5px', text: '其中需要重启才生效：' + restartKeys.join('、') })
        : null,
      el('span.grow'),
      el('button.btn', { text: '放弃', onClick: () => route() }),
      el('button.btn.btn-primary', {
        text: '保存到配置文件',
        disabled: !data.file.writable,
        onClick: () => saveConfig(pending, body),
      }),
    ]);
  };

  const panel = el('div.panel', { style: 'margin-top:16px' });
  for (const row of data.rows) {
    panel.appendChild(configRow(row, pending, drawSaveBar));
  }

  body.appendChild(panel);
  body.appendChild(saveBar);
  body.appendChild(el('p.note', { style: 'margin-top:14px' }, data.restartHint));
}

function configRow(row, pending, onChange) {
  const locked = row.source === 'env';
  const node = el('div.conf-row' + (locked ? '.locked' : ''));

  let control;
  if (row.kind === 'bool') {
    const toggle = el('button.toggle' + (row.value ? '.on' : ''), { disabled: locked }, el('i'));
    toggle.addEventListener('click', () => {
      if (locked) return;
      const next = !toggle.classList.contains('on');
      toggle.classList.toggle('on', next);
      pending.set(row.key, next);
      onChange();
    });
    control = toggle;
  } else if (row.kind === 'password') {
    const input = el('input', { type: 'password', value: row.value || '', disabled: locked, autocomplete: 'new-password' });
    input.addEventListener('input', () => { pending.set(row.key, input.value); onChange(); });
    control = el('div.with-suffix', null, input,
      el('button', {
        type: 'button', title: '显示',
        onClick: () => { input.type = input.type === 'password' ? 'text' : 'password'; },
      }, icon(ICON.eye, 15)));
  } else {
    const input = el('input', {
      type: row.kind === 'number' ? 'number' : 'text',
      value: row.value === null || row.value === undefined ? '' : String(row.value),
      disabled: locked,
    });
    input.addEventListener('input', () => {
      pending.set(row.key, row.kind === 'number' ? Number(input.value) : input.value);
      onChange();
    });
    control = input;
  }

  append(node, [
    el('div.key', null,
      el('b', { text: row.label }),
      row.key,
      el('div.help', { text: row.help }),
      el('div.default', { text: '默认 ' + JSON.stringify(row.default) })),
    el('div.value', null,
      control,
      locked
        ? el('div.help', { style: 'color:var(--accent)' },
            '被环境变量 ', el('span.mono', { text: row.envVar }),
            ' 覆盖，配置文件里的值当前', el('b', null, '没有生效'), '。要在这里改，先去掉那个环境变量并重启。')
        : null,
      row.needsRestart && !locked
        ? el('div.help', null, '改这一项需要', el('b', null, '重启服务'), '才生效。')
        : null),
    el('div', { style: 'display:flex; justify-content:flex-end' },
      el('span.src.' + row.source, null,
        row.source === 'env' ? icon(ICON.token, 11) : null,
        { default: '默认', file: '配置文件', env: '环境变量覆盖' }[row.source] || row.source)),
  ]);
  return node;
}

async function saveConfig(pending, body) {
  try {
    const result = await api('/config', { method: 'PUT', body: { updates: Object.fromEntries(pending) } });
    toast(`已写入配置文件（${result.changed} 项）`);
    if (result.reloadError) toast('重新加载失败：' + result.reloadError, true);
    pending.clear();
    await route();
    if (result.needsRestart.length) {
      const banner = el('div.notice', { style: 'margin-bottom:14px' },
        el('b', { text: `已保存，其中 ${result.needsRestart.length} 项需要重启服务才生效：${result.needsRestart.join('、')}` }),
        el('p', null, '「重启服务」只是让这个进程干净地退出——只有在 systemd / Docker 等会自动把它拉起来的方式下才有用。裸跑的话，退出就是退出。'),
        el('button.btn', { text: '重启服务', onClick: restartServer }));
      const target = document.querySelector('.page-body');
      if (target) target.insertBefore(banner, target.firstChild);
    }
  } catch (e) { reportError(e); }
}

async function restartServer() {
  try {
    await api('/restart', { method: 'POST' });
  } catch { /* 连接会在重启时断掉，这是预期 */ }
  setOffline(true);
  toast('已请求重启，正在等待服务回来…');
}

function rawTomlModal(file) {
  modal((close) => el('div', null,
    el('h3', null, '原始 TOML'),
    el('p', null, '只读。后台保存时走 ', el('span.mono', null, 'toml_edit'),
      '，你手写的注释和排版都会原样保留。'),
    el('div', { style: 'max-height:52vh; overflow:auto' }, codeBlock(file.text || '（文件是空的）')),
    el('div.foot', null, el('button.btn', { text: '关闭', onClick: close }))), true);
}
