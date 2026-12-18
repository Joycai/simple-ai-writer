# 同步执行器审查（2026-10-09）

> 状态：`resolved`——三项审查问题均已修复并补充测试覆盖。
> 没有连接作者的服务器，也没有在真实项目上执行推送或拉取。

## P1：拉取落地前没有复核本地目标（已修复）

`src/lib/sync/run.ts` 的 `pullStep()` 已在 `withGalleryWrite` 锁内调用 `checkPullTarget()` 复核本地目标（含新增时此刻已创建、覆盖/删除时哈希已变化的情况），变化则抛 `SyncConflictError` 跳过该步，不覆盖或删除新内容。`src/lib/sync/__tests__/syncRun.test.ts` 已覆盖 `create`、`overwrite`、`delete` 三个分支。

## P1：绑定的服务器地址没有在执行入口校验（已修复）

`src/stores/syncStore.ts` 现记录当前连接对应的 `clientUrl`，并在 `refreshCounts()`、`startPreview()` 和 `confirmRun()` 三个入口通过 `bindingServerMismatch()` 校验 `binding.serverUrl` 是否与当前连接的服务器一致；不一致时拒绝继续并提示重连原服务器或重新绑定。`src/stores/__tests__/syncStore.test.ts` 已覆盖两台服务器存在相同 `kbId`，以及预览后才切换服务器的情况。

## P2：拉取前全树备份的文件名会碰撞（已修复）

`backupLoreTree()` 已改为通过 `src/lib/sync/backups.ts` 的 `newBackupPath()` 生成带 UUID 的唯一文件名（并预留 companion 后缀与 255 字节上限）。`src/lib/sync/__tests__/syncRun.test.ts` 与 `backups.test.ts` 已覆盖同分钟连续拉取生成不同备份路径及边界情况。

## 本次已核对的边界

- HTTP 写入携带 `If-Match` / `If-None-Match`，412 转为冲突。
- 推拉从 `startPreview()` 进入预览；连接与对比只读，不会调用执行器。
- 拉取在逐条落地之前先备份全树，替换与删除使用移动备份；下载包先验哈希。
- 快照按已成功条目前进，跳过和失败的条目不冒充已同步。

这些结论来自代码审查与模拟边界的测试，不代表真实网络与所有平台的端到端验证。
