export interface ProtoKnowledgeItem {
  id: string;
  name: string;
  category: string;
  summary: string;
}

export interface ProtoSharedKnowledge {
  premise: string;
  notes: string;
  pool: Array<{ entryId: string; resident: boolean }>;
}

export interface ProtoCastMember {
  id: string;
  control: "agent" | "player";
  name: string;
  roleDesc: string;
  modelId: string;
  personaInstruction: string;
  privatePool: Array<{ entryId: string; resident: boolean; hidden?: boolean }>;
  areaName: string;
}

export interface ProtoTimelineNode {
  id: string;
  label: string;
  summary: string;
  status: "planned" | "active" | "settled";
}

export interface ProtoScene {
  id: string;
  title: string;
  timelineNodeId: string;
  premise: string;
  goal: string;
  status: "draft" | "active" | "settled" | "discarded";
  castIds: string[];
  autoInteract: boolean;
  autoTurnLimit: number;
  fallbackMode: "pause" | "heuristic";
  staleUpstream?: boolean;
  summary?: string;
}

export interface ProtoTurn {
  index: number;
  kind: "dialogue" | "director" | "system";
  actorId: string | null;
  actorName: string;
  controlledBy: "agent" | "author";
  visibility: "public" | { only: string[] };
  targetActorIds?: string[];
  systemEvent?: { type: "enter" | "leave" | "beat"; actorId?: string };
  at: string;
  text: string;
  trace?: ProtoTurnTrace;
}

export interface ProtoTurnTrace {
  residentPersona: string[];
  sharedKnowledgeHits: string[];
  privateLoreHits: string[];
  causalAreaHits: string[];
  blockedFutureOrUnjoined: number;
  estimatedTokens: number;
}

export interface ProtoMemoryRecord {
  id: string;
  castId: string;
  kind: "pact" | "todo" | "scene" | "event" | "bond" | "note";
  title: string;
  body: string;
  status: "open" | "done" | "void";
  storySceneId: string | null;
  resolvedInSceneId?: string | null;
  turn: number;
  keys: string[];
}

export interface ProtoAreaEntry {
  id: string;
  castId: string;
  title: string;
  summary: string;
  body: string;
  keys: string[];
  storySceneId: string | null;
}

export type ProtoPlayerStance =
  | { mode: "director"; targetCastId: string | null }
  | { mode: "player-role"; playerCastId: string }
  | { mode: "takeover"; castId: string };

export interface ProtoSettlementDraft {
  castId: string;
  castName: string;
  turnCount: number;
  skip: boolean;
  title: string;
  body: string;
  keys: string;
}

export interface ProtoStory {
  id: string;
  title: string;
  sharedKnowledge: ProtoSharedKnowledge;
  cast: ProtoCastMember[];
  nodes: ProtoTimelineNode[];
  scenes: ProtoScene[];
  turnsByScene: Record<string, ProtoTurn[]>;
  memories: ProtoMemoryRecord[];
  areaEntries: ProtoAreaEntry[];
  cursorNodeId: string;
  activeSceneId: string;
}

export const CATALOG_KNOWLEDGE: ProtoKnowledgeItem[] = [
  { id: "kb-port", name: "雾港港口", category: "地点", summary: "七日浓雾封航，子时码头宵禁，只有三号栈桥留着一盏防风灯。" },
  { id: "kb-lighthouse", name: "白礁灯塔值守规程", category: "规则", summary: "主灯每晚日落必亮；两短一长铜哨表示有旧航线船只请求靠岸。" },
  { id: "kb-route", name: "旧航线商船", category: "势力", summary: "十年前沉没的商船留下半份海图与未兑现的货单。" },
  { id: "kb-letter", name: "港务处密信", category: "物件", summary: "盖有双锚火漆的密信，记录着今夜二号货舱的真实买主。" },
  { id: "kb-inn", name: "雪原边驿", category: "地点", summary: "北境大雪封山前的最后一间驿站，炉火彻夜不熄。" },
  { id: "kb-tower", name: "北境观测塔", category: "地点", summary: "约定的雪停会面地点，塔底藏着旧日信标。" },
];

