import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BookMarked,
  Check,
  ChevronRight,
  Compass,
  EyeOff,
  GitBranch,
  Lock,
  MessageSquarePlus,
  Minus,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Sun,
  UserCheck,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { Select } from "../../src/components/common/Select";
import { applyThemeId } from "../../src/lib/theme/scheme";
import { themes } from "./fixtures";
import {
  CATALOG_KNOWLEDGE,
  MEMORY_KIND_LABELS,
  MODEL_OPTIONS,
  createInitialStories,
  simulateActorReply,
  type ProtoAreaEntry,
  type ProtoCastMember,
  type ProtoMemoryRecord,
  type ProtoPlayerStance,
  type ProtoScene,
  type ProtoSettlementDraft,
  type ProtoStory,
  type ProtoTimelineNode,
  type ProtoTurn,
} from "./storyTheaterFixtures";
import "./story-theater.css";

type RightTab = "director" | "notebook" | "trace";
type PauseReason = "idle" | "limit" | "awaiting-player" | "natural" | "aborted";

function ScriptLines({ text, isDirector }: { text: string; isDirector: boolean }) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return (
    <div className={isDirector ? "st-script-director" : "st-script-body"}>
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        const isAction = !isDirector && trimmed.startsWith("*") && trimmed.endsWith("*") && trimmed.length > 2;
        return (
          <div key={idx} className={isAction ? "st-script-action" : undefined}>
            {isAction ? trimmed.slice(1, -1) : trimmed}
          </div>
        );
      })}
    </div>
  );
}

