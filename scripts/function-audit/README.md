# 长函数复核

从仓库根目录执行，需安装 Rust stable 与前端锁定依赖（`pnpm install --frozen-lockfile`）。扫描只读生产源码，不读取应用数据库、模型配置或项目内容。Node 使用 Vite 已安装的 Rolldown 解析器。Rust 辅助程序通过 `cargo run --locked` 构建，四个构建依赖的版本与桌面及服务端锁文件一致，不进入应用包。

```sh
node --test scripts/__tests__/architecture-functions.test.mjs
node scripts/architecture-functions.mjs
node scripts/architecture-functions.mjs --ref feed5b6f
node scripts/architecture-functions.mjs --base feed5b6f --list
```

默认命令与 CI 校验当前源码和 [逐项复核记录](../architecture-functions.json)。`--ref` 仅读取指定 Git 提交的源码。`--base` 额外对照初次审计提交，需本地已有该提交。`--list` 输出精确行号和嵌套深度。匹配优先用人工填写的 `previous`，否则用相同键；没有对应项的旧函数单独列出。拆分允许多个新职责指向同一原函数。历史对照限于当时超过 100 行的函数，不能据此判定语义等价。

## 维护记录

运行 `node scripts/architecture-functions.mjs --write` 更新行数及指纹，再核验差异。新增项保留空白，修改过的函数保留原审查文本并标记 `needsReview`，两者在补齐审查前均返回失败。重命名按旧项退役和新项待审处理。低于阈值或已删除的记录移除，过往决策可从 Git 回查。不要在自动化里直接生成通过结论。

每项填写该函数的具体职责 `responsibility`、保留或拆分的理由 `decision`、可验证的测试或操作及其检查点 `verification`。提交前复核变更并移除已确认项的 `needsReview`，再次运行默认命令。内容相同的整条审查不能重复使用。改动嵌套函数时同时复核其长外层的调用契约。CI 只能检验覆盖和指纹，理由与测试是否充分由提交者和审查者负责。

## 计量边界

- 与 G0 共用路径与源码读取规则。按函数签名首行到结束行的物理行数计，严格大于 100 行。包含范围内空行及注释，排除前置文档注释。文件中的起始行位置不进入指纹，CRLF 归一为 LF。
- JS、TS、TSX 按函数声明、表达式、方法、箭头函数检查。签名以解析器的函数节点或方法起点为准。匿名回调以附近变量、属性或调用名标识，未命名的用 `<anonymous>`。路径和名称相同的超长函数按出现次序追加 `#1`、`#2`。源文件片段按磁盘形态计，不重复扫描拼装后的脚本。
- Rust 以 syn 解析函数、方法、带默认实现的 trait 方法和闭包。排除直接标注 `#[cfg(test)]` 的内联模块、impl、trait、函数及测试函数。不展开宏，不求值条件编译组合。单独放在源码树里的外置 Rust 测试文件需另行核对归属。
- 相同文件同起止行只登记一次。外层和内层函数分别承担审查责任，嵌套深度包括短函数祖先。不要直接相加作为代码行数。审查数量与变更复杂度不等价。
