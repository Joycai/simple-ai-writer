# 计费组与两本用量账

> 状态：`shipped` · 设计稿 `05l 计费组与用量 Fee Groups × Usage`（TURN 1 屏 1a–1g + 1n + 1r；TURN 2 屏 2a–2g + 2n）

## 改之前是什么样

价格是模型行上的五个列：`price_in` / `price_cached_in` / `price_out` /
`price_per_image` / `price_per_second`。三个后果：

1. **抄十几遍。** 同一家的十几个对话模型价格相同，每一行各填一次；改价要改十几处。
2. **一次请求该读哪一列没有答案。** 出图模型既可能按张计价、也可能把出图计进
   token，于是旧的 `imageCostFor` 把两种价**相加**——一个两边都填了的模型会被
   收两次。这是一笔糊涂账，而它不报错。
3. **改价会改历史。** 算钱时回头查模型行上的当前价，于是今天把 Sonnet 的价从
   3 改成 4，上个月的账单跟着变。

## 现在是什么样

```
计费组 FeeGroup           一组价格，三种模式之一（fee_groups，在全局 config.db）
   ├─ token   输入价 · 缓存价（可空 = 同输入价）· 输出价     每百万 token
   ├─ request 每次请求价
   └─ spec    单位（张 / 秒 / 条）× 档位表[尺寸? · 质量? · 时长? → 单价]
              + 输入图（每张单价 · 每次免费张数）
模型 models.fee_group_id ──▶ 组      渠道 providers.default_fee_group_id 只给新模型预填
用量行 token_usage        一次计费请求：计数 + **当时价格的快照** + 规格快照 + 上游报价(可空)
```

## 不变量

1. **行自带价格。** 每一行抄下计费时的模式、单价、数量与规格快照。改组、删组、
   把模型换到另一个组，历史一分不动。删组只把引用置空（`feeGroupDeleteStatements`），
   用量行不碰。
2. **算钱只有一份代码，且只读行上的数。** `feeGroup.costOf(billed)`。金额在记账
   那一刻算好写进 `cost_usd`，读那一侧 `SUM` 它——不是第二套口径，是同一个函数
   的结果落了盘。因此**不需要检查点**：几万行的汇总在 SQL 里做完。
3. **「没有」与「零」分得开。** `cache_input_price` 可空（空 = 同输入价，0 = 真
   免费）；`reported_cost` 可空（空 = 没报，0 = 上游说免费）；档位条件可空（空 =
   匹配一切）。界面从不拿 0 冒充「没配」。
4. **规格两边都归一化后再比。** 请求值、上游回显值、表里手填的条件走同一个
   `normalizeSpec`；匹配是纯相等。**空条件匹配一切，填得最多的行赢，同样多先写
   的赢，同样多时精确尺寸压过靠面积落进来的档位。**
5. **上游报价压过整张表。** 有它就不再算（它含输入侧，是替换不是叠加）；档位
   估算照样快照在同一行上。
6. **一次请求记两处。** 项目库（`.ai-writer/project.db`，跟着项目文件夹走）和
   总账（`appDataDir/config.db` 的 `token_usage`，多一列 `project`，比任何一个
   项目活得久）。两处独立投递；先持久保存收据，失败可重试，永不遮蔽生成结果。
7. **记账只有一个写入口。** `lib/ai/usageRow.recordUsage`；纯函数 `buildUsageRow`
   把「这次请求的事实 + 模型绑的价」变成要写下去的那一行。
8. **「按计费组」统计按当前归属，不按快照。** 行上快照的是**价**，不是归属；
   重新分组之后历史跟着走，这是故意的。
9. **分项的钱也是落盘的结果，不是第二套口径**（2026-09）。`costOf()` 的七项经
   `segmentsOf(parts, outputUnit)` **分流**（不重算）成六段，和 `cost_usd` 一起
   写在行上（`cost_input` / `cost_cache` / `cost_output` / `cost_count` /
   `cost_duration` / `cost_other`）；读那一侧只 `SUM` 它们。拆分放在**写入时**
   是因为 `spec` 那笔钱数的是张还是秒只有 `output_unit` 知道，而 `GROUP BY`
   之后一个桶里可能混着两种单位——写的那一刻单位是确定的单值。
   **守恒律：六段 + `cost_unsplit` ≡ `cost_usd`**（`cost_unsplit` 是分项列还是
   NULL 的老行贡献的那部分）。这条一破，用量页的条就会比行尾那个金额短一截或
   长一截，而那种不一致不报错。老行由 `usageBackfill` 补，**对得上账才补，
   对不上就留白**——回填的不是价，是同一笔钱的分法。

## 模块

- **价格是一个实体，不是模型上的几列。** `feeGroup.ts` 是纯逻辑：三种计价方式
  （`token` / `request` / `spec`）、规格归一化（`1k`→`1K`、`1024*1024`→`1024x1024`、
  `auto`→空，三方都过同一个函数，匹配才敢是纯相等）、档位匹配（**空条件匹配一切，
  填得最多的行赢，同样多先写的赢，同样多时精确尺寸压过按面积落进来的档位**），
  以及**全应用唯一的一份** `costOf()`；`priceSpec()`（数出用量行两侧的快照）也在这里。
- `feeGroupDb.ts` 是行与列：`fee_groups`（和 providers / models 同在全局
  `config.db`——组是配置，不是某个项目的数据），加上从模型行的旧价格列一次性迁出来
  的那一步。迁移标记在 `models.fee_migrated` 而不是「表里已有组」或「清零旧列」：
  前者会让用户删光组之后下次启动又长回来，后者会让同机的旧版本读到一堆零价。
  这个标记**写模型行的人自己盖**：`configDb.modelUpsert(m, pricing)` 是
  `INSERT OR REPLACE`，列清单漏了它就每写一次清回 NULL（1.76.1 之前正是如此）。
  `pricing` 三种——`local`（本机保存，没绑组时沿用原行标记）、`restored`（v3 还原，
  盖章）、`legacy`（v2 还原，留给迁移）——理由在 `billing/01-fee-groups.md`。迁移
  也只替 `fee_group_id` 为空的行建组，已绑组的行只盖章。
  老的 `price_cached_in` 是 `NOT NULL DEFAULT 0`，它的 0 迁成 **null**（= 同输入价）
  ——照搬成 0 会让所有老配置一夜之间缓存免费，而那笔错账不报错。