export function StoryTheater() {
  const [stories, setStories] = useState<ProtoStory[]>(() => createInitialStories());
  const [activeStoryId, setActiveStoryId] = useState<string>("st-fog-harbor");
  const [theme, setTheme] = useState<string>("paper");
  const [narrowPreview, setNarrowPreview] = useState(false);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<RightTab>("director");

  const [stance, setStance] = useState<ProtoPlayerStance>({ mode: "director", targetCastId: null });
  const [composerTarget, setComposerTarget] = useState<string>("public");
  const [composerText, setComposerText] = useState("");
  const [chimeNote, setChimeNote] = useState("");

  // 编排运行态
  const [runningActorId, setRunningActorId] = useState<string | null>(null);
  const [streamingText, setStreamingText] = useState("");
  const [burstCompleted, setBurstCompleted] = useState(0);
  const [pauseReason, setPauseReason] = useState<PauseReason>("idle");
  const [awaitingLabel, setAwaitingLabel] = useState("");
  const [selectedTraceTurn, setSelectedTraceTurn] = useState<number | null>(null);

  // 记事本 & 弹窗态
  const [notebookCastId, setNotebookCastId] = useState<string>("sc-shen");
  const [noteForm, setNoteForm] = useState<Partial<ProtoMemoryRecord> | null>(null);
  const [areaExpanded, setAreaExpanded] = useState(true);
  const [areaForm, setAreaForm] = useState<Partial<ProtoAreaEntry> | null>(null);

  const [sharedModalOpen, setSharedModalOpen] = useState(false);
  const [editingCast, setEditingCast] = useState<ProtoCastMember | null>(null);
  const [newCastOpen, setNewCastOpen] = useState(false);
  const [newCastName, setNewCastName] = useState("");
  const [newCastControl, setNewCastControl] = useState<"agent" | "player">("agent");
  const [newStoryOpen, setNewStoryOpen] = useState(false);
  const [newStoryTitle, setNewStoryTitle] = useState("");
  const [settlementDrafts, setSettlementDrafts] = useState<ProtoSettlementDraft[] | null>(null);
  const [settlementSummary, setSettlementSummary] = useState("");
  const [soloNotice, setSoloNotice] = useState(false);

  const story = stories.find((s) => s.id === activeStoryId) ?? stories[0];
  const scene = story.scenes.find((sc) => sc.id === story.activeSceneId) ?? story.scenes[0];
  const turns = story.turnsByScene[scene.id] ?? [];

  const nodeOrderMap = useMemo(() => {
    const map = new Map<string, number>();
    story.nodes.forEach((n, i) => map.set(n.id, i));
    return map;
  }, [story.nodes]);

  const sceneOrderMap = useMemo(() => {
    const map = new Map<string, number>();
    story.scenes.forEach((sc) => map.set(sc.id, nodeOrderMap.get(sc.timelineNodeId) ?? 0));
    return map;
  }, [story.scenes, nodeOrderMap]);

  const currentNode = story.nodes.find((n) => n.id === scene.timelineNodeId) ?? story.nodes[0];
  const currentOrder = nodeOrderMap.get(scene.timelineNodeId) ?? 0;

  const castById = useMemo(() => {
    const map = new Map<string, ProtoCastMember>();
    story.cast.forEach((c) => map.set(c.id, c));
    return map;
  }, [story.cast]);

  const presentCast = useMemo(
    () => scene.castIds.map((id) => castById.get(id)).filter((c): c is ProtoCastMember => !!c),
    [scene.castIds, castById],
  );
  const absentCast = useMemo(
    () => story.cast.filter((c) => !scene.castIds.includes(c.id)),
    [story.cast, scene.castIds],
  );
  const aiCast = useMemo(() => story.cast.filter((c) => c.control === "agent"), [story.cast]);

  const lastTurn = turns[turns.length - 1];
  const unaddressedPresentAi = useMemo(() => {
    const addressed = new Set(lastTurn?.targetActorIds ?? []);
    return presentCast.filter(
      (c) =>
        c.control === "agent" &&
        c.id !== lastTurn?.actorId &&
        !addressed.has(c.id) &&
        !(stance.mode === "takeover" && stance.castId === c.id),
    );
  }, [presentCast, lastTurn, stance]);

  // 用 ref 保存最新状态与运行控制，保证互动进行中修改开关与轮数上限立即生效
  const runTokenRef = useRef(0);
  const storiesRef = useRef(stories);
  storiesRef.current = stories;
  const activeStoryIdRef = useRef(activeStoryId);
  activeStoryIdRef.current = activeStoryId;
  const stanceRef = useRef(stance);
  stanceRef.current = stance;

  useEffect(() => {
    return () => {
      runTokenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (settlementDrafts) setSettlementDrafts(null);
      else if (editingCast) setEditingCast(null);
      else if (sharedModalOpen) setSharedModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settlementDrafts, editingCast, sharedModalOpen]);

  useEffect(() => {
    if (!aiCast.some((c) => c.id === notebookCastId)) {
      setNotebookCastId(aiCast[0]?.id ?? story.cast[0]?.id ?? "");
    }
  }, [story.id, aiCast, notebookCastId, story.cast]);

  useEffect(() => {
    setNoteForm(null);
    setAreaForm(null);
  }, [story.id, scene.id, scene.status]);

  const updateStory = (storyId: string, updater: (prev: ProtoStory) => ProtoStory) => {
    const next = storiesRef.current.map((s) => (s.id === storyId ? updater(s) : s));
    storiesRef.current = next;
    setStories(next);
  };

  const updateScene = (storyId: string, sceneId: string, updater: (prev: ProtoScene) => ProtoScene) => {
    updateStory(storyId, (s) => ({
      ...s,
      scenes: s.scenes.map((sc) => (sc.id === sceneId ? updater(sc) : sc)),
    }));
  };

  const stopOrchestration = (reason: PauseReason = "aborted") => {
    runTokenRef.current += 1;
    setRunningActorId(null);
    setStreamingText("");
    setPauseReason(reason);
  };

  const chooseTheme = (id: string) => {
    const found = themes.find((item) => item.value === id);
    if (!found) return;
    applyThemeId(found.value, found.scheme);
    setTheme(found.value);
  };

  const resetAll = () => {
    stopOrchestration("idle");
    const fresh = createInitialStories();
    storiesRef.current = fresh;
    activeStoryIdRef.current = "st-fog-harbor";
    setStories(fresh);
    setActiveStoryId("st-fog-harbor");
    setStance({ mode: "director", targetCastId: null });
    setComposerTarget("public");
    setBurstCompleted(0);
    setAwaitingLabel("");
    setSelectedTraceTurn(null);
    setSettlementDrafts(null);
    setNoteForm(null);
    setAreaForm(null);
    setSharedModalOpen(false);
    setEditingCast(null);
    setNewCastOpen(false);
    setNewStoryOpen(false);
    setSoloNotice(false);
  };

  // 切换或接管角色时，如果正在运行则抢占中止
  const switchStance = (next: ProtoPlayerStance) => {
    if (runningActorId) stopOrchestration("aborted");
    setStance(next);
    setAwaitingLabel("");
    if (next.mode !== "director") setComposerTarget("public");
  };

  const adjustAutoLimit = (delta: number) => {
    const next = Math.max(1, Math.min(10, scene.autoTurnLimit + delta));
    updateScene(story.id, scene.id, (sc) => ({ ...sc, autoTurnLimit: next }));
  };

  const toggleAutoInteract = () => {
    updateScene(story.id, scene.id, (sc) => ({ ...sc, autoInteract: !sc.autoInteract }));
  };

  // 核心异步编排模拟：每次循环步实时读取 storiesRef 中的 autoInteract / autoTurnLimit
  const runActorBurst = async (opts: {
    initialQueue: Array<{ actorId: string; directorNote?: string }>;
    forceSteps?: number;
    startingBurst?: number;
  }) => {
    const token = ++runTokenRef.current;
    const targetStoryId = activeStoryIdRef.current;
    const snapStory = storiesRef.current.find((s) => s.id === targetStoryId);
    if (!snapStory) return;
    const targetSceneId = snapStory.activeSceneId;

    const queue = [...opts.initialQueue];
    let completed = opts.startingBurst ?? 0;
    let consecutiveSame = 0;
    let prevActor: string | null = null;
    setBurstCompleted(completed);
    setPauseReason("idle");
    setAwaitingLabel("");

    while (runTokenRef.current === token) {
      const liveStory = storiesRef.current.find((s) => s.id === targetStoryId);
      const liveScene = liveStory?.scenes.find((sc) => sc.id === targetSceneId);
      if (!liveStory || !liveScene || liveScene.status === "settled" || liveScene.status === "discarded") break;

      const nextItem = queue.shift();
      if (!nextItem) {
        setPauseReason("natural");
        break;
      }

      const actor = liveStory.cast.find((c) => c.id === nextItem.actorId);
      const curStance = stanceRef.current;
      const isTakenOver = curStance.mode === "takeover" && curStance.castId === nextItem.actorId;
      if (!actor || !liveScene.castIds.includes(actor.id)) continue;

      if (actor.control === "player" || isTakenOver) {
        setAwaitingLabel(`${actor.name}（${isTakenOver ? "你已接管" : "玩家角色"}）`);
        setPauseReason("awaiting-player");
        break;
      }

      // 每次开始前实时检查开关与上限（第 0 步允许作者点名或导演插话先跑 1 轮）
      const liveLimit = opts.forceSteps ?? liveScene.autoTurnLimit;
      if (completed > 0 && (!liveScene.autoInteract || completed >= liveLimit)) {
        setPauseReason(!opts.forceSteps && liveScene.autoInteract && completed >= liveScene.autoTurnLimit ? "limit" : "idle");
        break;
      }

      if (actor.id === prevActor && consecutiveSame >= 2) {
        setPauseReason("natural");
        break;
      }

      setRunningActorId(actor.id);
      const liveTurns = liveStory.turnsByScene[liveScene.id] ?? [];
      const presentActors = liveScene.castIds
        .map((id) => liveStory.cast.find((c) => c.id === id))
        .filter((c): c is ProtoCastMember => !!c);

      const liveOrder = new Map<string, number>();
      liveStory.nodes.forEach((n, i) => liveOrder.set(n.id, i));
      const curSceneOrder = liveOrder.get(liveScene.timelineNodeId) ?? 0;

      const actorMemories = liveStory.memories.filter((m) => m.castId === actor.id);
      const blockedMemories = actorMemories.filter((m) => {
        if (!m.storySceneId) return false;
        const sc = liveStory.scenes.find((x) => x.id === m.storySceneId);
        if (!sc || sc.status === "discarded") return true;
        return (liveOrder.get(sc.timelineNodeId) ?? 0) >= curSceneOrder && sc.id !== liveScene.id;
      }).length;

      const causalArea = liveStory.areaEntries.filter((a) => {
        if (a.castId !== actor.id) return false;
        if (!a.storySceneId) return true;
        const sc = liveStory.scenes.find((x) => x.id === a.storySceneId);
        return sc ? sc.status !== "discarded" && (liveOrder.get(sc.timelineNodeId) ?? 0) < curSceneOrder : false;
      });

      const reply = simulateActorReply({
        actor,
        presentActors,
        recentTurns: liveTurns,
        directorNote: nextItem.directorNote,
        sceneOrder: curSceneOrder,
        blockedFutureOrUnjoined: blockedMemories,
        sharedCount: liveStory.sharedKnowledge.pool.length,
        causalAreaCount: causalArea.length,
      });

      // 模拟流式吐字，期间持续检查是否被中止
      const chunks = reply.text.match(/[\s\S]{1,12}/g) ?? [reply.text];
      let built = "";
      for (const ch of chunks) {
        if (runTokenRef.current !== token) return;
        built += ch;
        setStreamingText(built);
        await new Promise((r) => setTimeout(r, 95));
      }
      if (runTokenRef.current !== token) return;

      const nextTurnIndex = (storiesRef.current.find((s) => s.id === targetStoryId)?.turnsByScene[targetSceneId]?.length ?? 0) + 1;
      const nowStamp = new Date().toTimeString().slice(0, 5);
      const newTurn: ProtoTurn = {
        index: nextTurnIndex,
        kind: "dialogue",
        actorId: actor.id,
        actorName: actor.name,
        controlledBy: "agent",
        visibility: "public",
        targetActorIds: reply.targetActorIds,
        at: nowStamp,
        text: reply.text,
        trace: reply.trace,
      };

      updateStory(targetStoryId, (s) => {
        const prevTurns = s.turnsByScene[targetSceneId] ?? [];
        const nextMemories = reply.newMemory
          ? [
              ...s.memories,
              {
                ...reply.newMemory,
                id: `m${Date.now().toString().slice(-4)}`,
                storySceneId: targetSceneId,
                turn: nextTurnIndex,
              },
            ]
          : s.memories;
        return {
          ...s,
          turnsByScene: { ...s.turnsByScene, [targetSceneId]: [...prevTurns, newTurn] },
          memories: nextMemories,
        };
      });

      setRunningActorId(null);
      setStreamingText("");
      setSelectedTraceTurn(nextTurnIndex);

      completed += 1;
      setBurstCompleted(completed);
      consecutiveSame = actor.id === prevActor ? consecutiveSame + 1 : 1;
      prevActor = actor.id;

      // 轮次结束后，实时重读最新的开关与轮数上限决定是否把 targetActorIds 接力入队
      const afterStory = storiesRef.current.find((s) => s.id === targetStoryId);
      const afterScene = afterStory?.scenes.find((sc) => sc.id === targetSceneId);
      const afterStance = stanceRef.current;
      const targetId = reply.targetActorIds[0];

      if (!afterScene || !targetId) {
        setPauseReason("natural");
        break;
      }
      const targetMember = afterStory?.cast.find((c) => c.id === targetId);
      const targetTakenOver = afterStance.mode === "takeover" && afterStance.castId === targetId;
      if (targetMember && (targetMember.control === "player" || targetTakenOver)) {
        setAwaitingLabel(`${actor.name} 正在对 ${targetMember.name}（${targetTakenOver ? "你已接管" : "玩家角色"}）说话`);
        setPauseReason("awaiting-player");
        break;
      }

      const currentCap = opts.forceSteps ?? afterScene.autoTurnLimit;
      if (!afterScene.autoInteract || completed >= currentCap) {
        setPauseReason(!opts.forceSteps && afterScene.autoInteract && completed >= afterScene.autoTurnLimit ? "limit" : "idle");
        break;
      }

      queue.push({ actorId: targetId });
      await new Promise((r) => setTimeout(r, 180));
    }

    if (runTokenRef.current === token) {
      setRunningActorId(null);
      setStreamingText("");
    }
  };

  const handleSend = (autoChain = true) => {
    const text = composerText.trim();
    if (!text) return;
    if (runningActorId) stopOrchestration("aborted");

    const nowStamp = new Date().toTimeString().slice(0, 5);
    const nextIndex = turns.length + 1;
    let newTurn: ProtoTurn;
    let initialQueue: Array<{ actorId: string; directorNote?: string }> = [];

    const firstPresentAi = presentCast.find(
      (c) => c.control === "agent" && !(stance.mode === "takeover" && stance.castId === c.id),
    );

    if (stance.mode === "director") {
      const isPrivate = composerTarget.startsWith("private:");
      const isAt = composerTarget.startsWith("at:");
      const targetId = isPrivate
        ? composerTarget.slice(8)
        : isAt
          ? composerTarget.slice(3)
          : stance.targetCastId;

      newTurn = {
        index: nextIndex,
        kind: "director",
        actorId: null,
        actorName: isPrivate ? `导演 · 私密提示` : "导演",
        controlledBy: "author",
        visibility: isPrivate && targetId ? { only: [targetId] } : "public",
        targetActorIds: targetId ? [targetId] : undefined,
        at: nowStamp,
        text,
      };
      const pickId = targetId ?? firstPresentAi?.id;
      if (pickId) initialQueue = [{ actorId: pickId }];
    } else if (stance.mode === "player-role") {
      const pMember = castById.get(stance.playerCastId);
      const rawAtId = composerTarget.startsWith("at:") ? composerTarget.slice(3) : "";
      const targetId =
        rawAtId && rawAtId !== stance.playerCastId && presentCast.some((c) => c.id === rawAtId)
          ? rawAtId
          : firstPresentAi?.id;
      newTurn = {
        index: nextIndex,
        kind: "dialogue",
        actorId: stance.playerCastId,
        actorName: pMember?.name ?? "玩家",
        controlledBy: "author",
        visibility: "public",
        targetActorIds: targetId ? [targetId] : undefined,
        at: nowStamp,
        text,
      };
      if (targetId) initialQueue = [{ actorId: targetId }];
    } else {
      const tMember = castById.get(stance.castId);
      const otherAi = presentCast.find((c) => c.control === "agent" && c.id !== stance.castId);
      const rawAtId = composerTarget.startsWith("at:") ? composerTarget.slice(3) : "";
      const targetId =
        rawAtId && rawAtId !== stance.castId && presentCast.some((c) => c.id === rawAtId)
          ? rawAtId
          : otherAi?.id;
      newTurn = {
        index: nextIndex,
        kind: "dialogue",
        actorId: stance.castId,
        actorName: tMember?.name ?? "角色",
        controlledBy: "author",
        visibility: "public",
        targetActorIds: targetId ? [targetId] : undefined,
        at: nowStamp,
        text,
      };
      if (targetId) initialQueue = [{ actorId: targetId }];
    }

    updateStory(story.id, (s) => ({
      ...s,
      scenes: s.scenes.map((sc) => (sc.id === scene.id && sc.status === "draft" ? { ...sc, status: "active" } : sc)),
      turnsByScene: { ...s.turnsByScene, [scene.id]: [...(s.turnsByScene[scene.id] ?? []), newTurn] },
    }));
    setComposerText("");

    if (initialQueue.length > 0 && (autoChain || scene.autoInteract)) {
      void runActorBurst({ initialQueue, forceSteps: autoChain ? undefined : 1 });
    }
  };

  const triggerStepOrBurst = (steps?: number) => {
    const firstEligible =
      (lastTurn?.targetActorIds?.[0] &&
        presentCast.some((c) => c.id === lastTurn.targetActorIds?.[0] && c.control === "agent")
        ? lastTurn.targetActorIds[0]
        : presentCast.find((c) => c.control === "agent" && !(stance.mode === "takeover" && stance.castId === c.id))?.id);
    if (!firstEligible) return;
    void runActorBurst({
      initialQueue: [{ actorId: firstEligible }],
      forceSteps: steps,
      startingBurst: 0,
    });
  };

  const requestChimeIn = (castId: string) => {
    if (runningActorId) stopOrchestration("aborted");
    const note = chimeNote.trim();
    setChimeNote("");
    void runActorBurst({
      initialQueue: [{ actorId: castId, directorNote: note || "主动插话回应当前局面" }],
      forceSteps: scene.autoInteract ? undefined : 1,
    });
  };

  const toggleCastPresence = (member: ProtoCastMember, pullAndSpeak = false) => {
    const present = scene.castIds.includes(member.id);
    if (present && runningActorId === member.id) {
      stopOrchestration("idle");
    }
    const nowStamp = new Date().toTimeString().slice(0, 5);
    const sysTurn: ProtoTurn = {
      index: turns.length + 1,
      kind: "system",
      actorId: member.id,
      actorName: "系统",
      controlledBy: "author",
      visibility: "public",
      systemEvent: { type: present ? "leave" : "enter", actorId: member.id },
      at: nowStamp,
      text: present ? `${member.name} 离开了本场。` : `${member.name} 进入了当前场景。`,
    };
    updateStory(story.id, (s) => ({
      ...s,
      scenes: s.scenes.map((sc) =>
        sc.id === scene.id
          ? { ...sc, castIds: present ? sc.castIds.filter((id) => id !== member.id) : [...sc.castIds, member.id] }
          : sc,
      ),
      turnsByScene: { ...s.turnsByScene, [scene.id]: [...(s.turnsByScene[scene.id] ?? []), sysTurn] },
    }));
    if (
      present
      && (
        (stance.mode === "takeover" && stance.castId === member.id)
        || (stance.mode === "player-role" && stance.playerCastId === member.id)
      )
    ) {
      setStance({ mode: "director", targetCastId: null });
    }
    if (present && (composerTarget === `at:${member.id}` || composerTarget === `private:${member.id}`)) {
      setComposerTarget("public");
    }
    if (!present && pullAndSpeak && member.control === "agent") {
      void runActorBurst({
        initialQueue: [{ actorId: member.id, directorNote: "刚刚入场，对眼前局面做出第一反应" }],
        forceSteps: 1,
      });
    }
  };

  const rewindToTurn = (keepBefore: number) => {
    if (scene.status === "settled" || scene.status === "discarded") return;
    stopOrchestration("idle");
    let finalCastIds: string[] = [];
    updateStory(story.id, (s) => {
      const allTurns = s.turnsByScene[scene.id] ?? [];
      const kept = allTurns.filter((t) => t.index < keepBefore);
      const dropped = allTurns.filter((t) => t.index >= keepBefore);
      const restoredCastIds = [...(s.scenes.find((sc) => sc.id === scene.id)?.castIds ?? [])];
      for (let i = dropped.length - 1; i >= 0; i--) {
        const t = dropped[i];
        if (t.kind !== "system" || !t.systemEvent?.actorId) continue;
        const cid = t.systemEvent.actorId;
        if (t.systemEvent.type === "enter") {
          const idx = restoredCastIds.indexOf(cid);
          if (idx >= 0) restoredCastIds.splice(idx, 1);
        } else if (t.systemEvent.type === "leave") {
          if (!restoredCastIds.includes(cid)) restoredCastIds.push(cid);
        }
      }
      finalCastIds = restoredCastIds;
      return {
        ...s,
        scenes: s.scenes.map((sc) => (sc.id === scene.id ? { ...sc, castIds: restoredCastIds } : sc)),
        turnsByScene: {
          ...s.turnsByScene,
          [scene.id]: kept,
        },
        memories: s.memories
          .filter((m) => !(m.storySceneId === scene.id && m.turn > 0 && m.turn >= keepBefore))
          .map((m) => (m.resolvedInSceneId === scene.id && m.status !== "open" ? { ...m, status: "open" as const, resolvedInSceneId: null } : m)),
      };
    });
    if (
      (stance.mode === "takeover" && !finalCastIds.includes(stance.castId))
      || (stance.mode === "player-role" && !finalCastIds.includes(stance.playerCastId))
    ) {
      setStance({ mode: "director", targetCastId: null });
    }
    const targetActor = composerTarget.startsWith("private:")
      ? composerTarget.slice("private:".length)
      : composerTarget.startsWith("at:")
        ? composerTarget.slice("at:".length)
        : null;
    if (targetActor && !finalCastIds.includes(targetActor)) {
      setComposerTarget("public");
    }
  };

  const insertTimelineNode = (atIndex: number) => {
    stopOrchestration("idle");
    setStance({ mode: "director", targetCastId: null });
    setComposerTarget("public");
    setSelectedTraceTurn(null);
    const id = `tn-${Date.now().toString(36)}`;
    const sceneId = `sn-${Date.now().toString(36)}`;
    const newNode: ProtoTimelineNode = {
      id,
      label: `新插入时间点（位于位置 ${atIndex + 1}）`,
      summary: "中段回插或新扩展的叙事时间点。",
      status: "active",
    };
    const newScene: ProtoScene = {
      id: sceneId,
      title: "新场景",
      timelineNodeId: id,
      premise: "请在此补充开场环境与前提。",
      goal: "明确本场想推进的剧情目标。",
      status: "active",
      castIds: story.cast.slice(0, 2).map((c) => c.id),
      autoInteract: true,
      autoTurnLimit: 3,
      fallbackMode: "pause",
    };
    updateStory(story.id, (s) => {
      const nodes = [...s.nodes];
      nodes.splice(atIndex, 0, newNode);
      return {
        ...s,
        nodes,
        scenes: [...s.scenes, newScene],
        turnsByScene: { ...s.turnsByScene, [sceneId]: [] },
        activeSceneId: sceneId,
      };
    });
  };

  const addParallelScene = (nodeId: string) => {
    stopOrchestration("idle");
    setStance({ mode: "director", targetCastId: null });
    setComposerTarget("public");
    setSelectedTraceTurn(null);
    const sceneId = `sn-${Date.now().toString(36)}`;
    const countOnNode = story.scenes.filter((sc) => sc.timelineNodeId === nodeId).length + 1;
    const newScene: ProtoScene = {
      id: sceneId,
      title: `平行场景 ${countOnNode}`,
      timelineNodeId: nodeId,
      premise: "同一时间节点下的另一条平行线索。",
      goal: "并行展开另一处角色互动。",
      status: "active",
      castIds: story.cast.filter((c) => c.control === "agent").slice(0, 1).map((c) => c.id),
      autoInteract: true,
      autoTurnLimit: 3,
      fallbackMode: "pause",
    };
    updateStory(story.id, (s) => ({
      ...s,
      scenes: [...s.scenes, newScene],
      turnsByScene: { ...s.turnsByScene, [sceneId]: [] },
      activeSceneId: sceneId,
    }));
  };

  const advanceTimelineCursor = () => {
    const idx = story.nodes.findIndex((n) => n.id === story.cursorNodeId);
    if (idx < 0 || idx + 1 >= story.nodes.length) return;
    stopOrchestration("idle");
    setStance({ mode: "director", targetCastId: null });
    setComposerTarget("public");
    setSelectedTraceTurn(null);
    const nextNode = story.nodes[idx + 1];
    const nextScene = story.scenes.find((sc) => sc.timelineNodeId === nextNode.id && sc.status !== "discarded");
    updateStory(story.id, (s) => ({
      ...s,
      nodes: s.nodes.map((n, i) =>
        i === idx ? { ...n, status: "settled" } : i === idx + 1 ? { ...n, status: "active" } : n,
      ),
      cursorNodeId: nextNode.id,
      activeSceneId: nextScene?.id ?? s.activeSceneId,
    }));
  };

  const openSettlement = () => {
    const counts = new Map<string, number>();
    turns.forEach((t) => {
      if (t.kind === "dialogue" && t.actorId) counts.set(t.actorId, (counts.get(t.actorId) ?? 0) + 1);
    });
    const drafts: ProtoSettlementDraft[] = story.cast
      .filter((c) => c.control === "agent" && (counts.get(c.id) ?? 0) > 0)
      .map((c) => ({
        castId: c.id,
        castName: c.name,
        turnCount: counts.get(c.id) ?? 0,
        skip: false,
        title: `${scene.title} · ${c.name}的第一人称前情`,
        body: `我在「${scene.title}」亲历了这番交锋（仅包含我当时在场且可见的 ${counts.get(c.id) ?? 0} 轮对话）。`,
        keys: `${scene.title},${c.name}`,
      }));
    setSettlementDrafts(drafts);
    setSettlementSummary(`本场「${scene.title}」完成了关键交互，参演角色各自沉淀主观前情。`);
  };

  const commitSettlement = () => {
    if (!settlementDrafts) return;
    stopOrchestration("idle");
    const nowOrder = currentOrder;
    updateStory(story.id, (s) => {
      const nextMemories = [...s.memories];
      const nextArea = [...s.areaEntries];
      for (const d of settlementDrafts) {
        if (d.skip) continue;
        nextMemories.push({
          id: `m-${Date.now().toString(36)}-${d.castId}`,
          castId: d.castId,
          kind: "scene",
          title: d.title.trim() || `${scene.title}前情`,
          body: d.body.trim(),
          status: "open",
          storySceneId: scene.id,
          turn: 0,
          keys: d.keys.split(",").map((k) => k.trim()).filter(Boolean),
        });
        nextArea.push({
          id: `area-${Date.now().toString(36)}-${d.castId}`,
          castId: d.castId,
          title: d.title.trim() || `${scene.title}前情`,
          summary: d.body.trim().slice(0, 60),
          body: d.body.trim(),
          keys: d.keys.split(",").map((k) => k.trim()).filter(Boolean),
          storySceneId: scene.id,
        });
      }
      const nextScenes = s.scenes.map((sc) => {
        if (sc.id === scene.id) return { ...sc, status: "settled" as const, summary: settlementSummary };
        const scOrder = sceneOrderMap.get(sc.id) ?? 0;
        if (scOrder > nowOrder && sc.status === "settled" && sc.castIds.some((id) => scene.castIds.includes(id))) {
          return { ...sc, staleUpstream: true };
        }
        return sc;
      });
      return { ...s, memories: nextMemories, areaEntries: nextArea, scenes: nextScenes };
    });
    setSettlementDrafts(null);
  };

  const discardCurrentScene = () => {
    if (scene.status === "settled" || scene.status === "discarded") return;
    stopOrchestration("idle");
    setNoteForm(null);
    setAreaForm(null);
    updateStory(story.id, (s) => ({
      ...s,
      scenes: s.scenes.map((sc) => (sc.id === scene.id ? { ...sc, status: "discarded" } : sc)),
      memories: s.memories
        .filter((m) => m.storySceneId !== scene.id)
        .map((m) => (m.resolvedInSceneId === scene.id && m.status !== "open" ? { ...m, status: "open" as const, resolvedInSceneId: null } : m)),
    }));
  };

  // 当前记事本选中角色的数据
  const notebookMember = castById.get(notebookCastId) ?? aiCast[0];
  const notebookRecords = useMemo(
    () => story.memories.filter((m) => m.castId === notebookMember?.id),
    [story.memories, notebookMember?.id],
  );
  const notebookArea = useMemo(
    () => story.areaEntries.filter((a) => a.castId === notebookMember?.id),
    [story.areaEntries, notebookMember?.id],
  );

  // 取材追溯目标轮次
  const aiTurns = useMemo(() => turns.filter((t) => t.kind === "dialogue" && t.controlledBy === "agent"), [turns]);
  const activeTraceTurn =
    aiTurns.find((t) => t.index === selectedTraceTurn) ?? aiTurns[aiTurns.length - 1] ?? null;

  const composerTargetOptions = useMemo(() => {
    const opts = [{ value: "public", label: "公开（所有在场角色可见）" }];
    if (stance.mode === "director") {
      presentCast
        .filter((c) => c.control === "agent")
        .forEach((c) => opts.push({ value: `private:${c.id}`, label: `私密提示 · 仅 ${c.name} 可见` }));
    }
    presentCast.forEach((c) => {
      if (stance.mode === "takeover" && stance.castId === c.id) return;
      if (stance.mode === "player-role" && stance.playerCastId === c.id) return;
      opts.push({ value: `at:${c.id}`, label: `@ 指定 ${c.name} 回复` });
    });
    return opts;
  }, [presentCast, stance]);

  const shellClass = [
    "st-shell",
    narrowPreview ? "st-narrow st-narrow-frame" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={shellClass}>
      {/* ── Top Chrome Bar ── */}
      <header className="st-topbar">
        <div className="st-topbar-left">
          <a className="st-back-link" href="#overview">
            <ArrowLeft size={14} />
            原型工作台
          </a>
          <div className="st-mode-switch" role="group" aria-label="剧场模式预览">
            <button
              type="button"
              className="st-mode-btn"
              aria-pressed={soloNotice}
              onClick={() => setSoloNotice(true)}
            >
              自由扮演
            </button>
            <button
              type="button"
              className="st-mode-btn"
              aria-pressed={!soloNotice}
              onClick={() => setSoloNotice(false)}
            >
              故事
            </button>
          </div>
          <span className="st-demo-pill">
            <span className="st-demo-dot" />
            交互原型 · 模拟 AI
          </span>
        </div>

        <div className="st-topbar-right">
          <button
            type="button"
            className="st-btn st-btn-sm"
            onClick={() => setNarrowPreview((v) => !v)}
          >
            {narrowPreview ? "切回宽屏" : "窄窗 (900px)"}
          </button>
          <Select
            ariaLabel="原型主题"
            className="st-select-trigger"
            value={theme}
            options={themes.map((item) => ({ value: item.value, label: item.label }))}
            onChange={chooseTheme}
          />
          <button
            type="button"
            className="st-btn st-btn-sm st-btn-ghost"
            aria-label="切换日夜明暗"
            onClick={() => {
              const isDark = themes.find((t) => t.value === theme)?.scheme === "dark";
              chooseTheme(isDark ? "paper" : "night");
            }}
          >
            {themes.find((t) => t.value === theme)?.scheme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          </button>
          <button type="button" className="st-btn st-btn-sm" onClick={resetAll}>
            <RotateCcw size={12} />
            重置示例
          </button>
        </div>
      </header>

      {soloNotice ? (
        <main style={{ display: "grid", placeItems: "center", padding: 32 }}>
          <div className="st-modal" style={{ maxWidth: 520 }}>
            <div className="st-modal-head">
              <h2>单人「自由扮演」入口（并存兼容）</h2>
              <button type="button" className="st-btn st-btn-sm" onClick={() => setSoloNotice(false)}>
                切回故事
              </button>
            </div>
            <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.7 }}>
              正式应用中，剧场顶部的「自由扮演 | 故事」切换会把旧的 1 对 1 扮演与新的故事模块并行隔离。
              单人编辑页原型可前往 <a href="#role-editor">#role-editor</a> 查看。
            </p>
            <div className="st-modal-foot">
              <button type="button" className="st-btn st-btn-primary" onClick={() => setSoloNotice(false)}>
                返回故事工作区
              </button>
            </div>
          </div>
        </main>
      ) : (
        <div className={`st-workspace ${rightOpen ? "" : "st-right-closed"}`}>
          {/* ── Left Rail: Story, Shared Knowledge, Cast, Timeline ── */}
          <aside className="st-left-rail" aria-label="故事与时间线侧栏">
            <div className="st-rail-section">
              <div className="st-rail-head">
                <span className="st-rail-title">当前故事</span>
                <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => setNewStoryOpen((v) => !v)}>
                  <Plus size={12} />
                  新建
                </button>
              </div>
              <Select
                ariaLabel="切换故事"
                className="st-select-trigger"
                value={story.id}
                options={stories.map((s) => ({ value: s.id, label: s.title }))}
                onChange={(id) => {
                  stopOrchestration("idle");
                  setActiveStoryId(id);
                  setStance({ mode: "director", targetCastId: null });
                  setComposerTarget("public");
                  setNoteForm(null);
                  setAreaForm(null);
                  setSelectedTraceTurn(null);
                  setEditingCast(null);
                  setSettlementDrafts(null);
                }}
              />
              {newStoryOpen && (
                <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                  <input
                    className="st-input"
                    placeholder="故事标题…"
                    value={newStoryTitle}
                    onChange={(e) => setNewStoryTitle(e.target.value)}
                  />
                  <button
                    type="button"
                    className="st-btn st-btn-sm st-btn-primary"
                    onClick={() => {
                      const title = newStoryTitle.trim();
                      if (!title) return;
                      const stId = `st-${Date.now().toString(36)}`;
                      const tnId = `tn-${Date.now().toString(36)}`;
                      const snId = `sn-${Date.now().toString(36)}`;
                      const firstCastId = `sc-${Date.now().toString(36)}`;
                      const created: ProtoStory = {
                        id: stId,
                        title,
                        sharedKnowledge: { premise: "新故事开篇背景。", notes: "", pool: [] },
                        cast: [
                          {
                            id: firstCastId,
                            control: "agent",
                            name: "新角色",
                            roleDesc: "故事主角",
                            modelId: "跟随全局 · Qwen3",
                            personaInstruction: "按故事背景扮演。",
                            privatePool: [],
                            areaName: `${title} · 记忆区`,
                          },
                        ],
                        nodes: [{ id: tnId, label: "T1 · 开篇", summary: "故事起点。", status: "active" }],
                        scenes: [
                          {
                            id: snId,
                            title: "序幕",
                            timelineNodeId: tnId,
                            premise: "等待导演写入开场。",
                            goal: "建立初始冲突。",
                            status: "active",
                            castIds: [firstCastId],
                            autoInteract: true,
                            autoTurnLimit: 3,
                            fallbackMode: "pause",
                          },
                        ],
                        turnsByScene: { [snId]: [] },
                        memories: [],
                        areaEntries: [],
                        cursorNodeId: tnId,
                        activeSceneId: snId,
                      };
                      const nextStories = [...storiesRef.current, created];
                      stopOrchestration("idle");
                      storiesRef.current = nextStories;
                      activeStoryIdRef.current = stId;
                      setStories(nextStories);
                      setActiveStoryId(stId);
                      setStance({ mode: "director", targetCastId: null });
                      setComposerTarget("public");
                      setNoteForm(null);
                      setAreaForm(null);
                      setSelectedTraceTurn(null);
                      setEditingCast(null);
                      setSettlementDrafts(null);
                      setNewStoryTitle("");
                      setNewStoryOpen(false);
                    }}
                  >
                    创建
                  </button>
                </div>
              )}
              <div className="st-shared-card">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong style={{ color: "var(--color-text-primary)" }}>公共背景与知识</strong>
                  <button type="button" className="st-btn st-btn-sm st-btn-tinted" onClick={() => setSharedModalOpen(true)}>
                    编辑 ({story.sharedKnowledge.pool.length})
                  </button>
                </div>
                <span style={{ lineHeight: 1.5 }}>{story.sharedKnowledge.premise.slice(0, 44)}…</span>
              </div>
            </div>

            <div className="st-rail-section">
              <div className="st-rail-head">
                <span className="st-rail-title">故事角色 ({story.cast.length})</span>
                <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => setNewCastOpen((v) => !v)}>
                  <UserPlus size={12} />
                  添加
                </button>
              </div>
              {newCastOpen && (
                <div className="st-panel-card" style={{ marginBottom: 8 }}>
                  <input
                    className="st-input"
                    placeholder="角色名称…"
                    value={newCastName}
                    onChange={(e) => setNewCastName(e.target.value)}
                  />
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="st-pill-btn"
                      aria-pressed={newCastControl === "agent"}
                      onClick={() => setNewCastControl("agent")}
                    >
                      AI 角色
                    </button>
                    <button
                      type="button"
                      className="st-pill-btn"
                      aria-pressed={newCastControl === "player"}
                      onClick={() => setNewCastControl("player")}
                    >
                      玩家角色
                    </button>
                    <button
                      type="button"
                      className="st-btn st-btn-sm st-btn-primary"
                      style={{ marginLeft: "auto" }}
                      onClick={() => {
                        const name = newCastName.trim();
                        if (!name) return;
                        const id = `sc-${Date.now().toString(36)}`;
                        updateStory(story.id, (s) => ({
                          ...s,
                          cast: [
                            ...s.cast,
                            {
                              id,
                              control: newCastControl,
                              name,
                              roleDesc: newCastControl === "agent" ? "新加入故事角色" : "玩家自建角色",
                              modelId: "跟随全局 · Qwen3",
                              personaInstruction: "按人设自然参与场景。",
                              privatePool: [],
                              areaName: `${name} · 记忆区`,
                            },
                          ],
                        }));
                        setNewCastName("");
                        setNewCastOpen(false);
                      }}
                    >
                      确定
                    </button>
                  </div>
                </div>
              )}
              <div className="st-cast-list">
                {story.cast.map((member) => {
                  const inScene = scene.castIds.includes(member.id);
                  const memCount = story.memories.filter((m) => m.castId === member.id && m.status === "open").length;
                  return (
                    <button
                      key={member.id}
                      type="button"
                      className="st-cast-row"
                      onClick={() => setEditingCast(member)}
                      title="点击修改角色人设、模型与私有知识"
                    >
                      <span className={`st-avatar ${member.control === "player" ? "st-avatar-player" : ""}`}>
                        {[...member.name].slice(-1)[0]}
                      </span>
                      <div className="st-cast-meta">
                        <div className="st-cast-name">
                          <span>{member.name}</span>
                          <span className="st-badge st-badge-neutral">
                            {member.control === "player" ? "玩家" : "AI"}
                          </span>
                          {inScene && <span className="st-badge">在场</span>}
                        </div>
                        <div className="st-cast-sub">
                          {member.control === "agent" ? `${member.modelId} · ${memCount} 条记忆` : member.roleDesc}
                        </div>
                      </div>
                      <Pencil size={12} style={{ color: "var(--color-text-faint)", flexShrink: 0 }} />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="st-rail-section" style={{ borderBottom: 0 }}>
              <div className="st-rail-head">
                <span className="st-rail-title">时间线与场景</span>
                <button type="button" className="st-btn st-btn-sm st-btn-tinted" onClick={advanceTimelineCursor}>
                  推进游标
                </button>
              </div>
              <div className="st-timeline">
                <div className="st-insert-gap">
                  <span className="st-insert-line" />
                  <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => insertTimelineNode(0)}>
                    + 最前插入
                  </button>
                  <span className="st-insert-line" />
                </div>

                {story.nodes.map((node, idx) => {
                  const nodeScenes = story.scenes.filter((sc) => sc.timelineNodeId === node.id);
                  const isCursor = story.cursorNodeId === node.id;
                  return (
                    <div key={node.id} style={{ display: "grid", gap: 6 }}>
                      <div className={`st-node-card ${isCursor ? "st-node-cursor" : ""}`}>
                        <div className="st-node-head">
                          <div>
                            <div className="st-node-label">{node.label}</div>
                            <div style={{ fontSize: 11, color: "var(--color-text-muted)", marginTop: 2 }}>
                              {node.summary}
                            </div>
                          </div>
                          {isCursor && <span className="st-badge">游标</span>}
                        </div>
                        <div className="st-node-scenes">
                          {nodeScenes.map((sc) => (
                            <button
                              key={sc.id}
                              type="button"
                              className="st-scene-item"
                              aria-current={sc.id === scene.id ? "true" : undefined}
                              onClick={() => {
                                stopOrchestration("idle");
                                updateStory(story.id, (s) => ({ ...s, activeSceneId: sc.id }));
                                setStance({ mode: "director", targetCastId: null });
                                setComposerTarget("public");
                              }}
                            >
                              <span>
                                {sc.title}
                                {sc.staleUpstream && " ⚠"}
                              </span>
                              <span className="st-badge st-badge-neutral">
                                {sc.status === "settled"
                                  ? "已结算"
                                  : sc.status === "discarded"
                                    ? "作废"
                                    : sc.status === "draft"
                                      ? "草稿"
                                      : "进行中"}
                              </span>
                            </button>
                          ))}
                          <button
                            type="button"
                            className="st-btn st-btn-sm st-btn-ghost"
                            style={{ justifyContent: "flex-start" }}
                            onClick={() => addParallelScene(node.id)}
                          >
                            <GitBranch size={11} />
                            在此节点添加平行场景
                          </button>
                        </div>
                      </div>

                      <div className="st-insert-gap">
                        <span className="st-insert-line" />
                        <button
                          type="button"
                          className="st-btn st-btn-sm st-btn-ghost"
                          onClick={() => insertTimelineNode(idx + 1)}
                        >
                          + 插入时间点
                        </button>
                        <span className="st-insert-line" />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </aside>

          {/* ── Center Manuscript Stage ── */}
          <section className="st-stage" aria-label="场景剧本舞台">
            <header className="st-stage-head">
              <div className="st-stage-title-wrap">
                <h1 className="st-stage-title">{scene.title}</h1>
                <span className="st-badge st-badge-neutral">{currentNode?.label}</span>
                <span className="st-badge">
                  {scene.status === "settled"
                    ? "已结算"
                    : scene.status === "discarded"
                      ? "已作废"
                      : "演进中"}
                </span>
              </div>
              <div className="st-stage-actions">
                <button
                  type="button"
                  className="st-btn st-btn-sm st-btn-tinted"
                  disabled={scene.status === "settled" || scene.status === "discarded"}
                  onClick={openSettlement}
                >
                  <Check size={12} />
                  结算本场
                </button>
                <button
                  type="button"
                  className="st-btn st-btn-sm"
                  disabled={scene.status === "settled" || scene.status === "discarded"}
                  onClick={discardCurrentScene}
                >
                  作废本场
                </button>
                <button
                  type="button"
                  className="st-btn st-btn-sm st-btn-ghost"
                  aria-label={rightOpen ? "收起右侧辅助栏" : "展开右侧辅助栏"}
                  onClick={() => setRightOpen((v) => !v)}
                >
                  {rightOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
                </button>
              </div>
            </header>

            <div className="st-feed">
              {scene.staleUpstream && (
                <div className="st-stale-banner" role="status">
                  <span>上游时间线节点已有新结算内容，本场景基于更早状态演进。</span>
                  <button
                    type="button"
                    className="st-btn st-btn-sm"
                    onClick={() => updateScene(story.id, scene.id, (sc) => ({ ...sc, staleUpstream: false }))}
                  >
                    已知悉
                  </button>
                </div>
              )}

              <div className="st-column">
                <div className="st-premise-strip">
                  <div>
                    <strong>场景前提：</strong>
                    {scene.premise}
                  </div>
                  <div className="st-premise-cast">
                    <span>在场角色：</span>
                    {presentCast.map((member) => (
                      <span key={member.id} className="st-badge st-badge-neutral" style={{ gap: 4 }}>
                        {member.name}
                        {stance.mode === "takeover" && stance.castId === member.id && "·代演"}
                        <button
                          type="button"
                          aria-label={`让 ${member.name} 离场`}
                          disabled={scene.status === "settled" || scene.status === "discarded"}
                          style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: "inherit" }}
                          onClick={() => toggleCastPresence(member)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>

                {turns.length === 0 && (
                  <p style={{ textAlign: "center", color: "var(--color-text-muted)", fontSize: 13, padding: "28px 0" }}>
                    本场尚未开始。以导演身份写下开场场面，或直接点击「推进 1 步」让在场角色开演。
                  </p>
                )}

                {turns.map((turn) => {
                  if (turn.kind === "system") {
                    return (
                      <div key={turn.index} className="st-turn-system">
                        <span>{turn.text}</span>
                      </div>
                    );
                  }
                  const isPrivate = turn.visibility !== "public";
                  const isTakeover = turn.kind === "dialogue" && turn.controlledBy === "author" && castById.get(turn.actorId ?? "")?.control === "agent";
                  const isPlayerTurn = turn.kind === "dialogue" && castById.get(turn.actorId ?? "")?.control === "player";
                  const cls = [
                    "st-turn",
                    turn.kind === "director" && !isPrivate ? "st-turn-director" : "",
                    isPrivate ? "st-turn-private" : "",
                    isTakeover ? "st-turn-takeover" : "",
                    isPlayerTurn ? "st-turn-player" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");

                  const targetNames = (turn.targetActorIds ?? [])
                    .map((id) => castById.get(id)?.name)
                    .filter(Boolean)
                    .join("、");

                  return (
                    <article key={turn.index} className={cls}>
                      <div className="st-turn-head">
                        <span className="st-turn-speaker">{turn.actorName}</span>
                        {isPrivate && (
                          <span className="st-badge">
                            <Lock size={10} style={{ marginRight: 3 }} />
                            仅 {turn.visibility !== "public" ? turn.visibility.only.map((id) => castById.get(id)?.name).join("、") : ""} 可见
                          </span>
                        )}
                        {isTakeover && <span className="st-badge">作者代演</span>}
                        {isPlayerTurn && <span className="st-badge st-badge-neutral">玩家角色</span>}
                        {targetNames && <span className="st-turn-target">→ {targetNames}</span>}
                        <span className="st-turn-time">#{turn.index} · {turn.at}</span>
                        <div className="st-turn-tools">
                          {turn.trace && (
                            <button
                              type="button"
                              className="st-btn st-btn-sm st-btn-ghost"
                              onClick={() => {
                                setSelectedTraceTurn(turn.index);
                                setRightOpen(true);
                                setRightTab("trace");
                              }}
                            >
                              取材
                            </button>
                          )}
                          <button
                            type="button"
                            className="st-btn st-btn-sm st-btn-ghost"
                            disabled={scene.status === "settled" || scene.status === "discarded"}
                            onClick={() => rewindToTurn(turn.index)}
                            title="回退到此轮之前"
                          >
                            回退到此
                          </button>
                        </div>
                      </div>
                      <ScriptLines text={turn.text} isDirector={turn.kind === "director"} />
                    </article>
                  );
                })}

                {runningActorId && (
                  <article className="st-turn" aria-live="polite">
                    <div className="st-turn-head">
                      <span className="st-turn-speaker">{castById.get(runningActorId)?.name}</span>
                      <span className="st-badge">正在演绎…</span>
                    </div>
                    <ScriptLines text={streamingText || "…"} isDirector={false} />
                  </article>
                )}

                {pauseReason === "limit" && (
                  <div className="st-pause-card" role="status" aria-live="polite">
                    <span>
                      本波自主互动已达实时上限（{burstCompleted}/{scene.autoTurnLimit} 轮），已安全停下防止无限互唤醒。
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="st-btn st-btn-sm st-btn-primary"
                        onClick={() => triggerStepOrBurst()}
                      >
                        <Play size={11} />
                        继续推进 ({scene.autoTurnLimit} 轮)
                      </button>
                    </div>
                  </div>
                )}

                {pauseReason === "awaiting-player" && (
                  <div className="st-pause-card" role="status" aria-live="polite">
                    <span>{awaitingLabel}，等待你作出回应。</span>
                    <button
                      type="button"
                      className="st-btn st-btn-sm st-btn-tinted"
                      onClick={() => setPauseReason("idle")}
                    >
                      收到
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* ── Bottom Composer ── */}
            <footer className="st-composer-wrap">
              <div className="st-column">
                {stance.mode === "takeover" && (
                  <div className="st-takeover-strip">
                    <span>
                      <UserCheck size={13} style={{ verticalAlign: "middle", marginRight: 5 }} />
                      正在代演 <strong>{castById.get(stance.castId)?.name}</strong>（该角色的 AI 自动发言已暂停）
                    </span>
                    <button
                      type="button"
                      className="st-btn st-btn-sm"
                      onClick={() => switchStance({ mode: "director", targetCastId: null })}
                    >
                      交回 AI
                    </button>
                  </div>
                )}

                <div className="st-composer-top">
                  <div className="st-stance-pills" role="group" aria-label="玩家扮演姿态">
                    <button
                      type="button"
                      className="st-pill-btn"
                      aria-pressed={stance.mode === "director"}
                      onClick={() => switchStance({ mode: "director", targetCastId: null })}
                    >
                      导演
                    </button>
                    {presentCast
                      .filter((c) => c.control === "player")
                      .map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className="st-pill-btn"
                          aria-pressed={stance.mode === "player-role" && stance.playerCastId === p.id}
                          onClick={() => switchStance({ mode: "player-role", playerCastId: p.id })}
                        >
                          我扮演：{p.name}
                        </button>
                      ))}
                    {presentCast
                      .filter((c) => c.control === "agent")
                      .map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className="st-pill-btn"
                          aria-pressed={stance.mode === "takeover" && stance.castId === c.id}
                          onClick={() => switchStance({ mode: "takeover", castId: c.id })}
                        >
                          接管：{c.name}
                        </button>
                      ))}
                  </div>

                  {/* 互动中实时可调的轮数控制 */}
                  <div className="st-live-limit" title="互动进行中调整上限将立即生效（硬上限 10 轮）">
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                      <input type="checkbox" checked={scene.autoInteract} onChange={toggleAutoInteract} />
                      <span>自主互动</span>
                    </label>
                    <div className="st-stepper">
                      <button
                        type="button"
                        className="st-btn st-btn-sm st-btn-ghost"
                        aria-label="减少自主轮数上限"
                        disabled={scene.autoTurnLimit <= 1}
                        onClick={() => adjustAutoLimit(-1)}
                      >
                        <Minus size={11} />
                      </button>
                      <span>{scene.autoTurnLimit} 轮</span>
                      <button
                        type="button"
                        className="st-btn st-btn-sm st-btn-ghost"
                        aria-label="增加自主轮数上限"
                        disabled={scene.autoTurnLimit >= 10}
                        onClick={() => adjustAutoLimit(1)}
                      >
                        <Plus size={11} />
                      </button>
                    </div>
                    {runningActorId && (
                      <span className="st-badge">
                        本波 {burstCompleted}/{scene.autoTurnLimit}
                      </span>
                    )}
                  </div>
                </div>

                <div className="st-composer-box">
                  <textarea
                    className="st-textarea"
                    rows={2}
                    disabled={scene.status === "settled" || scene.status === "discarded"}
                    placeholder={
                      stance.mode === "director"
                        ? "以导演身份写下场面调度、环境变化或剧情推进指令…"
                        : stance.mode === "takeover"
                          ? `正在代演 ${castById.get(stance.castId)?.name}，直接输入 *动作* 与「台词」…`
                          : `以 ${castById.get(stance.playerCastId)?.name} 的身份输入 *动作* 与「台词」…`
                    }
                    value={composerText}
                    onChange={(e) => setComposerText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        handleSend(true);
                      }
                    }}
                  />
                  <div className="st-composer-foot">
                    <Select
                      ariaLabel="发送可见范围或指定对象"
                      className="st-select-trigger"
                      value={composerTarget}
                      options={composerTargetOptions}
                      onChange={setComposerTarget}
                    />
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {runningActorId ? (
                        <button type="button" className="st-btn st-btn-tinted" onClick={() => stopOrchestration("aborted")}>
                          <Square size={12} />
                          停止接力
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="st-btn"
                            disabled={scene.status === "settled" || scene.status === "discarded"}
                            onClick={() => triggerStepOrBurst(1)}
                          >
                            <Pause size={12} />
                            仅推进 1 步
                          </button>
                          <button
                            type="button"
                            className="st-btn st-btn-tinted"
                            disabled={scene.status === "settled" || scene.status === "discarded"}
                            onClick={() => triggerStepOrBurst()}
                          >
                            <Play size={12} />
                            自主推进
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="st-btn st-btn-primary"
                        disabled={!composerText.trim() || scene.status === "settled" || scene.status === "discarded"}
                        onClick={() => handleSend(true)}
                      >
                        <Send size={12} />
                        发送
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </footer>
          </section>

          {/* ── Right Drawer: Director & Progress / Notebook (1:1 Reused) / Trace ── */}
          {rightOpen && (
            <aside className="st-right-drawer" aria-label="故事辅助面板">
              <div className="st-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  className="st-tab"
                  aria-selected={rightTab === "director"}
                  onClick={() => setRightTab("director")}
                >
                  导演与进度
                </button>
                <button
                  type="button"
                  role="tab"
                  className="st-tab"
                  aria-selected={rightTab === "notebook"}
                  onClick={() => setRightTab("notebook")}
                >
                  角色记事本
                </button>
                <button
                  type="button"
                  role="tab"
                  className="st-tab"
                  aria-selected={rightTab === "trace"}
                  onClick={() => setRightTab("trace")}
                >
                  取材追溯
                </button>
              </div>

              {rightTab === "director" && (
                <div className="st-drawer-body" role="tabpanel">
                  <div className="st-panel-card">
                    <h3>当前场景目标与调度</h3>
                    <textarea
                      className="st-textarea"
                      rows={2}
                      value={scene.goal}
                      onChange={(e) => updateScene(story.id, scene.id, (sc) => ({ ...sc, goal: e.target.value }))}
                    />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="st-btn st-btn-sm st-btn-tinted"
                        style={{ flex: 1 }}
                        disabled={scene.status === "settled" || scene.status === "discarded"}
                        onClick={() => triggerStepOrBurst()}
                      >
                        <Sparkles size={12} />
                        按当前上限自主推进
                      </button>
                      <button
                        type="button"
                        className="st-btn st-btn-sm"
                        disabled={scene.status === "settled" || scene.status === "discarded"}
                        onClick={() => triggerStepOrBurst(1)}
                      >
                        单步
                      </button>
                    </div>
                  </div>

                  <div className="st-panel-card">
                    <h3>要求未被 @ 到的角色插话</h3>
                    <input
                      className="st-input"
                      placeholder="可选：给插话角色的简短动作/动机提示…"
                      value={chimeNote}
                      disabled={scene.status === "settled" || scene.status === "discarded"}
                      onChange={(e) => setChimeNote(e.target.value)}
                    />
                    {unaddressedPresentAi.length === 0 ? (
                      <span style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                        当前在场 AI 角色已被点名或为刚发言者。
                      </span>
                    ) : (
                      unaddressedPresentAi.map((c) => (
                        <div key={c.id} className="st-chime-row">
                          <div>
                            <strong style={{ fontSize: 12 }}>{c.name}</strong>
                            <div style={{ fontSize: 11, color: "var(--color-text-muted)" }}>在场未发言</div>
                          </div>
                          <button
                            type="button"
                            className="st-btn st-btn-sm st-btn-primary"
                            disabled={scene.status === "settled" || scene.status === "discarded"}
                            onClick={() => requestChimeIn(c.id)}
                          >
                            <MessageSquarePlus size={12} />
                            要求插话
                          </button>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="st-panel-card">
                    <h3>
                      <Users size={12} style={{ verticalAlign: "middle", marginRight: 5 }} />
                      未入场角色（拉入本场）
                    </h3>
                    {absentCast.length === 0 ? (
                      <span style={{ fontSize: 12, color: "var(--color-text-muted)" }}>故事全部角色均已在本场。</span>
                    ) : (
                      absentCast.map((c) => (
                        <div key={c.id} className="st-chime-row">
                          <div>
                            <strong style={{ fontSize: 12 }}>{c.name}</strong>
                            <div style={{ fontSize: 11, color: "var(--color-text-muted)" }}>
                              {c.control === "player" ? "玩家角色" : "未参与本场"}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="st-btn st-btn-sm st-btn-tinted"
                            disabled={scene.status === "settled" || scene.status === "discarded"}
                            onClick={() => toggleCastPresence(c, true)}
                          >
                            <UserPlus size={12} />
                            拉入并回应
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {rightTab === "notebook" && (
                <div className="st-drawer-body" role="tabpanel">
                  <div className="st-stance-pills" role="group" aria-label="切换查看的角色记事本">
                    {aiCast.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="st-pill-btn"
                        aria-pressed={notebookMember?.id === c.id}
                        onClick={() => {
                          setNotebookCastId(c.id);
                          setNoteForm(null);
                          setAreaForm(null);
                        }}
                      >
                        {c.name} ({story.memories.filter((m) => m.castId === c.id && m.status === "open").length})
                      </button>
                    ))}
                  </div>

                  <div className="st-panel-card">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <h3>{notebookMember?.name} 的记事本（1:1 复用）</h3>
                      <button
                        type="button"
                        className="st-btn st-btn-sm st-btn-tinted"
                        disabled={scene.status === "discarded"}
                        onClick={() =>
                          setNoteForm({
                            castId: notebookMember?.id,
                            kind: "pact",
                            title: "",
                            body: "",
                            status: "open",
                            storySceneId: scene.id,
                            turn: 0,
                            keys: [],
                          })
                        }
                      >
                        <Plus size={12} />
                        手动记一条
                      </button>
                    </div>
                    <span style={{ fontSize: 11, color: "var(--color-text-muted)" }}>
                      角色只记录参演过的场景；玩家可查看与修改全部内容（支持手工告知信息）。
                    </span>

                    {noteForm && (
                      <div className="st-area-sheet">
                        <Select
                          ariaLabel="记录类型"
                          className="st-select-trigger"
                          value={noteForm.kind ?? "pact"}
                          options={Object.entries(MEMORY_KIND_LABELS).map(([k, v]) => ({ value: k, label: v }))}
                          onChange={(k) => setNoteForm({ ...noteForm, kind: k as ProtoMemoryRecord["kind"] })}
                        />
                        <input
                          className="st-input"
                          placeholder="标题…"
                          value={noteForm.title ?? ""}
                          onChange={(e) => setNoteForm({ ...noteForm, title: e.target.value })}
                        />
                        <textarea
                          className="st-textarea"
                          rows={2}
                          placeholder="详细内容…"
                          value={noteForm.body ?? ""}
                          onChange={(e) => setNoteForm({ ...noteForm, body: e.target.value })}
                        />
                        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                          <button type="button" className="st-btn st-btn-sm" onClick={() => setNoteForm(null)}>
                            取消
                          </button>
                          <button
                            type="button"
                            className="st-btn st-btn-sm st-btn-primary"
                            disabled={scene.status === "discarded" || !noteForm.title?.trim()}
                            onClick={() => {
                              if (scene.status === "discarded" || !noteForm.title?.trim() || !notebookMember) return;
                              updateStory(story.id, (s) => {
                                if (noteForm.id) {
                                  return {
                                    ...s,
                                    memories: s.memories.map((m) =>
                                      m.id === noteForm.id
                                        ? {
                                            ...m,
                                            kind: noteForm.kind ?? m.kind,
                                            title: noteForm.title!.trim(),
                                            body: (noteForm.body ?? "").trim(),
                                          }
                                        : m,
                                    ),
                                  };
                                }
                                return {
                                  ...s,
                                  memories: [
                                    {
                                      id: `m-${Date.now().toString(36)}`,
                                      castId: notebookMember.id,
                                      kind: noteForm.kind ?? "pact",
                                      title: noteForm.title!.trim(),
                                      body: (noteForm.body ?? "").trim(),
                                      status: "open",
                                      storySceneId: scene.id,
                                      turn: 0,
                                      keys: [],
                                    },
                                    ...s.memories,
                                  ],
                                };
                              });
                              setNoteForm(null);
                            }}
                          >
                            保存记录
                          </button>
                        </div>
                      </div>
                    )}

                    {notebookRecords.length === 0 ? (
                      <span style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                        该角色暂未参与并记下任何记录。
                      </span>
                    ) : (
                      notebookRecords.map((rec) => {
                        const srcScene = story.scenes.find((sc) => sc.id === rec.storySceneId);
                        const srcNode = story.nodes.find((n) => n.id === srcScene?.timelineNodeId);
                        const recOrder = rec.storySceneId ? (sceneOrderMap.get(rec.storySceneId) ?? 0) : -1;
                        const isFutureOrParallel =
                          rec.storySceneId !== null &&
                          rec.storySceneId !== scene.id &&
                          recOrder >= currentOrder;
                        return (
                          <div
                            key={rec.id}
                            className={`st-record-card ${rec.status !== "open" ? "st-record-closed" : ""} ${isFutureOrParallel ? "st-record-future" : ""}`}
                          >
                            <div className="st-record-meta">
                              <span className="st-badge">{MEMORY_KIND_LABELS[rec.kind]}</span>
                              <span>
                                {srcNode ? `${srcNode.label.split("·")[0].trim()} · ${srcScene?.title}` : "初始记忆"}
                                {rec.turn > 0 ? ` · #${rec.turn}` : ""}
                              </span>
                            </div>
                            <strong style={{ fontSize: 13 }}>{rec.title}</strong>
                            {rec.body && <div style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>{rec.body}</div>}
                            {isFutureOrParallel && (
                              <span className="st-badge st-badge-warn">
                                <EyeOff size={10} style={{ marginRight: 3 }} />
                                下游/平行节点 · 本场上下文未生效
                              </span>
                            )}
                            <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                              {rec.status === "open" ? (
                                <>
                                  {(rec.kind === "pact" || rec.kind === "todo") && (
                                    <button
                                      type="button"
                                      className="st-btn st-btn-sm st-btn-ghost"
                                      disabled={scene.status === "discarded"}
                                      onClick={() =>
                                        scene.status !== "discarded" && updateStory(story.id, (s) => ({
                                          ...s,
                                          memories: s.memories.map((m) =>
                                            m.id === rec.id ? { ...m, status: "done", resolvedInSceneId: scene.id } : m,
                                          ),
                                        }))
                                      }
                                    >
                                      已兑现
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="st-btn st-btn-sm st-btn-ghost"
                                    disabled={scene.status === "discarded"}
                                    onClick={() =>
                                      scene.status !== "discarded" && updateStory(story.id, (s) => ({
                                        ...s,
                                        memories: s.memories.map((m) =>
                                          m.id === rec.id ? { ...m, status: "void", resolvedInSceneId: scene.id } : m,
                                        ),
                                      }))
                                    }
                                  >
                                    作废
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="st-btn st-btn-sm st-btn-ghost"
                                  disabled={scene.status === "discarded"}
                                  onClick={() =>
                                    scene.status !== "discarded" && updateStory(story.id, (s) => ({
                                      ...s,
                                      memories: s.memories.map((m) =>
                                        m.id === rec.id ? { ...m, status: "open", resolvedInSceneId: null } : m,
                                      ),
                                    }))
                                  }
                                >
                                  重新生效
                                </button>
                              )}
                              <button
                                type="button"
                                className="st-btn st-btn-sm st-btn-ghost"
                                disabled={scene.status === "discarded"}
                                style={{ marginLeft: "auto" }}
                                onClick={() => setNoteForm(rec)}
                              >
                                <Pencil size={11} />
                                编辑
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="st-panel-card">
                    <button
                      type="button"
                      className="st-btn st-btn-sm st-btn-ghost"
                      style={{ justifyContent: "space-between", padding: 0 }}
                      onClick={() => setAreaExpanded((v) => !v)}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                        <BookMarked size={13} />
                        故事内长期记忆区（{notebookMember?.areaName} · {notebookArea.length}）
                      </span>
                      <ChevronRight
                        size={14}
                        style={{ transform: areaExpanded ? "rotate(90deg)" : undefined, transition: "transform 160ms" }}
                      />
                    </button>
                    {areaExpanded && (
                      <>
                        <button
                          type="button"
                          className="st-btn st-btn-sm"
                          disabled={scene.status === "discarded"}
                          onClick={() =>
                            setAreaForm({
                              castId: notebookMember?.id,
                              title: "",
                              summary: "",
                              body: "",
                              keys: [],
                              storySceneId: null,
                            })
                          }
                        >
                          <Plus size={12} />
                          新增记忆区条目
                        </button>
                        {areaForm && (
                          <div className="st-area-sheet">
                            <input
                              className="st-input"
                              placeholder="条目标题…"
                              value={areaForm.title ?? ""}
                              onChange={(e) => setAreaForm({ ...areaForm, title: e.target.value })}
                            />
                            <textarea
                              className="st-textarea"
                              rows={2}
                              placeholder="角色以为的经过…"
                              value={areaForm.body ?? ""}
                              onChange={(e) => setAreaForm({ ...areaForm, body: e.target.value })}
                            />
                            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                              <button type="button" className="st-btn st-btn-sm" onClick={() => setAreaForm(null)}>
                                取消
                              </button>
                              <button
                                type="button"
                                className="st-btn st-btn-sm st-btn-primary"
                                disabled={scene.status === "discarded" || !areaForm.title?.trim()}
                                onClick={() => {
                                  if (scene.status === "discarded" || !areaForm.title?.trim() || !notebookMember) return;
                                  updateStory(story.id, (s) => ({
                                    ...s,
                                    areaEntries: [
                                      ...s.areaEntries,
                                      {
                                        id: `area-${Date.now().toString(36)}`,
                                        castId: notebookMember.id,
                                        title: areaForm.title!.trim(),
                                        summary: (areaForm.body ?? "").trim().slice(0, 50),
                                        body: (areaForm.body ?? "").trim(),
                                        keys: [areaForm.title!.trim()],
                                        storySceneId: null,
                                      },
                                    ],
                                  }));
                                  setAreaForm(null);
                                }}
                              >
                                保存
                              </button>
                            </div>
                          </div>
                        )}
                        {notebookArea.map((item) => (
                          <div key={item.id} className="st-area-sheet">
                            <strong style={{ fontSize: 12 }}>{item.title}</strong>
                            <span style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>{item.body}</span>
                            <span className="st-badge st-badge-neutral" style={{ justifySelf: "start" }}>
                              关键字：{item.keys.join(" · ")}
                            </span>
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                </div>
              )}

              {rightTab === "trace" && (
                <div className="st-drawer-body" role="tabpanel">
                  {activeTraceTurn?.trace ? (
                    <>
                      <div className="st-panel-card">
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <h3>#{activeTraceTurn.index} · {activeTraceTurn.actorName} 取材实况</h3>
                          <span className="st-badge">约 {activeTraceTurn.trace.estimatedTokens} tok</span>
                        </div>
                        <span style={{ fontSize: 11, color: "var(--color-text-muted)" }}>
                          已结构性屏蔽 {activeTraceTurn.trace.blockedFutureOrUnjoined} 条下游或未参演记录。
                        </span>
                      </div>
                      <div className="st-trace-block">
                        <strong>常驻人设（system 层）</strong>
                        {activeTraceTurn.trace.residentPersona.map((x) => (
                          <span key={x}>{x}</span>
                        ))}
                      </div>
                      <div className="st-trace-block st-trace-shared">
                        <strong>故事公共知识（全员共知）</strong>
                        {activeTraceTurn.trace.sharedKnowledgeHits.map((x) => (
                          <span key={x}>{x}</span>
                        ))}
                      </div>
                      <div className="st-trace-block">
                        <strong>角色私有知识库</strong>
                        {activeTraceTurn.trace.privateLoreHits.map((x) => (
                          <span key={x}>{x}</span>
                        ))}
                      </div>
                      <div className="st-trace-block st-trace-area">
                        <strong>角色因果记忆区（仅早于当前节点）</strong>
                        {activeTraceTurn.trace.causalAreaHits.map((x) => (
                          <span key={x}>{x}</span>
                        ))}
                      </div>
                    </>
                  ) : (
                    <span style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                      触发一次 AI 角色发言后，可在此检查该轮上下文取材与隔离过滤情况。
                    </span>
                  )}
                </div>
              )}
            </aside>
          )}
        </div>
      )}

      {/* ── Modal 1: Shared Knowledge Editor ── */}
      {sharedModalOpen && (
        <div
          className="st-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="编辑故事公共背景与知识"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSharedModalOpen(false);
          }}
        >
          <div className="st-modal">
            <div className="st-modal-head">
              <h2>故事公共背景与公共知识（{story.title}）</h2>
              <button type="button" className="st-btn st-btn-sm st-btn-ghost" aria-label="关闭" onClick={() => setSharedModalOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <label style={{ display: "grid", gap: 6, fontSize: 12 }}>
              故事背景介绍（所有参演角色共知）
              <textarea
                className="st-textarea"
                rows={3}
                value={story.sharedKnowledge.premise}
                onChange={(e) =>
                  updateStory(story.id, (s) => ({
                    ...s,
                    sharedKnowledge: { ...s.sharedKnowledge, premise: e.target.value },
                  }))
                }
              />
            </label>
            <label style={{ display: "grid", gap: 6, fontSize: 12 }}>
              公共公开规则 / 备忘
              <textarea
                className="st-textarea"
                rows={2}
                value={story.sharedKnowledge.notes}
                onChange={(e) =>
                  updateStory(story.id, (s) => ({
                    ...s,
                    sharedKnowledge: { ...s.sharedKnowledge, notes: e.target.value },
                  }))
                }
              />
            </label>
            <div style={{ display: "grid", gap: 6 }}>
              <strong style={{ fontSize: 12 }}>公共知识库条目（勾选后全员可见）</strong>
              <div className="st-check-list">
                {CATALOG_KNOWLEDGE.map((item) => {
                  const hit = story.sharedKnowledge.pool.find((p) => p.entryId === item.id);
                  return (
                    <div key={item.id} className="st-check-row">
                      <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={!!hit}
                          onChange={(e) =>
                            updateStory(story.id, (s) => ({
                              ...s,
                              sharedKnowledge: {
                                ...s.sharedKnowledge,
                                pool: e.target.checked
                                  ? [...s.sharedKnowledge.pool, { entryId: item.id, resident: false }]
                                  : s.sharedKnowledge.pool.filter((p) => p.entryId !== item.id),
                              },
                            }))
                          }
                        />
                        <span>
                          <strong>{item.name}</strong> · <small>{item.category}</small>
                        </span>
                      </label>
                      {hit && (
                        <button
                          type="button"
                          className={`st-btn st-btn-sm ${hit.resident ? "st-btn-tinted" : ""}`}
                          onClick={() =>
                            updateStory(story.id, (s) => ({
                              ...s,
                              sharedKnowledge: {
                                ...s.sharedKnowledge,
                                pool: s.sharedKnowledge.pool.map((p) =>
                                  p.entryId === item.id ? { ...p, resident: !p.resident } : p,
                                ),
                              },
                            }))
                          }
                        >
                          {hit.resident ? "常驻全员" : "按需命中"}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="st-modal-foot">
              <button type="button" className="st-btn st-btn-primary" onClick={() => setSharedModalOpen(false)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Modal 2: Cast Editor ── */}
      {editingCast && (
        <div
          className="st-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="编辑故事角色"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingCast(null);
          }}
        >
          <div className="st-modal">
            <div className="st-modal-head">
              <h2>编辑角色 · {editingCast.name}</h2>
              <button type="button" className="st-btn st-btn-sm st-btn-ghost" aria-label="关闭" onClick={() => setEditingCast(null)}>
                <X size={15} />
              </button>
            </div>
            <label style={{ display: "grid", gap: 6, fontSize: 12 }}>
              角色名称
              <input
                className="st-input"
                value={editingCast.name}
                onChange={(e) => setEditingCast({ ...editingCast, name: e.target.value })}
              />
            </label>
            {editingCast.control === "agent" && (
              <>
                <label style={{ display: "grid", gap: 6, fontSize: 12 }}>
                  绑定模型
                  <Select
                    ariaLabel="角色绑定模型"
                    className="st-select-trigger"
                    value={editingCast.modelId}
                    options={MODEL_OPTIONS}
                    onChange={(modelId) => setEditingCast({ ...editingCast, modelId })}
                  />
                </label>
                <label style={{ display: "grid", gap: 6, fontSize: 12 }}>
                  扮演指令（仅此故事生效）
                  <textarea
                    className="st-textarea"
                    rows={3}
                    value={editingCast.personaInstruction}
                    onChange={(e) => setEditingCast({ ...editingCast, personaInstruction: e.target.value })}
                  />
                </label>
              </>
            )}
            <div className="st-modal-foot">
              <button type="button" className="st-btn" onClick={() => setEditingCast(null)}>
                取消
              </button>
              <button
                type="button"
                className="st-btn st-btn-primary"
                disabled={!editingCast.name.trim()}
                onClick={() => {
                  const trimmed = editingCast.name.trim();
                  if (!trimmed) return;
                  const saved = { ...editingCast, name: trimmed };
                  updateStory(story.id, (s) => ({
                    ...s,
                    cast: s.cast.map((c) => (c.id === saved.id ? saved : c)),
                  }));
                  setEditingCast(null);
                }}
              >
                <Compass size={12} />
                保存角色修改
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Modal 3: Multi-Actor Settlement Preview ── */}
      {settlementDrafts && (
        <div
          className="st-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="多角色场景结算预览"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSettlementDrafts(null);
          }}
        >
          <div className="st-modal">
            <div className="st-modal-head">
              <h2>结算本场 · {scene.title}</h2>
              <button type="button" className="st-btn st-btn-sm st-btn-ghost" aria-label="关闭" onClick={() => setSettlementDrafts(null)}>
                <X size={15} />
              </button>
            </div>
            <label style={{ display: "grid", gap: 6, fontSize: 12 }}>
              本场客观提要（写入场景 summary.md）
              <textarea
                className="st-textarea"
                rows={2}
                value={settlementSummary}
                onChange={(e) => setSettlementSummary(e.target.value)}
              />
            </label>
            {settlementDrafts.length === 0 ? (
              <p style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                本场暂无 AI 角色发言，确认后将直接封存场景。
              </p>
            ) : (
              settlementDrafts.map((d, idx) => (
                <div key={d.castId} className="st-panel-card">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <h3>
                      {d.castName} 的第一人称前情（参演 {d.turnCount} 轮）
                    </h3>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={d.skip}
                        onChange={(e) =>
                          setSettlementDrafts((prev) =>
                            prev ? prev.map((x, i) => (i === idx ? { ...x, skip: e.target.checked } : x)) : null,
                          )
                        }
                      />
                      跳过前情
                    </label>
                  </div>
                  {!d.skip && (
                    <>
                      <input
                        className="st-input"
                        value={d.title}
                        onChange={(e) =>
                          setSettlementDrafts((prev) =>
                            prev ? prev.map((x, i) => (i === idx ? { ...x, title: e.target.value } : x)) : null,
                          )
                        }
                      />
                      <textarea
                        className="st-textarea"
                        rows={2}
                        value={d.body}
                        onChange={(e) =>
                          setSettlementDrafts((prev) =>
                            prev ? prev.map((x, i) => (i === idx ? { ...x, body: e.target.value } : x)) : null,
                          )
                        }
                      />
                    </>
                  )}
                </div>
              ))
            )}
            <div className="st-modal-foot">
              <button type="button" className="st-btn" onClick={() => setSettlementDrafts(null)}>
                取消
              </button>
              <button type="button" className="st-btn st-btn-primary" onClick={commitSettlement}>
                <Check size={12} />
                确认结算并沉降记忆
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
