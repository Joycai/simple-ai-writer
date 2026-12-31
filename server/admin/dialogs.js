import { el, icon, ICON, append } from "./view.js";
import { ApiError } from "./api.js";

// ── toast / 模态 ───────────────────────────────────────────────────────────

/**
 * 带退场地移走一个浮层：加 `.closing`，动画/过渡放完再从 DOM 里摘掉。
 *
 * 收尾**不能**用一个写死的 setTimeout 对齐 CSS 里的时长：`prefers-reduced-motion`
 * 把全站动画压到 .01ms（app.css 末尾那条覆盖），那时候固定等待会让一个已经
 * 看不见的节点又挡上几百毫秒。所以听 animationend / transitionend，
 * 另留一个兜底 —— 标签页在后台时动画根本不跑，那两个事件一个都不会来。
 */
export function dismiss(node) {
  if (node.classList.contains('closing')) return;
  node.classList.add('closing');
  const done = () => node.remove();
  node.addEventListener('animationend', done, { once: true });
  node.addEventListener('transitionend', done, { once: true });
  setTimeout(done, 400);
}

export function toast(message, bad) {
  const host = document.getElementById('toasts');
  const node = el('div.toast' + (bad ? '.bad' : ''), null,
    icon(bad ? ICON.warn : ICON.ok, 14),
    el('span', { text: message }));
  host.appendChild(node);
  setTimeout(() => dismiss(node), 4000);
}

export function reportError(e) {
  if (e instanceof ApiError && e.status === 401) return;
  toast((e && e.message) || '出错了', true);
}

/** 一个模态。`build(close)` 返回内容节点。 */
export function modal(build, wide) {
  const backdrop = el('div.backdrop');
  const close = () => { dismiss(backdrop); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const panel = el('div.modal' + (wide ? '.wide' : ''));
  append(panel, [build(close)]);
  backdrop.appendChild(panel);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(backdrop);
  const first = panel.querySelector('input, button');
  if (first) first.focus();
  return close;
}

/**
 * 破坏性操作的确认框。
 *
 * `typeToConfirm` 存在时，按钮一直禁用到用户把那个字面量敲进去 —— 删掉一个知识库
 * 没有回收站，而"确定吗"这三个字挡不住任何人。
 */
export function confirmDanger({ title, body, typeToConfirm, confirmLabel, onConfirm }) {
  modal((close) => {
    const input = typeToConfirm
      ? el('input', { type: 'text', placeholder: typeToConfirm, autocomplete: 'off' })
      : null;
    const go = el('button.btn.btn-solid-danger', {
      text: confirmLabel || '删除',
      disabled: !!typeToConfirm,
      onClick: async () => {
        go.disabled = true;
        try { await onConfirm(); close(); }
        catch (e) { go.disabled = false; reportError(e); }
      },
    });
    if (input) {
      input.addEventListener('input', () => { go.disabled = input.value.trim() !== typeToConfirm; });
    }
    return el('div', null,
      el('h3', { text: title }),
      el('p', null, body),
      input && el('div.field', null,
        el('label', null, '输入 ', el('span.mono', { text: typeToConfirm }), ' 以确认：'),
        input),
      el('div.foot', null,
        el('button.btn', { text: '取消', onClick: close }),
        go));
  });
}

export function copyable(text, label) {
  return el('button.icon-btn', {
    title: '复制',
    onClick: async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(text);
        toast((label || '内容') + '已复制');
      } catch {
        toast('浏览器不让复制，请手动选中', true);
      }
    },
  }, icon(ICON.copy, 13));
}

export function codeBlock(text) {
  return el('div.code', null,
    el('button', { text: '复制', onClick: async () => {
      try { await navigator.clipboard.writeText(text); toast('已复制'); }
      catch { toast('浏览器不让复制，请手动选中', true); }
    } }),
    text);
}