- `feeGroupLabel.ts` 是价格在界面上的**唯一一种写法**（摘要 / 标签），纯的，措辞由
  调用方经 `panes/feeWords.ts` 递进来，所以它在 node 环境的测试里直接可用。
- `feeGroupList.ts` 是列表怎么分段、怎么过滤，以及两个下拉的选项表。纯的，不碰库也不碰 store。
- **一次请求记两处**（`usageRow.ts` 的唯一写入口 `recordUsage`）：项目
  `.ai-writer/project.db`（跟着项目文件夹走）与 appDataDir 的 `config.db`（多一列
  `project`，比任何一个项目活得久）。两处独立投递、失败由 `usageOutbox` 持久重试——记账不能把一次
  已经交付并且上游已经收了钱的请求变成失败。两张表的结构共用 `usageSchema.ts`
  一处定义（长歪了，用量页在「本项目 / 全部」之间一切就会少掉几列，而那种少法不报错）。
- **行自带价格**：`buildUsageRow` 把当时的模式 / 单价 / 数量 / 规格抄在行上，
  `cost_usd` 是 `costOf()` 的结果落了盘。所以改组、删组、换组都动不了历史，
  而读那一侧 `SUM(cost_usd)` 不是第二套口径——也因此不需要检查点。
- `usage.ts` 是读那一侧：先选**哪一份账**（`UsageScope`：`project` = 项目库，`global` = `config.db`
  的总账），再四种 `GROUP BY` 卷法（模型 / 任务 / 计价方式 / 项目），窗口 `today`（按本地午夜切）/
  `7d` / `30d` / `all`，外加「清空统计」背后的删除；分项是七条 `SUM`。「按计费组」那一维不在 SQL
  里，由 `groupBuckets` 从按模型的桶折出来，**按模型当前绑的组归并**，不看行上的快照：行上快照的是
  价，不是归属，重新分组之后历史跟着走是故意的。
  - `total` 由按模型的桶加总，不另查一次——总数因此永远和下面的行对得上。
  - 空组上的 `SUM()` 返回 NULL，在行边界上转成 0；放着不管，它会以 `NaN` 传遍之后的每一次加法。
  - 排序按费用降序、输出 token 次之，所以作者从没标过价的模型也排得有意义，而不是全沉到底。
- **分项的钱也落盘，跟 `cost_usd` 同一条规矩**（2026-09）：`segmentsOf()` 把
  `costOf()` 的七项**分流**（不重算）成六段，`recordUsage` 一并抄在行上，读那一侧
  只 `SUM`。拆分放在**写入时**，是因为 `spec` 那笔钱数的是张还是秒只有
  `output_unit` 知道，而 `GROUP BY` 之后一个桶里可能混着两种单位——写的那一刻
  单位是确定的单值，于是读那侧永远解不开的歧义根本不存在。守恒律：
  **六段 + `cost_unsplit` ≡ `cost_usd`**。
- `usageBackfill.ts` 是**唯一会改写历史行的地方**：给升级前的老行补分项。
  它不违反 `usageSchema.ts` 那条「老行不回填价格」——**补的不是价，是同一笔钱的
  分法**，价全在行上，喂给同一个 `costOf()` 重算，**总额对得上 `cost_usd` 才写，
  对不上就留白**（留白 ≠ 零，那些钱在用量页里是「未分项」）。
  每行只看一次（`cost_split_checked`，同构于 `models.fee_migrated`）：1.73.0 之前
  的行连快照都没有、重算恒为 0、闸门恒不通过，按「有没有分项」来找的话它们每次
  开库都被重捞一遍却永远补不上。分批 200 是为了缩短持写锁的时间——多开窗口时
  对面的 `recordUsage` 撞上 locked 只会被自己的 try 吞掉，账少一行不报错。
- `usageMeter.ts` 决定用量页那根条画成哪几段。**长度回答「用得多不多」
  （调用次数 / 同批最大值），颜色回答「钱花在哪儿」**，两个问题各占一个视觉通道。
  三档退化：有费用按费用占比 / 一分钱都没有按 token 占比 / 都没有画成一段中性色。
  第一档与第二档的分界是 **`costUsd === 0`，不是「六段全 0」**——钱全在
  `costUnsplit` 里的老行费用是**有**的，只是分不出来，误判成「没花钱」会让它
  去画 token 占比。段的顺序只在这里定义一次，条与 tooltip 都读它。
- `reportedCost.ts` 是上游报价的**唯一换算处**：各族回包里的花费字段翻成
  `done.reportedCost` 只写在这里。报价压过整张计费组表，所以收不收是信任问题——
  平台声明 `reportsCost`（`platforms.ts`，测过「报的数 = 实扣」才写）**且**请求地址也
  指向它才收；多次请求记一行时 `addReportedCost` 全报才加，缺一次整行回落计费组
  （`docs/feature/billing/01-fee-groups.md`「上游报价」）。
- 界面：`src/components/settings/panes/FeeGroupsPane.tsx`（列表）· `FeeGroupDrawer.tsx`（编辑抽屉）。

## 迁移

`models.fee_migrated` 记「这行搬过了」，每行一次、幂等，跑在 `ensureAiSchema`
里（凡是读这个库的路径都先过它）。归并按「同一份价」去重——这正是这次改动的
理由：十几个同价的模型搬完之后指向同一个组。

两处值得记住的判断：

- **老的 `price_cached_in` 是 `NOT NULL DEFAULT 0`**，所以「没填」和「真免费」
  在库里长得一样。迁移把 0 读成 **null**（= 同输入价）。照搬成 0 会让所有老配置
  一夜之间缓存不要钱，而那是一笔看不出来的错账。
