export type ModelCapability = "chat" | "vision" | "image" | "translation" | "transcription" | "embedding" | "rerank";
export type ModelGroup = { id: string; name: string; memberIds: string[] };
export type PrototypeModel = { id: string; name: string; provider: string; capabilities: ModelCapability[]; enabled: boolean };
export type ModelGroupSurface = { id: string; label: string; capability: ModelCapability; location: string; prompt: string; reply: string };

export const prototypeModels: PrototypeModel[] = [
  { id: "cedar", name: "Cedar Pro", provider: "北辰", capabilities: ["chat", "vision"], enabled: true },
  { id: "atlas", name: "Atlas Writer", provider: "远行", capabilities: ["chat"], enabled: true },
  { id: "iris", name: "Iris Flash", provider: "棱镜", capabilities: ["chat", "vision"], enabled: true },
  { id: "slate", name: "Slate Local", provider: "本地", capabilities: ["chat"], enabled: false },
  { id: "canvas", name: "Canvas 2", provider: "棱镜", capabilities: ["image"], enabled: true },
  { id: "palette", name: "Palette Studio", provider: "北辰", capabilities: ["image"], enabled: true },
  { id: "kana", name: "Kana Translate", provider: "本地", capabilities: ["translation"], enabled: true },
  { id: "lexicon", name: "Lexicon JP–CN", provider: "远行", capabilities: ["translation"], enabled: true },
  { id: "sonic", name: "Sonic ASR", provider: "北辰", capabilities: ["transcription"], enabled: true },
  { id: "echo", name: "Echo Listen", provider: "远行", capabilities: ["transcription"], enabled: true },
  { id: "vector", name: "Vector Text", provider: "北辰", capabilities: ["embedding"], enabled: true },
  { id: "rank", name: "Rank Text", provider: "北辰", capabilities: ["rerank"], enabled: true },
  { id: "order", name: "Order Rerank", provider: "本地", capabilities: ["rerank"], enabled: true },
  { id: "index", name: "Index Embed", provider: "本地", capabilities: ["embedding"], enabled: true },
];

export const initialGroups: ModelGroup[] = [
  { id: "writing", name: "写作主力", memberIds: ["cedar", "atlas", "iris"] },
  { id: "illustration", name: "配图备用", memberIds: ["canvas", "palette"] },
  { id: "language", name: "日中翻译", memberIds: ["kana", "lexicon"] },
  { id: "audio", name: "音频转写", memberIds: ["sonic", "echo"] },
  { id: "retrieval", name: "语义检索", memberIds: ["vector", "index"] },
  { id: "reranking", name: "检索重排", memberIds: ["rank", "order"] },
  { id: "offline", name: "本地写作", memberIds: ["slate"] },
];

export const capabilityLabels: Record<ModelCapability, string> = {
  chat: "对话", vision: "视觉理解", image: "生成图片", translation: "翻译", transcription: "转写", embedding: "向量", rerank: "重排",
};

export const featuredSurfaces: ModelGroupSurface[] = [
  { id: "assistant", label: "对话助手", capability: "chat", location: "写作工作区 · AI 助手", prompt: "这段开场还能怎样写，才能让读者更早注意到旧车站的异样？", reply: "可以先写一个不合时宜的细节。比如月台上的钟明明停了，列车时刻表却刚刚翻过一页。让叙述者先听见纸页的声音，读者会比他更早察觉异样。" },
  { id: "continue", label: "续写", capability: "chat", location: "写作工作区 · 生成 · 续写", prompt: "从月台上的钟接着写，保持克制的语气。", reply: "她往前走了几步，才发现钟的玻璃内侧蒙着一层水汽。月台没有风，站牌下那张列车时刻表却慢慢翻过了一页。" },
  { id: "rewrite", label: "重写", capability: "chat", location: "写作工作区 · 生成 · 重写", prompt: "把选中的两句改得更简洁，保留时间与地点。", reply: "末班车已经开走。旧月台上，只有那只钟还亮着。" },
  { id: "roleplay", label: "扮演", capability: "chat", location: "扮演 · 末班车之后", prompt: "我走到值班室门口，敲了敲窗。还有车吗？", reply: "值班员把搪瓷杯放下，朝窗外看了一眼。\n\n「时刻表上没有了。」他说，「不过你要是等那一班，最好别站在灯下。」" },
];

