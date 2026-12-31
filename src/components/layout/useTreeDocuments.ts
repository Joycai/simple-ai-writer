import type { ProjectSession } from "../../stores/projectSession";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { openWithDefaultApp, previewHtmlWindow, readFileHead, readFileRange } from "../../lib/fs/fileio";
import { convertBlocker, getConvertJobs } from "../../stores/convertJobs";
import { convertAndReveal, importProjectDocuments } from "../../stores/projectDocuments";
import { baseName } from "../../lib/import";
import { isAsrDiarizationDefault, isAsrTimestampsEnabled } from "../../lib/asr/flag";
import { syncRefusal, transcribeExtOf } from "../../lib/asr/formats";
import { unitRateFor } from "../../lib/ai/configDb";
import { isGroupSelection } from "../../lib/ai/modelGroups";
import type { TranscribeRequest } from "../../lib/asr";
import { estimateCost, formatBytes } from "../../lib/asr/cost";
import { probeDurationSeconds } from "../../lib/asr/duration";
import { subAgentModel } from "../../lib/agent/subagentModel";
import { useAiStore } from "../../stores/aiStore";
import { isSamePath } from "../../lib/paths";
import { flushIfOpen } from "../../stores/openDocument";
import { resolveApprovedAsr, transcribeApproved } from "../../lib/asr/approved";
import { transcriptionApproval } from "../../stores/treeTranscription";
import { useProjectStore } from "../../stores/projectStore";
import type { FileNode } from "../../lib/project";
import { type TranscribeAskState } from "./treeRows";

interface TreeDocumentsProps {
  current: () => boolean;
  session: ProjectSession;
  t: ReturnType<typeof useTranslation>["t"];
  setTransferError: React.Dispatch<React.SetStateAction<string | null>>;
  setNotice: React.Dispatch<React.SetStateAction<{ text: string; undo?: () => void; } | null>>;
  projectPath: string | null;
  revealResult: (path: string) => Promise<boolean>;
  refreshFileTree: () => Promise<void>;
}