- **旧的价格列不清零**：迁移要读它们，一台机器上的旧版本也还在读它们。新代码
  一律走 `Model.fee`（`configDb.feeOf`），旧列没有任何算钱的路径在读。

用 `models.fee_migrated` 而不是「表里已经有组了」或「把旧列清零」：前者会让
用户删光组之后下次启动又长回来，后者会让同一台机器上的旧版本读到一堆零价。

### 写模型行必须自己盖章（1.76.1）

这个标记只有在**不会被悄悄清掉**时才成立，而 1.76.1 之前它每写一次就被清掉：
`modelUpsert` 是 `INSERT OR REPLACE`，REPLACE 先删旧行再插新行，列清单里没有的
列回到默认值——`fee_migrated` 没有默认值，也不在那张列清单里，于是抽屉保存、
渠道合并、配置还原，每写一次模型行，这行就又成了「老版本留下的」。下次启动迁移
按从不清零的旧价列重来：

- 组价后来改过 → 旧价对不上任何组 → 按模型名插一个**旧价的重复组**（绑定被
  `COALESCE` 保住了，组却已经插进去了）；
- 删过组或主动解绑的模型（`fee_group_id` 为 NULL）→ `COALESCE` 把它**绑回**旧价组。

还原把每个模型行都写一遍，所以换机几乎必中。它没被拦住，是因为这个标记不在
`Model` 上（往返测试看不见），迁移函数本身此前零测试，而仓库里的测试不跑真
SQLite——REPLACE 的列默认值只在真库上显形。

现在是两道：

1. **`modelUpsert(m, pricing)` 显式写标记**，三种：
   - `local`（抽屉保存、探测回写、渠道合并）：绑了组就盖章；**没绑组时沿用这一行
     原来的标记**（`VALUES` 里一个子查询——REPLACE 删旧行之前它已经求值，sqlite3
     实测）。启动时的迁移失败只 warn、不挡启动，库里可能还有没搬的行；这时保存
     一次（在 AI 面板改个思考档位就算）不能替它盖章，否则旧价再也归不了组。新建
     的模型没有原来那一行，读成 NULL，而它的旧价列全是 0，迁移只盖章。
   - `restored`（v3 备份还原）：一律盖章。新机器上没有原来那一行，「沿用」会读成
     NULL，源机器上主动不绑的模型就会被迁移按旧价绑回去。
   - `legacy`（v2 及更早的备份还原）：强制 NULL，让迁移按旧价归组。

   参数**必填**是故意的：`.map(modelUpsert)` 会把下标塞进第二个参数，必填加
   字面量联合让编译器点名每个调用方。
2. **迁移只替没绑组的行建组。** `fee_group_id` 有值的行一定是新代码写的——这一列
   和 `fee_migrated` 是同一次加的，老版本不认识它，它的 REPLACE 只会写成 NULL——
   绑定是决定过的，这种行只盖章。空串和 NULL 同算「没绑」（写回用
   `COALESCE(NULLIF(fee_group_id, ''), ?)`，和过滤、`rowToModel` 同一个定义）。
   这一道也是**已经受害的库**的止血：升级后第一次启动，被清掉标记的已绑定行只盖章。

两件有意没做的事：

- **不清理已经长出来的重复组。** 分不清哪个是作者自己建的，删错是静默丢价。
  （另一个来源与本节无关、也没修：两个进程同时迁移同一批行——多开时同时升级
  启动，或一个窗口还原时另一个正在启动——会各自按同价建一个组。迁移不是跨进程
  互斥的；根治要把「读待迁移行 + 插组 + 盖章」放进一个 `BEGIN IMMEDIATE`。）
- **指向已删除组的 `fee_group_id`（死 id）当「已绑」，只盖章。** 按旧价把它绑回
  去，和「删组 = 引用置空、从此不按这份价计」冲突；1.76.1 之前它同样不会被绑回
  （只是多插一个没人用的组）。

剩一种分不清的：1.76.1 之前被清掉标记、**又**主动解绑的行，升级后第一次启动仍会
被绑回旧价组一次——它和「老版本加的无组行」在库里长得一模一样。之后本版本自己
不会再这样写；但同一个 `config.db` 上如果还跑着 1.76.1 之前的任何构建（更老的
不认识这一列，1.74.0–1.76.0 的漏写了它），它保存模型时照旧会清掉标记，下次这里
启动时照旧会发生——这和「老版本加的行下次启动被迁移」本来就是同一条路。

## 配置备份

`CONFIG_BACKUP_VERSION` 升到 **3**：包里多一项 `feeGroups`，模型多一个
`feeGroupId`，渠道多一个 `defaultFeeGroupId`。只带模型不带组，导到新机器上
每个模型都会变成「未绑定」，而那种缺失不报错，只是从此一分钱记不出来。

v2 的包读得进来：它的模型行还带着旧价格列，落库之后同一步迁移会把它们归并成
组——和一台机器从老版本升上来走的是同一条路，不是第二条。只认 v2 的构建会
**整体拒绝** v3 的包，而不是导到一半。

「落库之后同一步迁移」要真的发生在落库**之后**：`applyConfigImport` 在事务前
调 `configDb()` 只是为了建表，那次迁移扫不到这批还没写进去的行；`aiStore` 的
schema 检查一个进程只跑一次。所以事务提交之后再跑一次迁移，否则还原 v2 包到
下次重启之间模型全是「未绑定」，这期间的请求一分钱都记不下来。它在事务外、失败
只 warn：配置已经在库里，迁移是派生计算，下次启动的 `ensureAiSchema` 会再试。
代价要说清：迁移失败时界面照样报「导入完成」，旧版备份的模型到重启前按 0 计。
这时保存它们，`local` 沿用那一行的 NULL 标记，下次启动照样迁移。（模型抽屉编辑
已有模型时不预填渠道默认组——见下文「渠道默认组只预填新模型」——所以抽屉保存
也不会顺手把它绑上。）