export const MODEL_OPTIONS = [
  { value: "跟随全局 · Qwen3", label: "跟随全局 · Qwen3" },
  { value: "Claude Sonnet", label: "Claude Sonnet" },
  { value: "Gemini Pro", label: "Gemini Pro" },
  { value: "Qwen3-32B", label: "Qwen3-32B" },
];

export const MEMORY_KIND_LABELS: Record<ProtoMemoryRecord["kind"], string> = {
  pact: "约定",
  todo: "待办",
  scene: "前情",
  event: "事件",
  bond: "关系",
  note: "备注",
};

export function createInitialStories(): ProtoStory[] {
  return [
    {
      id: "st-fog-harbor",
      title: "雾港暗潮",
      sharedKnowledge: {
        premise: "雾港连续七日浓雾封航，港务局与旧航线商会的密信正在暗中转手。各方都在子时前赶往三号栈桥与灯塔。",
        notes: "公开前提：主灯塔每晚日落必亮；码头子时宵禁，巡逻队每隔一刻钟经过二号货舱。",
        pool: [
          { entryId: "kb-port", resident: true },
          { entryId: "kb-lighthouse", resident: false },
          { entryId: "kb-route", resident: false },
        ],
      },
      cast: [
        {
          id: "sc-shen",
          control: "agent",
          name: "沈砚",
          roleDesc: "白礁灯塔守灯人 · 冷静克制",
          modelId: "Claude Sonnet",
          personaInstruction: "说话简短，先观察再回答。对旧航线海图极为谨慎，不轻易向未在场者吐露细节。",
          privatePool: [{ entryId: "kb-route", resident: true }],
          areaName: "沈砚 · 雾港手记",
        },
        {
          id: "sc-lin",
          control: "agent",
          name: "林晚",
          roleDesc: "旧航线信使 · 机敏多疑",
          modelId: "Gemini Pro",
          personaInstruction: "习惯把关键物件藏在袖口，话里留三分试探。只在确认安全后才交出密信。",
          privatePool: [{ entryId: "kb-letter", resident: true }],
          areaName: "林晚 · 信使备忘",
        },
        {
          id: "sc-wei",
          control: "agent",
          name: "魏三",
          roleDesc: "码头货舱管事 · 市侩老练",
          modelId: "跟随全局 · Qwen3",
          personaInstruction: "开口先算账与利害，对上一场客栈里的事毫不知情。察觉有人试探时反客为主。",
          privatePool: [{ entryId: "kb-port", resident: false }],
          areaName: "魏三 · 货舱账目",
        },
        {
          id: "sc-xu",
          control: "player",
          name: "许砚",
          roleDesc: "旧航线领航员（玩家自建角色）",
          modelId: "跟随全局 · Qwen3",
          personaInstruction: "由玩家本人扮演。",
          privatePool: [],
          areaName: "玩家角色",
        },
      ],
      nodes: [
        { id: "tn-1", label: "T1 · 第一夜 · 雾港客栈", summary: "沈砚与林晚在客栈暗中对过暗号，魏三此时尚在货舱。", status: "settled" },
        { id: "tn-2", label: "T2 · 次日雨夜 · 码头与灯塔", summary: "雨夜子时前，码头密会与灯塔值守两线并行推进。", status: "active" },
        { id: "tn-3", label: "T3 · 第三日黎明 · 北城门", summary: "雾散前最后一次汇合与对峙。", status: "planned" },
      ],
      scenes: [
        {
          id: "sn-1",
          title: "客栈暗谈",
          timelineNodeId: "tn-1",
          premise: "客栈二楼雅间，窗外浓雾压低了街灯。",
          goal: "沈砚与林晚确认火漆密信与旧航图交接条件。",
          status: "settled",
          castIds: ["sc-shen", "sc-lin"],
          autoInteract: true,
          autoTurnLimit: 3,
          fallbackMode: "pause",
          summary: "沈砚与林晚约定子时前在码头碰头，并立下雪雾未散前不交出完整海图的约定。魏三未参与本场。",
        },
        {
          id: "sn-2a",
          title: "码头密会",
          timelineNodeId: "tn-2",
          premise: "大雨倾盆，三号栈桥尽头的风灯在海风里剧烈晃动，二号货舱方向隐约传来脚步声。",
          goal: "沈砚、林晚与魏三在雨夜码头试探彼此底牌，决定是否交接密信。",
          status: "active",
          castIds: ["sc-shen", "sc-lin", "sc-wei"],
          autoInteract: true,
          autoTurnLimit: 3,
          fallbackMode: "pause",
        },
        {
          id: "sn-2b",
          title: "灯塔值守室（平行线）",
          timelineNodeId: "tn-2",
          premise: "同一时刻的白礁灯塔顶层，潮汐钟刚刚敲过十一下。",
          goal: "确认主灯燃料与两短一长铜哨信号是否被外人篡改。",
          status: "active",
          castIds: ["sc-shen"],
          autoInteract: false,
          autoTurnLimit: 2,
          fallbackMode: "pause",
        },
        {
          id: "sn-3",
          title: "城门对峙",
          timelineNodeId: "tn-3",
          premise: "黎明薄雾稍散，北城门石阶上积着夜雨。",
          goal: "四方汇合，摊牌密信真伪。",
          status: "draft",
          castIds: ["sc-shen", "sc-lin", "sc-wei", "sc-xu"],
          autoInteract: true,
          autoTurnLimit: 3,
          fallbackMode: "pause",
        },
      ],
      turnsByScene: {
        "sn-1": [
          {
            index: 1,
            kind: "director",
            actorId: null,
            actorName: "导演",
            controlledBy: "author",
            visibility: "public",
            at: "00:02",
            text: "客栈二楼炭盆将熄，桌上只放着半枚铜哨。",
          },
          {
            index: 2,
            kind: "dialogue",
            actorId: "sc-lin",
            actorName: "林晚",
            controlledBy: "agent",
            visibility: "public",
            targetActorIds: ["sc-shen"],
            at: "00:03",
            text: "*她把袖口压在桌面边缘，声音压得极低。*\n「密信明天子时之前我只交给你。海图呢，你真打算带在身上？」",
          },
          {
            index: 3,
            kind: "dialogue",
            actorId: "sc-shen",
            actorName: "沈砚",
            controlledBy: "agent",
            visibility: "public",
            targetActorIds: ["sc-lin"],
            at: "00:04",
            text: "*他指尖拨正铜哨，没有立刻伸手去碰桌上的纸笺。*\n「海图半页在灯塔，雾散之前谁也拿不走全部。明夜码头见，别让第三个人知道。」",
          },
        ],
        "sn-2a": [
          {
            index: 1,
            kind: "director",
            actorId: null,
            actorName: "导演",
            controlledBy: "author",
            visibility: "public",
            at: "00:10",
            text: "雨点砸在木栈桥上，风灯的光只照得出三步远。",
          },
          {
            index: 2,
            kind: "dialogue",
            actorId: "sc-shen",
            actorName: "沈砚",
            controlledBy: "agent",
            visibility: "public",
            targetActorIds: ["sc-lin"],
            at: "00:11",
            text: "*他收拢伞骨，目光越过林晚肩头瞥了一眼黑暗里的货棚。*\n「你比约定的时刻晚了半刻，密信带来了吗？」",
            trace: {
              residentPersona: ["沈砚（主条目）", "沈砚扮演指令"],
              sharedKnowledgeHits: ["雾港港口（公共常驻）", "故事公共前提"],
              privateLoreHits: ["旧航线商船（私有常驻）"],
              causalAreaHits: ["T1 客栈暗谈前情（280 字）"],
              blockedFutureOrUnjoined: 1,
              estimatedTokens: 2180,
            },
          },
          {
            index: 3,
            kind: "director",
            actorId: null,
            actorName: "导演",
            controlledBy: "author",
            visibility: { only: ["sc-lin"] },
            at: "00:11",
            text: "你袖中暗藏的密信边缘已被雨水打湿，火漆有些松动。",
          },
          {
            index: 4,
            kind: "dialogue",
            actorId: "sc-lin",
            actorName: "林晚",
            controlledBy: "agent",
            visibility: "public",
            targetActorIds: ["sc-shen"],
            at: "00:12",
            text: "*她下意识护住左袖，把伞檐压低半分。*\n「巡逻队刚从二号货舱拐过去。东西在身上，但这里不止我们两个人的呼吸声。」",
            trace: {
              residentPersona: ["林晚（主条目）", "林晚扮演指令"],
              sharedKnowledgeHits: ["雾港港口（公共常驻）", "故事公共前提"],
              privateLoreHits: ["港务处密信（私有常驻）"],
              causalAreaHits: ["T1 客栈暗谈前情（240 字）"],
              blockedFutureOrUnjoined: 1,
              estimatedTokens: 2040,
            },
          },
          {
            index: 5,
            kind: "system",
            actorId: "sc-wei",
            actorName: "系统",
            controlledBy: "author",
            visibility: "public",
            systemEvent: { type: "enter", actorId: "sc-wei" },
            at: "00:13",
            text: "魏三提着一盏防风马灯，从二号货舱阴影里走了出来。",
          },
          {
            index: 6,
            kind: "dialogue",
            actorId: "sc-shen",
            actorName: "沈砚",
            controlledBy: "author",
            visibility: "public",
            targetActorIds: ["sc-wei"],
            at: "00:14",
            text: "*他不动声色侧过半步，把林晚挡在光影边缘之外。*\n「魏管事这么晚还在清点货舱？巡逻队刚才可没往这边照灯。」",
          },
        ],
        "sn-2b": [
          {
            index: 1,
            kind: "director",
            actorId: null,
            actorName: "导演",
            controlledBy: "author",
            visibility: "public",
            at: "00:10",
            text: "灯塔铜钟走过十一下，值守桌上的煤油炉微微发颤。",
          },
        ],
        "sn-3": [],
      },
      memories: [
        {
          id: "m1",
          castId: "sc-shen",
          kind: "pact",
          title: "雾散前不交出完整海图",
          body: "与林晚在客栈约定：只凭信物对口，海图仍拆留半页在灯塔。",
          status: "open",
          storySceneId: "sn-1",
          turn: 3,
          keys: ["海图", "灯塔", "林晚"],
        },
        {
          id: "m2",
          castId: "sc-shen",
          kind: "event",
          title: "魏三深夜出现在二号货舱旁",
          body: "他在巡逻队离开的空档提灯现身，袖口带着桐油味。",
          status: "open",
          storySceneId: "sn-2a",
          turn: 5,
          keys: ["魏三", "货舱", "桐油"],
        },
        {
          id: "m3",
          castId: "sc-shen",
          kind: "note",
          title: "黎明城门已确认内应身份（下游记录演示）",
          body: "在 T3 城门对峙中记录，在 T1/T2 上下文中被因果过滤屏蔽。",
          status: "open",
          storySceneId: "sn-3",
          turn: 1,
          keys: ["城门", "内应"],
        },
        {
          id: "m4",
          castId: "sc-lin",
          kind: "todo",
          title: "把火漆密信亲手交给沈砚",
          body: "注意避开第三人视线；若火漆受潮需先核对暗纹。",
          status: "open",
          storySceneId: "sn-1",
          turn: 2,
          keys: ["密信", "火漆", "沈砚"],
        },
        {
          id: "m5",
          castId: "sc-lin",
          kind: "event",
          title: "密信边缘已被雨水打湿",
          body: "来自导演私密提示：仅自己知道信封火漆有些松动。",
          status: "open",
          storySceneId: "sn-2a",
          turn: 3,
          keys: ["雨水", "密信", "火漆"],
        },
        {
          id: "m6",
          castId: "sc-wei",
          kind: "note",
          title: "盯紧二号货舱今晚的异常动向",
          body: "刚从货舱出来撞见沈砚和陌生女子，不知他们昨晚在客栈谈过什么。",
          status: "open",
          storySceneId: "sn-2a",
          turn: 5,
          keys: ["货舱", "沈砚"],
        },
      ],
      areaEntries: [
        {
          id: "area-shen-1",
          castId: "sc-shen",
          title: "T1 · 客栈暗谈前情",
          summary: "与林晚约定次夜码头交接，但雾散前绝不交出完整海图。",
          body: "我在客栈雅间把半枚铜哨摆回桌面，确认林晚确实受旧航线委托而来。",
          keys: ["客栈", "林晚", "海图", "铜哨"],
          storySceneId: "sn-1",
        },
        {
          id: "area-lin-1",
          castId: "sc-lin",
          title: "T1 · 客栈暗号确认",
          summary: "沈砚警惕性极高，只肯在确认安全后再谈海图。",
          body: "火漆密信还贴身收着，沈砚并没有直接伸手讨要，而是约在码头。",
          keys: ["客栈", "沈砚", "密信"],
          storySceneId: "sn-1",
        },
      ],
      cursorNodeId: "tn-2",
      activeSceneId: "sn-2a",
    },
    {
      id: "st-snow-pact",
      title: "雪原旧约（独立故事）",
      sharedKnowledge: {
        premise: "大雪封山前的最后一夜，北境观测塔下只剩两人留守。",
        notes: "公共前提：无线电已中断三小时，天亮前第一班雪橇才会到达。",
        pool: [
          { entryId: "kb-inn", resident: true },
          { entryId: "kb-tower", resident: false },
        ],
      },
      cast: [
        {
          id: "sc-ji",
          control: "agent",
          name: "季衡",
          roleDesc: "观测站气象员 · 沉稳寡言",
          modelId: "Claude Sonnet",
          personaInstruction: "语气温和但固执，记得雪原旧约。",
          privatePool: [],
          areaName: "季衡 · 观测站日志",
        },
        {
          id: "sc-su",
          control: "agent",
          name: "苏棠",
          roleDesc: "地质测绘员 · 敏锐果断",
          modelId: "Gemini Pro",
          personaInstruction: "说话直来直去，对无线电中断另有怀疑。",
          privatePool: [],
          areaName: "苏棠 · 勘测手记",
        },
      ],
      nodes: [
        { id: "tn-s1", label: "T1 · 暴雪夜 · 观测塔底层", summary: "两人盘点仅剩的电池与手绘坐标。", status: "active" },
      ],
      scenes: [
        {
          id: "sn-s1",
          title: "炉火旁的对表",
          timelineNodeId: "tn-s1",
          premise: "铁皮炉里的松木发出轻微噼啪声，窗外风雪拍打着防风百叶。",
          goal: "决定是否在暴雪停歇前步行前往北坡信标。",
          status: "active",
          castIds: ["sc-ji", "sc-su"],
          autoInteract: true,
          autoTurnLimit: 3,
          fallbackMode: "pause",
        },
      ],
      turnsByScene: {
        "sn-s1": [
          {
            index: 1,
            kind: "director",
            actorId: null,
            actorName: "导演",
            controlledBy: "author",
            visibility: "public",
            at: "00:20",
            text: "本故事与「雾港暗潮」记忆完全隔离，角色各自拥有独立记事本与记忆区。",
          },
        ],
      },
      memories: [
        {
          id: "m-s1",
          castId: "sc-ji",
          kind: "pact",
          title: "雪停后立刻去北坡核对信标",
          body: "答应过队长天亮前把备用蓄电池送过去。",
          status: "open",
          storySceneId: "sn-s1",
          turn: 1,
          keys: ["北坡", "信标", "雪停"],
        },
      ],
      areaEntries: [],
      cursorNodeId: "tn-s1",
      activeSceneId: "sn-s1",
    },
  ];
}

