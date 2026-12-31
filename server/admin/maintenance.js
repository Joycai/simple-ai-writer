import { S, route } from "./navigation.js";
import { api } from "./api.js";
import { clockNow, clear, pageHead, refreshButton, el, bytes, stamp } from "./view.js";
import { copyable, codeBlock, toast, reportError } from "./dialogs.js";

// ── 07-8 维护与备份 ────────────────────────────────────────────────────────

export async function renderMaintenance(body) {
  const data = await api('/maintenance');
  S.refreshedAt = clockNow();
  clear(body);

  const head = pageHead('维护与备份', ...refreshButton(() => route()));
  body.parentNode.insertBefore(head, body);

  const disk = data.disk;
  const used = disk.totalBytes - disk.availableBytes;
  const usedPercent = disk.totalBytes ? Math.round(used / disk.totalBytes * 100) : 0;
  const low = disk.totalBytes && disk.availableBytes * 10 < disk.totalBytes;
  const biggest = Math.max(1, ...disk.byKb.map((k) => k.bytes));

  const diskPanel = el('div.panel', null,
    el('h3', null, '磁盘'),
    el('div', { style: 'display:flex; align-items:center; gap:6px; margin-bottom:12px' },
      el('span.mono.faint', { style: 'font-size:11.5px; word-break:break-all', text: disk.path }),
      copyable(disk.path, '路径')),
    el('div.bar' + (low ? '.err' : ''), null, el('i', { style: `width:${usedPercent}%` })),
    el('div', { style: 'display:flex; justify-content:space-between; margin-top:8px; font-size:11.5px' },
      el('span', null, '已用 ', el('b', { text: bytes(used) })),
      el('span', { class: low ? 'right' : 'right' }, '剩余 ',
        el('b', { style: low ? 'color:var(--err)' : '', text: `${bytes(disk.availableBytes)}（${100 - usedPercent}%）` }))),
    el('div', { style: 'margin-top:18px; font-size:10.5px; letter-spacing:.12em; color:var(--muted)' }, '按库占用'),
    disk.byKb.length
      ? disk.byKb.map((kb) => el('div', { style: 'display:flex; align-items:center; gap:10px; margin-top:9px; font-size:11.5px' },
          el('span', { style: 'flex:none; width:130px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap', text: kb.name }),
          el('div.bar', { style: 'flex:1' }, el('i', { style: `width:${Math.round(kb.bytes / biggest * 100)}%` })),
          el('span.mono.faint', { style: 'flex:none; width:70px; text-align:right', text: bytes(kb.bytes) })))
      : el('p.note', { style: 'margin-top:8px' }, '还没有任何知识库。'),
    disk.configBytes
      ? el('div', { style: 'display:flex; align-items:center; gap:10px; margin-top:9px; font-size:11.5px' },
          el('span.faint', { style: 'flex:none; width:130px', text: '配置备份' }),
          el('div.bar', { style: 'flex:1' }, el('i', { style: `width:${Math.round(disk.configBytes / Math.max(biggest, disk.configBytes) * 100)}%` })),
          el('span.mono.faint', { style: 'flex:none; width:70px; text-align:right', text: bytes(disk.configBytes) }))
      : null,
    el('p.note', { style: 'margin-top:14px' },
      '「已用 / 剩余」是整个分区的，不只是这个服务的数据——写满的是分区，不是目录。'));

  const backupPanel = el('div.panel', null,
    el('h3', null, '备份'),
    el('p.note', null,
      '把整个数据目录打成 tar.gz 下载。', el('b', null, '不需要停机'),
      '：每个条目都是靠 rename 提交的，所以归档里不可能出现半个文件。'),
    el('p.note', { style: 'margin-top:8px' },
      '备份期间也不加锁——一个正在被推送的知识库可能被拍到"一半旧一半新"的状态。为一次几分钟的归档阻塞全部同步，是更差的交易。'),
    el('div.btn-row', { style: 'margin-top:14px' },
      el('a.btn.btn-primary', { href: '/admin/api/backup.tar.gz', style: 'text-decoration:none' },
        `下载 data.tar.gz（约 ${bytes(disk.dataBytes)} 未压缩）`)),
    el('div', { style: 'margin-top:16px; font-size:10.5px; letter-spacing:.12em; color:var(--muted); margin-bottom:8px' },
      '命令行版本（原样可复制）'),
    codeBlock(`tar -czf aiw-kb-$(date +%F).tar.gz -C "${disk.path}" .`));

  const strayBytes = data.strays.reduce((sum, s) => sum + s.size, 0);
  const tmpPanel = el('div.panel', null,
    el('h3', null, 'tmp/ 残留',
      el('span.grow'),
      el('span.faint', { style: 'font-weight:400; font-size:11px', text: `${data.strays.length} 个 · ${bytes(strayBytes)}` })),
    data.strays.length
      ? [
          el('p.note', null, '中断上传留下的暂存。',
            el('b', null, '可随时清空，不含任何已提交的数据'),
            '——一个暂存文件只会被提交它的那次 rename 读到，还留在那里就说明写它的进程已经没了。'),
          el('div.code', { style: 'margin-top:12px; max-height:150px; overflow:auto' },
            data.strays.map((s) => s.rel).join('\n')),
          el('button.btn', {
            style: 'margin-top:12px',
            text: '清空全部 tmp/',
            onClick: async (e) => {
              e.target.disabled = true;
              try {
                const result = await api('/maintenance/clear-tmp', { method: 'POST' });
                toast(`已清空 tmp/，回收 ${bytes(result.bytes)}`);
                route();
              } catch (err) { reportError(err); e.target.disabled = false; }
            },
          }),
        ]
      : el('p.note', null, '干净的。没有中断的上传留下暂存文件。'));

  const dupBytes = data.duplicates.reduce((sum, d) => sum + d.losers.reduce((s, l) => s + l.size, 0), 0);
  const dupCount = data.duplicates.reduce((sum, d) => sum + d.losers.length, 0);
  const dupPanel = el('div.panel', null,
    el('h3', null, '重复 zip',
      el('span.grow'),
      el('span.faint', { style: 'font-weight:400; font-size:11px', text: `${data.duplicates.length} 个条目` })),
    data.duplicates.length
      ? [
          el('p.note', null, '同一个条目存在两个 ', el('span.mono', null, '.zip'),
            '（替换后旧文件删除失败的残留）。服务端按 mtime 取新的，下次写入该条目时会自清——手动清理只是提前回收空间。'),
          el('div', { style: 'margin-top:12px; max-height:220px; overflow:auto' },
            data.duplicates.slice(0, 40).map((dup) => el('div', { style: 'margin-bottom:12px' },
              el('div.mono', { style: 'font-size:11.5px', text: `${dup.kb} / ${dup.path}` }),
              el('div.mono.faint', { style: 'font-size:11px; margin-top:3px' },
                '├ ', dup.keeper.fileName, ' · ', bytes(dup.keeper.size), ' · ',
                el('b', { style: 'color:var(--ok)' }, stamp(dup.keeper.updatedAtMs) + ' ← 生效')),
              dup.losers.map((loser) => el('div.mono.faint', { style: 'font-size:11px' },
                '└ ', loser.fileName, ' · ', bytes(loser.size), ' · ', stamp(loser.updatedAtMs)))))),
          el('button.btn', {
            style: 'margin-top:6px',
            text: `清理 ${dupCount} 个旧文件（回收 ${bytes(dupBytes)}）`,
            onClick: async (e) => {
              e.target.disabled = true;
              try {
                const result = await api('/maintenance/dedupe', { method: 'POST' });
                toast(`已清理 ${result.files} 个文件，回收 ${bytes(result.bytes)}`);
                route();
              } catch (err) { reportError(err); e.target.disabled = false; }
            },
          }),
        ]
      : el('p.note', null, '没有重复。每个条目都只有一个负载文件。'));

  const checksPanel = el('div.panel', null,
    el('h3', null, '健康自检',
      el('span.faint', { style: 'font-weight:400; font-size:11px' }, '对应 DEPLOY.md §9 上线清单'),
      el('span.grow'),
      el('button.btn', { text: '重新检查', onClick: () => loadChecks(checksPanel) })));
  loadChecks(checksPanel);

  body.appendChild(el('div.grid-2', null, diskPanel, backupPanel));
  body.appendChild(el('div.grid-2', { style: 'margin-top:16px' }, tmpPanel, dupPanel));
  body.appendChild(el('div', { style: 'margin-top:16px' }, checksPanel));
}