包记住自己是不是旧价（`ParsedConfigBundle.legacyPrices` = 版本 < 3），落库时据此
选 `modelUpsert` 的 `pricing`（`legacy` / `restored`）。v3 包里没绑组的模型照样
盖章：那是源机器上决定过的，不该被旧价绑回去。

还原确认（文件 / 服务端）和服务端的版本列表都数出计费组（`EnvelopeCounts.feeGroups`，
可选——老 header 没有就不说，不说成 0）：价格从 v3 起跟着备份走，作者应当看得出
这份备份带没带价。

## 界面上的几个判断（设计稿 05l · 1n）

- **份额用长度，种类用词。** ~~用量页的分组条只有一个强调色、长度表示占比。不把
  成本拆成五段上色：这个仓库只有一个强调色，五段要么互相认不出，要么逼出一套
  新色板。~~ 几何比颜色能表达更多状态。

  > **「不拆五段上色」这一条已于 2026-09 推翻**（见下方「计量条为什么改成分段」）。
  > 「份额用长度」那半句仍然成立——条的长度至今表示的还是调用次数的占比，
  > 这次改的只是条**内部**。
- **计量条为什么改成分段**（2026-09 推翻上面那一条）。作者要的是「一眼看出钱
  花在输入还是输出上」，而一个单色条回答不了这个问题——它只回答「谁最大」。

  推翻的是**理由的前提**，不是口味：当初说「这个仓库只有一个强调色，五段要么
  互相认不出，要么逼出一套新色板」。实际做下来，**五个具名段各借一个已经存在的
  语义色相就够了**，一套新色板都没逼出来——

  | 段 | 借谁 | 为什么是它 |
  | --- | --- | --- |
  | 输入 | `--color-type-text-fg` | token 输入就是文本 |
  | 缓存 | `--color-success` | 缓存是省下来的那部分输入，绿色读作省 |
  | 输出 | `--color-sienna` | 钱主要花在这一段，给它唯一的强调色 |
  | 张数 | `--color-type-image-fg` | 这一段的钱就是出图与输入图的钱 |
  | 时长 | `--color-type-video-fg` | 按秒的钱：转写、视频 |
  | 其它 | `color-mix(--color-text-dim, --color-border 25%)` | 中性灰：这一段**没内容**，它表示「说不出花在哪儿」 |

  六个都是 `tokens.derive` 层的 `--usage-seg-*`，**不进 41 个核心契约**：外观
  主题不写就跟着公式走，想定制可以直接声明同名 token 覆盖。「认不出」那一半也
  量过了：六色两两 15 对，paper 最小 ΔEok 0.100、night 0.099，是大色块可分辨阈的
  五倍；六套内置主题里最弱的是 `ink` 的「张数/时长」0.067，仍是该阈值的三倍多。

  **几何比颜色能表达更多状态这句话没被推翻**——所以长度的语义一个字没动，
  段的名字仍然由文字（tooltip）说，颜色只负责把「这是几段、各占多少」说清楚。

  钱怎么分成六段：`costOf()` 的七项经 `segmentsOf()` 分流（**不重算**），
  记账那一刻就抄在用量行的 `cost_*` 六列上，读的那一侧只 `SUM`——和 `cost_usd`
  是同一条规矩。升级前的老行没有这六列，用量页把它们单独数成「未分项」而不是
  摊进六段；`lib/ai/usageBackfill` 会用行上的快照重算一遍，**对得上账才补，
  对不上就留白**。

- **7px 方块沿用 05c。** 组列表每行头上：实心 = 配了价，虚线 = 全是 0。和模型
  抽屉的节目录同一个记号，作者不用学第二套。
- **未覆盖要说出来，并且能一键去补。** 没命中任何档位的请求按 0 计，条下面一行
  「N 次请求没匹配到档位」+「去补档位 →」。不报警色：没配档位不是错误，是还没
  配完。明细行照常把规格写全——那正是作者该抄进表里的一行。
- **切到「全部」多出「按项目」那一层**，它同时是「为什么有两本账」的自我解释。
- **清除是两个动作。** 范围切在哪就清哪一份，按钮文字跟着换。清掉一个项目的
  记录不是在说「这半年我没花过钱」，所以本项目那次清除不碰总账。
- **切计价方式不清空别的方式的值**（`FeeGroupDrawer` 的表单是一个完整的
  `FeeGroup`）——切回来价还在。
- **渠道默认组只预填新模型**（2026-09-23 修正）。模型抽屉的计费组下拉，新建时
  初值是渠道的 `default_fee_group_id`，**编辑已有模型时是它自己的绑定，空就是空**
  （`ModelDrawer.initialFeeGroupId`）。b753f6d9 起到这次之前，编辑时也拿渠道默认
  兜底：一个未绑定的模型——作者故意不绑的，或组被删、引用被置空的——一打开抽屉
  下拉就是渠道默认组，而未绑定行的价格段默认收起，作者看不见；改个名字、调个
  思考档位一保存，它就被绑上、开始计费。这也架空了「删组 = 从此不按这份价计」
  （不变量 1 的删组置空）：删掉的组的模型只要再被编辑一次，就会被渠道默认接走。
  未绑定是一个状态，不是「还没填」，所以预填只发生在还没有状态的时候。

  别处没有「编辑时预填」：渠道合并（`channelMerge.planMerge`）搬过来的模型原样
  带着自己的绑定，折叠进同名模型时留的是保留方那一行的绑定，两边的默认组都不看；
  `updateModel` 的其它调用方（AI 面板的思考档位、换主线路时钉 `activeRoute`）都是
  在原行上展开改一个字段。反方向倒有一处**没预填**、这次没动：新建渠道时一起加的
  入门模型不带 `feeGroupId`，哪怕同一张表单里已经选了默认组——它们是新模型，
  按上面的规矩本该预填；要补就在 `ProviderDrawer` 的 `starterModels` 循环里带上
  `form.defaultFeeGroupId`。

## 厂商与搜索（2026-09-22）

