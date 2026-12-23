# 可扩展模型配置库（`models/`）

> **状态：`living`** — 本文说明外挂模型参数包（`models/*.json`）的目录结构、覆盖规则、格式约定与同步机制。

## 1. 两级目录与覆盖规则

- **内置层（随应用打包）**：仓库根目录 `models/*.json`，构建期通过 Vite `import.meta.glob` 以原始文本内联打包，确保冷启动零 I/O 且单测同步可用。
- **用户安装层**：`<appDataDir>/models/*.json`（与主题目录对称；**不设项目级目录**）。
- **只支持 `.json`**：扫描时忽略子目录、以 `.` 开头的隐藏文件（如 `.catalog-installed.json`）以及保留文件 `index.json` / `schema.json`。
- **用户覆盖内置**：
  - 用户文件的 `pack.id` 与内置包相同时，整包替代内置包（用于在线同步更新或整族定制）。
  - 用户文件的 `pack.id` 不同、但 `models[].id` 与内置模型相同时，单条覆盖该内置模型（在预设下拉中保持原槽位顺序）。
  - 删除用户文件并重新载入后，自动恢复内置定义。
- **边界**：模型 JSON **只描述模型自身属性**（标识、类型、模态、上下文/输出上限、思考档位与参数、工具/严格 Schema、采样限制、出图方言）。计费组价格（`src/lib/ai/feeGroupPresets.ts`）与平台/上游实测格（`src/lib/ai/capability/cells/platform.ts` / `upstream.ts`）继续留在 TypeScript 中维护。

## 2. 文件格式（`schemaVersion: 1`）

完整 JSON Schema 见 [`models/schema.json`](../../models/schema.json)。最小示例：

```json
{
  "schemaVersion": 1,
  "pack": {
    "id": "custom-models",
    "vendor": "Custom",
    "family": "Custom LLM",
    "name": "Custom Models",
    "desc": { "zh": "自定义模型示例", "en": "Example custom models" },
    "version": "1.0.0"
  },
  "defaults": {
    "type": "multimodal",
    "modalities": { "input": ["text", "image"], "output": ["text"] }
  },
  "models": [
    {
      "id": "my-model-1",
      "name": "My Model 1",
      "aliases": ["my-model-latest"],
      "limits": { "contextSize": 128000, "maxOutput": 16384 },
      "thinking": {
        "mode": "optional",
        "effortFamily": "openai",
        "levels": ["off", "low", "medium", "high"],
        "nativeProtocols": ["openai", "responses"]
      },
      "tools": { "strictJsonSchema": true }
    }
  ]
}
```

### 安全匹配器优先级（无任意正则）

每条记录的 `match` 仅支持声明式规则，按优先级从高到低匹配：

1. `exact`（完全匹配，rank 0）
2. `boundaryPrefix`（边界前缀 `^<prefix>(?:$|[:.-])`，rank 1，长前缀优先）
3. `prefix`（普通前缀 `startsWith`，rank 2，长前缀优先）
4. `contains`（子串包含，rank 3，长子串优先）

同级规则下，用户层（`user`）始终优先于内置层（`builtin`）。

### `limits.prefillOnly`

- `true`：`contextSize` 与 `maxOutput` 仅用于新建模型抽屉的预填，不写入全局 `catalogFact`（例如 Anthropic 的 `maxOutput` 不得进入 `max_tokens`）。
- `["contextSize"]` / `["maxOutput"]`：仅指定字段为预填专用。

## 3. 在线同步

- 入口：**设置 → 渠道与模型 → 模型配置库… → 在线目录**。
- 零后台自动请求：仅在用户切换到「在线目录」标签或点击「检查更新」时经 `privacyFetch(..., "models")` 拉取 `models/index.json`。
- 下载文件通过 `size` + `sha256` 校验与 `validateModelPackText` 校验后，采用 `.part` 原子重命名写入 `<appDataDir>/models/`，记录于 `.catalog-installed.json`，并立即刷新内存注册表。
- 五态状态：`builtin-current`（内置已是最新）、`available`（可安装）、`installed`（已同步）、`update`（有更新）、`modified`（本地已修改）。

## 4. 新增或更新内置模型包

1. 在 `models/` 下新增或编辑 `<pack-id>.json`（文件名必须与 `pack.id` 一致）。
2. 运行 `pnpm models:index` 重新生成 `models/index.json`。
3. 如新增内置预设（`preset: true`），在 `src/lib/ai/feeGroupPresets.ts` 补齐对应定价草稿以通过 `modelPresets.test.ts` 的 1:1 校验。
4. 运行 `pnpm exec vitest run src/lib/ai/__tests__/modelPackExamples.test.ts src/lib/ai/__tests__/modelPresets.test.ts`。