export const otherSurfaces: ModelGroupSurface[] = [
  { id: "role-config", label: "角色模型配置", capability: "chat", location: "扮演 · 花名册 · 编辑角色", prompt: "预览「值班员」使用的模型或模型组。", reply: "「门还没锁，你自己过去看看。」" },
  { id: "consistency", label: "一致性核对", capability: "chat", location: "写作工作区 · 一致性核对 · 跟随全局模型", prompt: "核对《旧车站》里的时间和地点是否一致。", reply: "发现一处时间冲突。开场写末班车已离站，稍后又写末班车即将进站。" },
  { id: "lore", label: "知识库生成", capability: "chat", location: "知识库 · 生成条目", prompt: "根据现有文稿生成「旧车站」条目草稿。", reply: "旧车站位于河湾以北，末班车后仍留一盏灯。值班员保管一本未公开的时刻表。" },
  { id: "library", label: "文库摘要", capability: "chat", location: "文库 · 摘要", prompt: "为这份文稿生成一段摘要。", reply: "旅人错过末班车，在旧月台发现一本仍在翻页的时刻表。" },
  { id: "image-prompt", label: "配图提示词", capability: "chat", location: "生成图片 · 提示词模型", prompt: "把「雨夜旧月台」改写成适合配图的提示词。", reply: "雨夜的空月台，一盏暖色站灯映在积水中，远处的站牌几乎隐入雾里，横幅构图，右侧留白。" },
  { id: "image", label: "生图与配图", capability: "image", location: "知识库 · 条目配图 / 头像 · 文档配图", prompt: "生成一张雨夜旧月台的横幅配图，构图留白。", reply: "已返回 1 张模拟候选图。" },
  { id: "vision", label: "看图子代理", capability: "vision", location: "设置 · AI 配置 · 子代理 · 看图", prompt: "读取示例配图，并概括与文稿相关的细节。", reply: "画面中有空旷的月台、积水和一盏亮灯，远处站牌的文字无法辨认。" },
  { id: "writer", label: "写手子代理", capability: "chat", location: "设置 · AI 配置 · 子代理 · 写手", prompt: "按助手给出的写作方案起草一段新正文。", reply: "候车室最后一盏灯熄灭时，她听见月台上响起了脚步声。" },
  { id: "translation", label: "日中翻译", capability: "translation", location: "设置 · AI 配置 · 子代理 · 翻译", prompt: "駅の時計は、午前零時で止まっていた。", reply: "车站的钟停在了午夜零点。" },
  { id: "transcription", label: "音频转写", capability: "transcription", location: "设置 · AI 配置 · 子代理 · 转写", prompt: "转写示例素材「车站采访.wav」。", reply: "00:00–00:04　那只钟停了很多年了，每天晚上还是会亮。" },
  { id: "embedding", label: "语义检索", capability: "embedding", location: "项目 · 语义检索 · 向量模型", prompt: "用选中的向量模型组查询「末班车」。", reply: "演示向量查询完成。命中《旧车站》及知识库条目「乘车时刻」。《旧车站》的索引使用同一份示例向量空间。" },
  { id: "rerank", label: "检索重排", capability: "rerank", location: "项目 · 语义检索 · 重排模型", prompt: "按与「末班车」的相关度重排三条搜索结果。", reply: "重排完成。「乘车时刻」排第一，《旧车站》排第二，「值班室」排第三。" },
  { id: "memory", label: "历史摘要", capability: "chat", location: "设置 · AI 配置 · 上下文与记忆 · 摘要模型", prompt: "把上一次对话压缩成一段可续接的历史摘要。", reply: "作者在旧车站遇到值班员，得知还有一班未列在时刻表上的车。" },
];

export const findPrototypeModel = (id: string) => prototypeModels.find((model) => model.id === id);