价格搬进组之后组开始变多，一屏十几行只能靠自己起的名字认。加了两样整理手段：
一个**厂商**标签把列表分段，一个搜索框。两样都**不参与算钱**——`vendor` 不进
`FeeConfig`、不进 `costOf()`、不写进用量行，所以上面九条不变量一条没动。

### 厂商为什么是自由文本

不绑 `PLATFORM_IDS`，也不绑 `Provider` 的外键：**一份价常被好几个渠道共用**
（直连一个、中转一个，同一个厂商），把组绑到渠道会把两件事绑死。枚举还会挡住
中转站、自建端点，以及「按张计价」这类作者自己想出来的整理维度。
`docs/reference/terminology.md` 里「厂商」本来就是那个跟接入方式脱钩的词——它
在那份表里是用来反衬 Platform（协议方言）与渠道（一把 key + 一个平台）的。
写法的一致交给补全（`<datalist>`，候选是已经用过的值），不交给校验。

### 段序为什么不按名字排

段的顺序是**这一段第一个组在原列表里的位置**，未填厂商的一段恒排最后
（`organizeFeeGroups` 末尾那次 `sort` 只把空厂商挪到末尾，`Array#sort` 是稳定的，
别的段保持首现顺序）。不按名字排的理由：中英混排下「按名字」到底是拼音还是
笔画取决于运行时的 ICU 数据，同一份配置在两台机器上会排成两样；而原列表的顺序
（`sort_order` → `created_at`）是迁移和作者自己留下的，分段不该把它推翻。

**这条和将来的拖拽排序有关**：段序现在是从组的顺序派生的，真要做重排时得先决定
重排的是段内还是段间——别从代码里反推。

### 大小写合并，但只合并大小写

归段的键是 `vendor.trim().toLowerCase()`，显示用**第一次出现的那个写法**：手打
一次 `openai` 不该和 `OpenAI` 各占一段。挡得住大小写，挡不住「Open AI」——那种
只有补全能防，没做改名/合并工具。

### 搜索为什么连模型一起搜

三个维度：组名、厂商、**这个组绑着的每个模型的 `name` 与 `modelId`**。作者记得住
`qwen3.8-flash`，不一定记得住自己给那组价起的中文名。两个字段**分别**比，不拼成
一个字符串——拼接会在接缝上造出一个原文里不存在的词（`name:"foo" modelId:"bar"`
会被 `oo b` 命中）。

代价是结果里会出现「组名里根本没有这个词」的行，所以那一行的副标题从「N 个模型」
换成「命中模型 …」：它是这一行凭什么出现的理由。**组名或厂商自己命中时不写**
——那只是噪音。

### 备份版本号为什么不涨

`CONFIG_BACKUP_VERSION` 保持 3。版本号该涨的条件是「老版本读到新格式会出错或
读错」，而这里两个方向都是合法状态：老版本读新包，没人读 `vendor` 那一键，厂商
丢掉而价格一个字段不差；新版本读老包，厂商读成空。为一个可空的整理标签涨版本号，
只会让老版本整体拒掉一份价格完整的备份。

### 顺带修掉的两处「不是这个应用画的」

设计稿 2g 画的就是这两处，都是上一轮（PR #663）留下的：

1. **抽屉里每个输入框都退回了浏览器原生样式。** 它们写的 `hub.input` / `hub.unset`
   在 `ProvidersModels.module.css` 里**不存在**——输入框样式一直在
   `settingsCommon.module.css`。CSS Module 对不存在的类返回 `undefined`，模板串把它
   拼成字面量 `"undefined"`：没有报错、没有警告。顺带一条从没生效过的规则也补上了：
   「空着的格画虚线、填了 0 的画实线」原本挂的正是那个不存在的类。
   `.unset` / `.badPrice` 都把类名写两遍（`.unset.unset`）才稳定压过 `.input`
   ——单写一次都是 0-1-0，谁赢取决于 bundle 里两个模块的先后。
2. **两个选组的下拉是原生 `<select>`**（模型抽屉的「计费组」、渠道抽屉的「渠道
   默认计费组」），而**同一个抽屉里别的下拉早就用了 `components/common/Select`**。
   换过去之后这一轮要的两件事正好都是它现成的：`option.group` 就是 `<optgroup>`
   的平铺写法（厂商直接当段用），`searchable` 让组多起来之后能搜。「未绑定」保持为
   `value: ""` 的第一项而不是 placeholder——它是一个真的选择，不是「还没选」。
   （排版格式 Beta 那边还有四个原生 `<select>`，另一个功能，不在这次范围里。）

### 这一轮没做

拖拽排序（见上面段序那一条）、厂商改名 / 合并工具、按厂商批量改价、
分段折叠、模型行上单独存一份厂商（模型的厂商由它绑的组间接给出，存两份会各说各的）。

## 上游报价（2026-09-26）

之前这一列「留着、算式也留着，但没有一处写它」。现在 OrcaRouter 的四条线路都写它
（`docs/api/landscape.md` §7 第十八个样本「再补测」A：流式回包里的花费与网关账单
`GET /v1/generation` 相等，① ② 差不到一个 1/500,000 美元的计价单位）。

- **信任边界在平台上，不在字段上。** 报价压过整张表，所以收不收它是信任问题：
  `lib/ai/platforms.ts` 的 `reportsCost` 只写测过「报的数 = 实扣」的平台；
  `lib/ai/reportedCost.ts` 的 `costReportingPlatform` 还要求请求**地址也指向**这个平台。
  平台标签作者可以给任何主机贴，而 OpenRouter 形态的中转在 ① 上本来就回
  `usage.cost`——贴错标签的中转既收不到请求头，回的数也不收。
- **换算只写一处。** 各族字段（④ `cost_usd` · ③ `costUsd` · ① `cost_usd ?? cost` ·
  ② `cost`）翻成 `done.reportedCost` 只在 `reportedCost.ts`；只收有限且 ≥ 0 的数，
  否则算「没报」。OrcaRouter 的 ④③ 要带 `X-OrcaRouter-Include-Cost: true` 才报，
  请求头也从那里出。