async function loadChecks(panel) {
  const slot = panel.querySelector('.check-list') || el('div.check-list');
  if (!slot.parentNode) panel.appendChild(slot);
  // 「重新检查」不塌回骨架屏：已经有结果时就地变暗，等新的一版换上。塌一次的代价
  // 是一屏高的面板收成 40px 再弹回来，而九成情况下新一版和旧的一模一样。
  // 骨架屏留给真正空手的那一次（首次加载、上一次自检报错）。
  const hasRows = !!slot.querySelector('.check-row');
  if (hasRows) {
    slot.classList.add('loading');
  } else {
    clear(slot);
    slot.appendChild(el('div.skeleton', { style: 'height:40px' }));
  }
  try {
    const data = await api('/checks');
    clear(slot);
    slot.classList.remove('loading');
    for (const check of data.checks) {
      const tone = { pass: 'ok', warn: 'warn', fail: 'err', unknown: '' }[check.state] || '';
      slot.appendChild(el('div.check-row', null,
        el('span.dot' + (tone ? '.' + tone : ''), { style: 'margin-top:5px' }),
        el('div.body', null,
          el('span', { text: check.label }),
          check.detail && el('p', { text: check.detail }),
          check.fix && el('div', { style: 'margin-top:8px' }, codeBlock(check.fix))),
        el('span.state', {
          text: { pass: '通过', warn: '注意', fail: '不通过', unknown: '未知' }[check.state] || check.state,
          style: check.state === 'fail' ? 'color:var(--err)' : check.state === 'warn' ? 'color:var(--warn)' : '',
        })));
    }
  } catch (e) {
    clear(slot);
    slot.classList.remove('loading');
    slot.appendChild(el('p.note', { text: '自检没跑起来：' + (e.message || e) }));
  }
}