export function simulateActorReply(opts: {
  actor: ProtoCastMember;
  presentActors: ProtoCastMember[];
  recentTurns: ProtoTurn[];
  directorNote?: string;
  sceneOrder: number;
  blockedFutureOrUnjoined: number;
  sharedCount: number;
  causalAreaCount: number;
}): {
  text: string;
  targetActorIds: string[];
  newMemory?: Omit<ProtoMemoryRecord, "id" | "turn" | "storySceneId">;
  trace: ProtoTurnTrace;
} {
  const others = opts.presentActors.filter((c) => c.id !== opts.actor.id);
  const lastTurn = opts.recentTurns[opts.recentTurns.length - 1];
  const playerActor = others.find((c) => c.control === "player");
  const nextAi =
    others.find((c) => c.control === "agent" && c.id !== lastTurn?.actorId) ??
    others.find((c) => c.control === "agent");

  // 如果刚由玩家角色入场或上一轮在场有玩家角色且轮流几率命中，偶尔点名玩家演示暂停交棒
  let target: ProtoCastMember | undefined = nextAi;
  if (playerActor && opts.recentTurns.length % 4 === 3) {
    target = playerActor;
  } else if (lastTurn?.actorId && lastTurn.actorId !== opts.actor.id && others.some((c) => c.id === lastTurn.actorId)) {
    // 偶尔直接回敬上一位说话的人，或在三人局里把话抛向第三人
    target = nextAi ?? others[0];
  }

  const targetIds = target ? [target.id] : [];
  const hint = opts.directorNote?.trim();

  let text = "";
  if (opts.actor.id === "sc-shen") {
    text = hint
      ? `*他顺着场面中的细微动静抬起眼帘，指节轻轻叩了叩伞柄。*\n「${hint.replace(/[。！]$/, "")}——既然都在这里，不如把话摆到台面上。」`
      : target?.id === "sc-wei"
        ? `*沈砚将风灯朝栈桥边沿递了半寸，声线稳得像潮水退去后的礁石。*\n「魏管事既然也在，不妨说说二号货舱今晚到底装了什么。」`
        : `*他收回落在雨幕里的视线，指尖摸了摸衣袋里的半截铜哨。*\n「风声太紧，这一步不能走错。先听听你怎么看。」`;
  } else if (opts.actor.id === "sc-lin") {
    text = hint
      ? `*她指尖按紧袖口内侧，微微侧身让开灯光的正面照射。*\n「好吧，照这个意思说——我把信封给你看一眼，但只限现在。」`
      : target?.id === "sc-shen"
        ? `*林晚抬眼迎上沈砚的目光，嘴角微抿。*\n「火漆确实被雨淋软了，不过里面的字迹一点没花——你要不要现在验真伪？」`
        : `*她顺手把伞柄换到左手，目光警惕地落在对面人袖口。*\n「别绕弯子了，货舱里的钥匙是不是在你手里？」`;
  } else if (opts.actor.id === "sc-wei") {
    text = hint
      ? `*魏三哼笑一声，把马灯往胸前收了收，眼神在两人之间打了个转。*\n「你们两位倒会挑地方聊——怎么，刚从客栈赶过来？」`
      : `*他搓了搓被雨水打湿的手背，皮笑肉不笑地把灯挑高了些。*\n「二号货舱里不过是几箱防潮桐油，值当两位守着三号栈桥吹冷风？倒是这位姑娘袖口藏的，挺金贵啊。」`;
  } else {
    text = hint
      ? `*${opts.actor.name}微微颔首，将目光投向对话中心。*\n「${hint}」`
      : `*${opts.actor.name}沉吟片刻，接过方才的话茬。*\n「${target ? `${target.name}，` : ""}先把眼下的局势理清楚，再决定下一步怎么走。」`;
  }

  const newMemory =
    opts.recentTurns.length % 3 === 1
      ? {
          castId: opts.actor.id,
          kind: "note" as const,
          title: `${opts.actor.name}记下：留意${target?.name ?? "在场众人"}的态度变化`,
          body: `在场景第 ${opts.recentTurns.length + 1} 轮互动中观察到关键试探，后续可据此追问。`,
          status: "open" as const,
          keys: [opts.actor.name, target?.name ?? "对峙"],
        }
      : undefined;

  return {
    text,
    targetActorIds: targetIds,
    newMemory,
    trace: {
      residentPersona: [`${opts.actor.name}（主条目）`, `${opts.actor.name}扮演指令`],
      sharedKnowledgeHits: opts.sharedCount > 0 ? [`故事公共知识（${opts.sharedCount} 项）`, "故事公共前提"] : ["故事公共前提"],
      privateLoreHits: opts.actor.privatePool.length > 0 ? [`私有知识池（${opts.actor.privatePool.length} 项）`] : ["无私有常驻条目"],
      causalAreaHits: opts.causalAreaCount > 0 ? [`因果早于 T${opts.sceneOrder + 1} 的记忆区（${opts.causalAreaCount} 条）`] : ["本场景无更早记忆区命中"],
      blockedFutureOrUnjoined: opts.blockedFutureOrUnjoined,
      estimatedTokens: 1890 + opts.recentTurns.length * 140,
    },
  };
}