- **多次请求记一行时：全报才加，缺一次整行为空。** agent 的多轮、Anthropic 的
  `pause_turn` 续接、前情记忆的分段都是几次请求记一行（`addReportedCost`）。半截的
  和会把没报的那几次当免费——所以只要一次没报，整行就不带报价，回落到计费组按全部
  token 算。代价：没绑计费组的模型这一行记 $0（和今天没报价的行一样）。OrcaRouter 上
  不报的是 ② 原样线路。原先以为本应用走不到它（发 `store: false`、也不 `include` 搜索来源）——
  **2026-09-27 实测推翻**（`docs/api/landscape.md` §7 第十八个样本「GPT 全家补测」）：
  `gpt-5.6-luna` / `-sol` 的 ② 请求**默认就落在原样线路上**，一次都不报；5.6-luna 的少数请求
  （带温度的）又被分流到报价的那一层，所以一次多轮任务里可能半报半不报，按上一条整行回落到计费组。
  这两个 id 在 OrcaRouter 上要**绑计费组**才有钱数；走 ① 不受影响（原样线路带头时报 `cost_usd`）。
- **哪些模型在哪条线路上不报，写在平台画像里**（`platforms.ts` `reportsCost.unreported`，按族列 id），
  `reportedCost.ts` 的 `reportsCostFor` 是唯一的读法。请求侧不用它——不报就是回包里没有。
- **模型抽屉的计费组一栏按它说话**（2026-09-27，作者看过五态的稿子后照稿实现）：
  - 报价的线路：控件下一行 ok 色小字「上游报价 · 每次请求按 {平台} 回报的实扣记账」（绑了组时改成「组价只在某次没报时顶上」）；
    没绑组时的提示换成「不绑组也有钱数」——原先那句「没绑组 ＝ 一分不收」在报价的平台上是错的。
  - 平台报价、这个模型在这条线路上不报：没绑组时是 `warn`（「!」必读）——「用量记 $0」是保存前该读到的后果，这正是
    `Field.warn` 的用途；绑了组时一行灰点小字「这条线路不回报价 · 按组价记账」。
  - 别的平台：原样。
  这里用了警示样式，与「没配档位不是错误、不报警色」不矛盾：那条说的是没配档位，本条是一个平台其余模型都有钱数、
  唯独这一个静默记 $0，作者没有别的途径发现。
- **草稿与会话上显示的钱走同一个口径。** `configDb.costFor` 也接报价，仍经
  `costOf()`——卡片上的数与账上的数不会是两个。
- **漏传要在编译时报错。** 少传一处报价不会出错，那一行只是按计费组算——没绑组的
  OrcaRouter 模型就静默记成 $0。所以写入口收的是 `RecordedUsage`（`reportedCost`
  必须写出来，没有就写 `null`），`costFor` 的这个参数也没有默认值：每个调用点都得表态。
- **分项**：报价行的六段都是 0，全额在「其他」（`usage.ts`），且算作已定价
  （`uncovered` 不数它）。
- **没接的**：翻译（Sakura 本地模型）、出图、转写不走四个对话适配器，照旧只按计费组。

## 已知没做

- **币种一律 `$`。** 人民币标价的组（千问转写按 ¥/秒）要作者自己换算后填；
  金额那一列仍叫 `cost_usd`，记进去的是 ¥ 数。这是 ASR 那一轮就有的账目不一致
  （`docs/feature/asr/02-ui-brief.md`），这次没有解决，只是把它从模型行搬到了组上。
- **视频「提交即计费 + 结算」没做**：这个应用还没有视频生成端点。
- **组级「信任上游报价」开关**没做：信任声明在平台上（见上一节），零配置即生效；
  OrcaRouter 用户多半根本没建组，组上的开关无处可开。
- **档位表的下拉菜单**没做：三个条件都是自由输入框。各模型家族的参数并集可以
  自动收集，但那是菜单不是校验，值不值得再说。
- **拖拽排序**没做：`fee_groups.sort_order` 列留着，写入口以后再加。

## Failed streaming attempts and idempotent writes (1.99.16)

Streaming ledger writes now belong to `streamCompletion`'s network-attempt boundary, via `StreamOptions.accounting` (project, model/fee snapshot, task). Previously the caller recorded only a terminal `done` or a completed agent-run aggregate. A stream that failed after reporting usage lost that usage; a failed later agent round could also discard all earlier successful rounds. Recording each attempt before returning/throwing fixes both without making a failed response look successful.

The migrated paths are the existing metered streaming consumers: writing drafts and agent tasks, assistant chat, roleplay, delegates, tool packs, writer handoffs, output recovery, memory/digest summaries, and Sakura translation including its retry/split ladder. Their old aggregate ledger writes are removed. Runtime result totals and live UI summaries still describe completed rounds; they are presentation data, not a second ledger writer. A run mixing reported-cost and unreported-cost requests can now have a different ledger total from its existing all-or-nothing aggregate UI estimate: the ledger honors each trusted request quote independently. Previously unmetered helpers (such as compaction and standalone structured tasks) are not assigned guessed model/task identities by this change. Image, ASR and retrieval's non-streaming accounting retain their existing paths.

### Evidence and cost policy

- All five adapters report usage as soon as the wire provides it, including usage on refusal/failure frames where present. The callback runs before delivering content from the same frame, so a UI cancellation cannot erase already received evidence. Only finite, nonnegative numeric values qualify. No token count is inferred from text length, `total_tokens`, elapsed time or the prompt estimate.
- Reports are cumulative snapshots within a physical request. Later present fields replace earlier ones; absent fields do not erase them. Anthropic input/cache buckets and Gemini thought/tool-input buckets are normalized with their existing protocol meanings. Explicit zero remains reported zero. Trusted upstream cost still comes exclusively through `reportedCostOf` and overrides the fee calculation for that individual attempt.
- A successful request keeps existing per-request pricing even when the endpoint omits usage. A failed/cancelled request is recorded only if at least one valid usage/cost field was received. Its token cost uses only reported counts and the request-time fee snapshot through `costOf`; its flat `request_count` is zero because failure alone does not prove a request fee was charged. Missing quantities cannot be priced. Since 1.99.25 failed requests without usage retain a zero-known-cost row marked incomplete, with `request_count = 0`; this is **unknown billing**, never a claim that the provider charged nothing.
- New nullable `usage_evidence` JSON stores `outcome` (`complete`, `failed`, `cancelled`), `source` (`reported`, `unreported`) and the actual normalized fields. Missing fields remain absent here, even though legacy aggregate numeric columns use zero. An unsuccessful snapshot may be only a lower bound on the provider's final usage. Aggregate Settings totals sum known recorded cost; since 1.99.25 the Settings page also exposes incomplete counts and costs. There is no per-attempt evidence inspector.