export function useTreeDocuments({
  current, session, t, setTransferError, setNotice, projectPath, revealResult,
  refreshFileTree,
}: TreeDocumentsProps) {
  const [importing, setImporting] = useState(false);
  /**
   * 一次只做一件慢活。转换和导出都要把整份文档读进来跑上几秒，而且都会往目标目录
   * 里写 —— 两个并发就是两串写入交织。文案随手做的事变，位置不变。
   */
  const [busy, setBusy] = useState<{ path: string; text: string } | null>(null);
  const [transcribeAsk, setTranscribeAsk] = useState<TranscribeAskState | null>(null);
  // text (txt/md/html) and images are copied in as-is (see lib/import).
  // Single-flight: a pdf conversion can take seconds, and a second dialog over
  // a running batch would interleave two writes into the same folder.
  const handleImport = async (destDir: string) => {
    if (importing || !current()) return;
    setImporting(true);
    try {
      const failures = await importProjectDocuments(session, destDir, t("fileTree.importFilter"));
      if (failures?.length) {
        const lines = failures.map((f) => `${baseName(f.source)}: ${f.error}`);
        setTransferError(`${t("fileTree.importFailed")} ${lines.join(" · ")}`);
      }
    } finally {
      setImporting(false);
    }
  };

  // The toolbar shares the same directory lock, so concurrent conversions
  // cannot reserve the same output name and assets folder.
  const handleConvert = async (node: FileNode) => {
    if (busy || !current()) return;
    const blocker = convertBlocker(getConvertJobs(), node.path);
    if (blocker) {
      setTransferError(isSamePath(blocker, node.path)
        ? t("fileTree.convertAlready", { name: node.name })
        : t("fileTree.convertBusy", { name: baseName(blocker) }));
      return;
    }
    setBusy({ path: node.path, text: t("fileTree.converting", { name: node.name }) });
    setTransferError(null);
    try {
      const result = await convertAndReveal(session, node.path, "tree");
      if (result?.target) setNotice({ text: t("fileTree.converted", { name: baseName(result.target) }) });
      if (result?.failure !== undefined) {
        setTransferError(`${t("fileTree.convertFailed", { name: node.name })} ${result.failure}`);
      }
    } finally {
      setBusy(null);
    }
  };

  /**
   * 转写前先出确认条（设计稿 02f 屏 1c）：这是右键这一组里唯一一个上传 + 付费的。
   * 条上要说的数在这里算好——大小、读得出的时长、有单价时的估价、落点。`FileNode`
   * 没有 size，所以问一次磁盘：`readFileHead` 一次往返给回真实大小和前 64KB，
   * 而不是把一份几百 MB 的录音整个读进来只为了看它的头四个字节。
   */
  const askTranscribe = async (node: FileNode) => {
    if (busy || !current()) return;
    const ext = transcribeExtOf(node.name);
    if (!ext) return;
    try {
      const asr = await import("../../lib/asr");
      const head = await readFileHead(node.path, 64 * 1024);
      // 时长从容器里读（WAV / MP3 / FLAC / Ogg / MP4 家族，lib/asr/duration）：
      // 必要时再读几段有界的区间，从不整个读进来。真实大小要传进去——流式写出的
      // WAV 的时长只能由「data 块到文件末尾」反推，CBR 的 mp3 也按剩余字节算。
      const seconds = await probeDurationSeconds(ext, head, (offset, length) => readFileRange(node.path, offset, length));
      if (head.size > asr.MAX_TRANSCRIBE_BYTES) {
        throw new Error(t("fileTree.transcribeFileTooBig", { size: formatBytes(head.size), max: formatBytes(asr.MAX_TRANSCRIBE_BYTES) }));
      }
      const settings = useAiStore.getState();
      const selectionId = settings.subAgents.asr.modelId;
      const groupConn = isGroupSelection(selectionId)
        ? await asr.resolveAsrConn(settings, { ext, bytes: head.size, seconds })
        : undefined;
      if (groupConn && asr.isAsrUnavailable(groupConn)) throw new Error(groupConn.error);
      // A group estimate includes each compatible model that could be charged.
      const model = groupConn?.model ?? subAgentModel(
        "asr", settings.models, settings.subAgents, settings.providers, settings.modelGroups,
      );
      const pricePerSecond = groupConn ? asr.asrSelectionRate(groupConn, seconds)
        : model ? unitRateFor(model, { seconds: seconds ?? undefined }) : undefined;
      const sync = (groupConn?.format ?? model?.asrFormat) === "dashscope-sync";
      const target = await asr.transcriptTargetFor(node.path);
      if (!current()) return;
      setTranscribeAsk({
        approval: transcriptionApproval(session, useProjectStore.getState),
        path: node.path,
        name: node.name,
        ext,
        bytes: head.size,
        seconds,
        pricePerSecond,
        estimate: seconds === null ? null : estimateCost(seconds, pricePerSecond),
        target,
        selectionId,
        ...(groupConn ? { modelGroup: asr.asrGroupApproval(groupConn) } : {}),
        diarization: sync ? false : isAsrDiarizationDefault(),
        sync,
        refusal: sync ? syncRefusal(ext, head.size, seconds) : null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTransferError(`${t("fileTree.transcribeFailed", { name: node.name })} ${message}`);
    }
  };

  /**
   * 确认之后才上传、提交、轮询、写盘。busy 条借「转换文档」那一条，标签随阶段变
   * （上传中 · 2.4MB → 排队中 → 识别中 · 第 n 次查询），没有进度条——我们拿不到
   * 百分比（设计稿 02f 屏 1d）。完成开新文件、发一句痕迹；失败把原因留在错误条上。
   */
  const handleTranscribe = async (diarization: boolean) => {
    const ask = transcribeAsk;
    setTranscribeAsk(null);
    if (!ask || busy || !projectPath || ask.refusal || !ask.approval.claim()) return;
    setBusy({ path: ask.path, text: t("fileTree.transcribeReading", { name: ask.name }) });
    setTransferError(null);
    try {
      const asr = await import("../../lib/asr");
      const settings = useAiStore.getState();
      const conn = await resolveApprovedAsr(asr, settings, ask, t("ai.approval.transcribeGroupChanged"));
      if (!current()) return;
      let runningModel = "";
      const request: TranscribeRequest = {
        projectPath,
        sourcePath: ask.path,
        conn,
        options: { diarization },
        onProgress: (p) => {
          if (!current()) return;
          const text = p.phase === "uploading" ? t("fileTree.transcribeUploading", { size: formatBytes(ask.bytes) })
            : p.phase === "queued" ? t("fileTree.transcribeQueued")
            // The synchronous endpoint reports "running" once, with no poll count.
            : p.phase === "running" ? (p.polls ? t("fileTree.transcribeRunning", { n: p.polls }) : t("fileTree.transcribeRecognizing"))
            : p.phase === "downloading" ? t("fileTree.transcribeDownloading")
            : t("fileTree.transcribeReading", { name: ask.name });
          setBusy({ path: ask.path, text: runningModel ? `${runningModel} · ${text}` : text });
        },
      };
      const { used, outcome, cost, target } = await transcribeApproved(asr, {
        ...request, conn,
        onAttempt: ({ groupName, modelName, state }) => {
          if (!current()) return;
          runningModel = modelName;
          const text = t("ai.approval.transcribeGroupProgress", {
            group: groupName, model: modelName, state: t(`ai.modelGroupAttempt.${state}`),
          });
          setBusy({ path: ask.path, text });
        },
      }, { timestamps: isAsrTimestampsEnabled(), speakers: diarization && !ask.sync });
      if (!await revealResult(target)) return;
      const seconds = outcome.billedSeconds ?? Math.round(outcome.transcript.durationMs / 1000);
      const name = baseName(target);
      const done = outcome.cached
        ? t("fileTree.transcribedCached", { seconds, name })
        : cost !== null
          ? t("fileTree.transcribedCost", { seconds, cost: cost.toFixed(2), name })
          : t("fileTree.transcribed", { seconds, name });
      const groupNote = conn.modelGroup
        ? t("ai.approval.transcribeGroupResult", { group: conn.modelGroup.name, model: used.model.name })
        : null;
      const speakerNote = asr.speakersMissing(diarization && !ask.sync, outcome.transcript)
        ? t("fileTree.transcribeNoSpeakers") : null;
      setNotice({ text: [done, groupNote, speakerNote].filter(Boolean).join(" · ") });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTransferError(`${t("fileTree.transcribeFailed", { name: ask.name })} ${message}`);
    } finally {
      setBusy(null);
    }
  };

  /**
   * `.html` 的两件事，和预览工具条上的那两个按钮是**同一段代码**（`previewHtmlWindow`
   * / `exportHtmlToPptx`），只是从树上够得着 —— 一份交付稿不必先在编辑器里打开才能
   * 预览或导出。
   *
   * 两者都先 flush 编辑器：它们都从**磁盘**读那份文件，而作者刚敲的字可能还在缓冲区
   * 里，导出上一次自动保存的版本是一句悄悄话式的谎（`flushIfOpen`，和预览工具条同一份）。
   */
  const handlePreviewHtml = async (node: FileNode) => {
    try {
      await flushIfOpen(node.path);
      await previewHtmlWindow(node.path);
    } catch (err) {
      console.error("[fileTree] preview failed:", err);
      setTransferError(`${t("fileTree.previewFailed", { name: node.name })} ${err}`);
    }
  };

  /**
   * 交给系统默认程序（`open_with_default_app`，围栏在 Rust 侧）。同样先 flush——外部
   * 程序读的是磁盘；失败要看得见（`reveal` 同理）：右键点了却什么都没发生，
   * 作者分不清是没关联程序还是应用没反应。
   */
  const handleOpenExternal = async (node: FileNode) => {
    try {
      await flushIfOpen(node.path);
      await openWithDefaultApp(node.path);
    } catch (err) {
      console.error("[fileTree] open with default app failed:", err);
      setTransferError(`${t("fileTree.openExternalFailed", { name: node.name })} ${err}`);
    }
  };

  const handleExportPptx = async (node: FileNode) => {
    if (busy) return;
    setBusy({ path: node.path, text: t("fileTree.exportingPptx", { name: node.name }) });
    setTransferError(null);
    try {
      await flushIfOpen(node.path);
      // 懒加载：pptxgenjs 有自己的 chunk，没开这个 Beta 的项目不该为它付下载。
      const { exportHtmlToPptx } = await import("../../lib/pptx");
      const result = await exportHtmlToPptx(node.path);
      await refreshFileTree();
      setNotice({
        text: t("fileTree.exportedPptx", { name: baseName(result.path), count: result.slides }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTransferError(`${t("fileTree.exportPptxFailed", { name: node.name })} ${message}`);
    } finally {
      setBusy(null);
    }
  };

  return { busy, handleImport, handlePreviewHtml, handleOpenExternal, handleConvert,
    handleExportPptx, askTranscribe, importing, handleTranscribe, transcribeAsk,
    setTranscribeAsk };
}
