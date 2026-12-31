import { el, clear, icon, ICON, append } from "./view.js";
import { S, go } from "./navigation.js";
import { api, boot } from "./api.js";
import { codeBlock } from "./dialogs.js";

// ── 07-1 登录 ──────────────────────────────────────────────────────────────

export function loginView() {
  const user = el('input', { type: 'text', value: S.username || 'admin', autocomplete: 'username' });
  const pass = el('input', { type: 'password', autocomplete: 'current-password' });
  const errorSlot = el('div');
  const submit = el('button.btn.btn-primary.btn-block', { text: '登录' });

  const doLogin = async () => {
    clear(errorSlot);
    submit.disabled = true;
    try {
      await api('/login', {
        method: 'POST',
        body: { username: user.value, password: pass.value },
        noAuthRedirect: true,
      });
      await boot();
      if (S.returnTo) { const to = S.returnTo; S.returnTo = ''; go(to); }
      else go('#/overview');
    } catch (e) {
      // 用户名和密码分不清是哪个错了 —— 服务端不说，这里也不猜。
      errorSlot.appendChild(el('div.error-line', null,
        e.code === 'locked_out' ? icon(ICON.warn, 13) : null,
        el('span', { text: e.message || '登录失败' })));
      pass.value = '';
      pass.focus();
    } finally {
      submit.disabled = false;
    }
  };
  submit.addEventListener('click', doLogin);
  for (const field of [user, pass]) {
    field.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
  }

  const probe = el('div.probe', null, el('span.dot'), el('span', null, '正在探测服务器…'));
  fetch('/health', { cache: 'no-store' })
    .then((r) => r.json())
    .then((health) => {
      clear(probe);
      append(probe, [
        el('span.dot.ok.live'),
        el('span', { text: '服务器可达' }),
        el('span.mono.faint', { text: `GET /health · 200 · ${health.service} ${health.version}` }),
      ]);
    })
    .catch(() => {
      clear(probe);
      append(probe, [el('span.dot.err'), el('span', null, '服务器不可达——地址对吗？')]);
    });

  const card = el('div.card', null,
    el('h2', null, '解锁管理后台'),
    el('p.sub', null, '这是服务器管理后台的账户，在配置文件的 ',
      el('span.mono', null, '[admin]'), ' 段里。它与 app 里填的同步 token 不是一回事。'),
    errorSlot,
    el('div.field', null, el('label', null, '用户名'), user),
    el('div.field', null, el('label', null, '密码'),
      el('div.with-suffix', null, pass,
        el('button', {
          type: 'button', title: '显示密码',
          onClick: () => { pass.type = pass.type === 'password' ? 'text' : 'password'; },
        }, icon(ICON.eye, 15)))),
    submit);

  const disabled = !S.adminConfigured
    ? el('div.card', { style: 'margin-top:14px' },
        el('h2', null, '管理后台还没有账户'),
        el('p.sub', null, '配置文件里没有 ', el('span.mono', null, '[admin]'),
          ' 段，所以这个后台是关着的。加上下面两行然后重启服务：'),
        codeBlock('[admin]\nusername = "admin"\npassword = "换成你自己的密码"'))
    : null;

  return el('div.login-wrap', null,
    el('div.login', null,
      el('div.login-brand', null, el('b', null, 'Simple AI Writer'), el('span', null, 'KB SERVER · 管理后台')),
      S.anonymous ? anonymousCard() : card,
      disabled,
      probe));
}

/**
 * 匿名模式下的登录页变体（设计稿 07-1b）。
 *
 * 这里不要求密码，是因为 allow_anonymous 关掉的是整台服务器的鉴权 —— 同步 API
 * 已经对所有人敞开了，再给后台上一把锁，只是在没有墙的房子上锁一扇门。
 */
function anonymousCard() {
  return el('div.card', { style: 'border-left:3px solid var(--err)' },
    el('div', { style: 'display:flex; align-items:center; gap:9px; margin-bottom:10px; color:var(--err)' },
      icon(ICON.warn, 15),
      el('b', { style: 'font:600 15px var(--serif)' }, '该服务器未启用鉴权')),
    el('p.sub', null, '它以 ', el('span.mono', null, 'allow_anonymous = true'),
      ' 启动——任何能访问它的人都能读写全部知识库。除非它只监听 ',
      el('span.mono', null, '127.0.0.1'), ' 或在可信内网里，否则请立刻关掉。'),
    codeBlock('[server]\nallow_anonymous = false'),
    el('button.btn.btn-block', {
      style: 'margin-top:14px',
      text: '仍然进入（无需登录）',
      onClick: async () => { S.anonymousAck = true; await boot(); go('#/overview'); },
    }));
}