### Attempt identity, retries and limits

Each actual adapter request starts a UUID `request_id`. Anthropic continuation legs are separate requests; a completed leg is recorded even if the next leg fails. Each agent round, manual retry, output-recovery section and translation retry also gets a new ID. These really are new upstream requests and are not deduplicated against the earlier failed attempt. Capability fallback 400s without usage create no charge row. Receiving usage counts as stream activity and prevents automatic capability replay after that evidence.

The collector finalizes each attempt once and ignores late reports after settlement. Each ledger has a partial unique index on non-null `request_id`; `recordUsage` uses conflict-do-nothing for that key. Repeating a write of the same attempt cannot duplicate a committed row, and retrying the same write can fill the other ledger if only one sink previously succeeded. Historical rows without IDs retain their old insert behavior. Since 1.99.25 every new receipt has an ID; image and transcription results carry stable identities. Migration adds nullable columns/indexes only; it does not invent evidence for or reprice historical rows.

The initial 1.99.16 implementation was idempotent, best-effort accounting with no durable outbox. Version 1.99.25 adds the recovery mechanism below. The two databases still commit independently, and a process crash before finalization can lose the current in-memory stream snapshot. Errors and cancellations remain errors/cancellations; recording never resumes generation. No paid endpoint tests are required or run for this change. Offline protocol fixtures, lifecycle tests and real SQLite migrations/deduplication checks cover the contract.


## Unknown usage and durable recovery (1.99.25)

### Evidence and presentation

`usage_incomplete` and `cost_incomplete` are nullable integer snapshots shared by both
ledgers. New rows explicitly store 0/1; historical rows stay NULL because absence of
old evidence cannot be repaired by guessing. The read side aggregates these flags in
SQL, and group/total folding carries both counts without recalculating money.

- Token details are incomplete when input, output, or cache quantity is absent or invalid.
  Explicit numeric zero is known. Image adapters no longer replace absent usage fields
  with zero. Legacy numeric columns retain their existing non-null/zero representation;
  the completeness flags and streaming `usage_evidence` carry the missingness.
- Costs are incomplete when there is no configured fee, an attempt was interrupted,
  required quantities are missing, or a specification rate was not matched. A missing
  cache quantity only makes token cost incomplete when cache and input prices differ.
  Known image counts or ASR seconds can fully price a spec/request fee without token
  details. Trusted complete quotes, including zero, cover the monetary estimate while
  leaving token completeness independent.
- The page labels partial token counts as known quantities, zero unknown quantities as
  unknown, suppresses an unreliable cache ratio, and labels partial money as incomplete.
  The known subtotal is **not a lower-bound promise**: missing cache details can make
  an input-price estimate higher than the eventual bill. Explicitly known free cost is
  shown as $0, not hidden. Historical rows without a quote are conservatively incomplete;
  their stored amounts remain untouched.
- Failed/cancelled metered stream attempts without usage are now retained as unknown,
  including capability refusals. They increment attempt counts but get no invented flat
  request charge. This changes call-count totals intentionally; it does not assert billing.

### Immutable receipts and replay

`usageOutbox.ts` writes one immutable JSON receipt **per ledger** under
`appDataDir/usage-outbox/`. The receipt contains the versioned INSERT values (including
original price, quantities, amount, timestamp, request ID and completeness); it contains
no prompt, output content, API key or executable SQL. Version 1's value layout is the
`USAGE_INSERT_COLUMNS` contract; a future layout change must migrate pending receipts
rather than merely changing the expected array length.

Both receipts are written using unique temporary names and rename **before either
ledger is written**. After a successful idempotent INSERT, only that ledger's receipt is
removed. A crash between INSERT and receipt removal leads to harmless replay through
the partial unique `request_id` index. A different window may acknowledge the same
receipt; missing receipt files are treated as already acknowledged. Repricing and
resubmitting generation are never part of recovery.

Replay runs after configuration startup, every 30 seconds, on new usage writes, and
from the page's retry button. Local operations serialize; separate windows rely on
ledger uniqueness and deletion tombstones. Bad receipts stay on disk and report failure without blocking other
valid receipts. A missing/inaccessible project remains pending; recovery never creates
its database. Reopening the project restores its filesystem scope for the next retry.
Global delivery proceeds independently.

If the receipt store itself fails, the receipt remains in memory and both ledger writes
are still attempted. The page distinguishes pending durable receipts from those not yet
saved, asks the author to keep the app open for the latter, and exposes recovery failure.
There is no claim of durability before a receipt rename succeeds, nor of power-loss
fsync guarantees. Process termination before receipt persistence / stream finalization
can still lose evidence. Neither a database nor receipt-store failure turns an already
obtained generation result into an API failure.

Clearing usage and app reset first drain recovery and refuse while recovery is unresolved;
otherwise old pending receipts could restore cleared statistics. Pending project-only
receipts do not block clearing a successfully delivered global ledger. The guard serializes
within a window. In each ledger, an AFTER DELETE trigger retains only deleted request IDs
in `usage_deleted_requests`; a BEFORE INSERT trigger ignores their replay. The marker is
committed or rolled back with the DELETE, preventing another window’s already-in-flight
INSERT from restoring cleared rows. Markers are deliberately retained across app reset:
there is no safe time limit for a delayed receipt. They contain no quantities, prices or
project paths. Requests not yet delivered at clear time remain new traffic, not deleted
history. Recovery preflight runs before keyring deletion; secrets still precede config rows.
Receipt deletion
and two-ledger commit are intentionally separate; this is idempotent recovery, not an
exactly-once distributed database protocol.

### Image and transcription identities

- `generateImage` allocates a UUID for each generation invocation and returns it on the
  result. Normal materialization, stale-result billing and illustration billing pass that
  same ID to `recordImageUsage`; re-delivering the same result cannot add another row.
  A new generation/retry gets a different ID. Internal transport attempts that return no
  usable result do not acquire inferred image quantities.
- Synchronous ASR creates a new UUID for recognition. Asynchronous ASR derives identity
  from a hash of endpoint + model + upstream task ID, so resuming a saved task keeps its identity;
  replacing an expired task changes it. Cache hits remain unbilled. A successful ASR
  response without billed seconds now writes an incomplete row rather than disappearing.
- Billing is before writing image candidates, illustration assets or a transcription's
  final document, so a later output-file write failure cannot erase the received usage.
  API/download/parsing failures before a usable media result remain outside these media
  receipt paths; this change does not invent vendor billing evidence for them.

### Verification

Offline regression covers unknown vs zero, trusted zero quotes, partial streams, missing
cache details, specification quantities, legacy NULL flags, image/ASR identity forwarding,
ASR cache hits and resumed tasks, SQLite migrations and per-sink deduplication. Real
SQLite plus temporary filesystem tests exercise durable restart replay, original pricing
and timestamps, volatile fallback, two receipts before first INSERT, missing projects,
malformed receipts and clear guards. No video implementation or paid-provider reconciliation
is included.


### Review corrections: completeness and themed controls

`usage_known` stores independent input/cache/output presence bits (1/2/4). Missing cache
no longer hides a reported output zero. The detail table displays and sorts by total input,
matching the summary card, so a missing cache breakdown still leaves reported input
visible. Cached input is a subset of total input. Cache hit rate requires complete input and
cache evidence across the group. Old fully complete rows imply all bits; ambiguous old rows
remain unknown.
Pending receipts from the earlier layout acquire a NULL mask during parsing, preserving
snapshots without inventing per-field evidence.

Retrieval rows use zero for token buckets the request cannot consume. Historical
retrieval quantities are recovered at read time when the stored count establishes them.
Rerank search units have a nullable ledger column and their own rollup because they are
independent of the model's saved fee mode. See
[semantic retrieval accounting](../lore/semantic-retrieval-beta.md#transport-persistence-and-usage).

The usage clear action uses the shared `ConfirmDialog`/`ModalShell` and its theme tokens;
no native browser confirm is used. The redundant native amount tooltip was removed;
incompleteness stays visible in the amount and row notes. Recovery buttons continue to
use `usageGapLink` and the shared focus styles.

Regression tests cover reset refusal before secrets, a paused cross-window INSERT resumed
after clear, deletion-marker rollback and ledger isolation, and mixed known/unknown
field aggregation with an explicit output zero.


### Partial cache evidence

When only cache tokens are reported, the row retains that known quantity instead of
clamping it against an unknown input total represented by zero. The total-input presence
bit stays unset; only the reported cache bucket is priced through `costOf`, with zero
known fresh input and an incomplete cost. Evidence fields are the source for both values
and presence bits, so fallback counters cannot contradict the evidence snapshot.
Image adapters reuse the existing protocol usage normalizer, preserving reported cache
counts (including zero) and Gemini thought tokens without inventing missing fields.

## 图片模态与交付证据（1.99.38）

计费组新增可选 `image_token_prices` JSON：图片输入、图片缓存、图片输出单价。
未配置时保持原有统一 token 价格；配置后原三项用于文本，图片使用独立价格。
缓存价 null 继承同模态输入价，0 保持免费。UI、数据库、备份和旧组复用签名均保留此字段。

`costOf` 接受互不重叠的 tokenItems，分模态之后绝不再加总量收费。仅在总量和图片
桶都已知时推导文本余量；未知模态保持不完整，不拿 total_tokens 充当另一笔用量。
价格与模态证据保存在 usage_evidence，六段金额仍在写入时由唯一算式生成，历史不重价。

图片原始 usage、上游生成数、最终发送／回显规格先于下载收集。可信报价仍受既有
平台与主机双重白名单约束（0 是报价）；不因图片接口就信任任意 `cost` 字段。
Ark 的像素折算 token 不参与 token 计费。取消和下载失败通过结算回调写已知证据，
待完成的异步任务不提前最终结算，恢复沿用 request_id。


## 官方价格预填

新建计费组时可从内置目录把官方单价复制到草稿，保存后按普通计费组编辑、绑定和备份。
这一步让作者确认所用渠道的价格，目录更新也不会改写已保存的计费组。
模型参数和计费组共用正式模型 ID，输入长度区间和促销有效期写在组名中。GPT-5.6 Sol 保留
上市标准价和截至 2026-11-30 的促销草稿，两种价格各有 272K 上下文分档。计费组使用固定
单价，记录时沿用所绑定的组。正式标准价、促销截止日期和长输入区间各有可选草稿，
由作者选用和重新绑定。千问采用百炼新加坡国际部署的 USD 标准价和隐式缓存价。

单价维度为输入、缓存读取和输出，每百万 token 计价。当前计费组没有独立缓存写入、
缓存存储或工具收费字段。图片模型使用已有的图文分模态单价。Gemini 图片响应里的思考
token 计入非图片输出，图片 token 按图片单价单独记账。

规格与价格核对日期为 2026-11-23。当前来源为
[OpenAI API](https://developers.openai.com/api/docs/pricing)、
[Claude API](https://platform.claude.com/docs/en/about-claude/pricing)、
[Gemini Developer API](https://ai.google.dev/gemini-api/docs/pricing)、
[Alibaba Cloud Model Studio](https://www.alibabacloud.com/help/en/model-studio/model-pricing)。
