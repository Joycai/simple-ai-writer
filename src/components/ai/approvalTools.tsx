import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { McpProposal, McpSettingsProposal } from "../../lib/agent/registry";
import type { CommandProposal, TranscribeProposal } from "../../lib/agent/registry";
import { shellLabel, shellSyntax } from "../../lib/cli/shell";
import { formatBytes, formatClock, isVideoExt } from "../../lib/asr";
import styles from "./ApprovalCard.module.css";
import { projectRelative } from "./approvalSummary";

export function McpSettingsBody({ proposal }: { proposal: McpSettingsProposal }) {
  const { t } = useTranslation();
  const rows = proposal.before
    ? [{ label: "mcp.settingsBefore", value: proposal.before }, { label: "mcp.settingsAfter", value: proposal.after }]
    : [{ label: "mcp.settingsAfter", value: proposal.after }];
  return <>
    <div className={styles.emptyNote}>{t("mcp.settingsApprovalNote")}</div>
    <div className={styles.specRows}>
      {rows.map(({ label, value }) => <div className={styles.specRow} key={label}>
        <span className={styles.specKey}>{t(label)}</span>
        <span className={styles.specVal}>{value.name} · {value.url} · {t(value.enabled ? "mcp.manage.enabled" : "mcp.manage.disabled")}</span>
      </div>)}
    </div>
  </>;
}

export function McpBody({ proposal }: { proposal: McpProposal }) {
  const { t } = useTranslation();
  return <>
    <div className={styles.emptyNote}>{t("mcp.approvalNote")}</div>
    <div className={styles.specRows}>
      <div className={styles.specRow}><span className={styles.specKey}>{t("mcp.server")}</span><span className={styles.specVal}>{proposal.serverName} · {proposal.serverUrl}</span></div>
      <div className={styles.specRow}><span className={styles.specKey}>{t("mcp.tool")}</span><span className={styles.specVal}>{proposal.tool}</span></div>
    </div>
    <pre className={styles.commandBlock}>{JSON.stringify(proposal.arguments, null, 2)}</pre>
  </>;
}


/**
 * 「要不要让它跑」。这张卡是命令行工具**唯一**的防线，所以正文的第一件事是
 * 命令原文——等宽、不折行省略、横向可滚（shell-command-plan §1 不变量 2）；
 * 引导句说清它以作者的账户权限运行，「危险形状」命中时只在引导句前加一个
 * 告警词、给命令块一道色边，不整卡换色（§5 第二个张力：`git push` 也会命中）。
 * 下面两行是运行于哪里、用哪个 shell——后者也告诉作者助手写的是哪种语法。
 * 没有正文类的「本次都批准」（`isAutoApprovable("command")` 为假）；普通写命令
 * 可以像配图一样拿到只对当前运行生效的计数批次，危险命令永远逐条看。
 */
export function CommandBody({ proposal }: { proposal: CommandProposal }) {
  const { t } = useTranslation();
  const danger = proposal.danger;
  const syntax = shellSyntax(proposal.shell) === "powershell" ? "PowerShell" : "POSIX";
  return (
    <>
      <div className={danger ? styles.commandLeadWarn : styles.emptyNote}>
        {danger && (
          <span className={styles.commandDangerWord}>
            {t(`ai.approval.commandDanger.${danger}`, { defaultValue: "看起来会删改或推送" })} ·{" "}
          </span>
        )}
        {t("ai.approval.commandLead", { defaultValue: "这条命令以你的账户权限运行，能做你在终端里能做的一切；批准即运行。" })}
      </div>
      <pre className={danger ? styles.commandBlockWarn : styles.commandBlock}>{proposal.command}</pre>
      <div className={styles.specRows}>
        <div className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.commandCwd", { defaultValue: "运行于" })}</span>
          <span className={styles.specBody}>
            <span className={styles.specVal}>{proposal.cwdLabel}</span>
            {proposal.compound && (
              <span className={styles.specSub}>
                {t("ai.approval.commandCompound", { defaultValue: "复合命令：含分隔、管道、重定向或替换，请整行读完" })}
              </span>
            )}
          </span>
        </div>
        <div className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.commandShell", { defaultValue: "用" })}</span>
          <span className={styles.specBody}>
            <span className={styles.specVal}>{shellLabel(proposal.shell)}</span>
            <span className={styles.specSub}>
              {t("ai.approval.commandShellSub", { syntax, defaultValue: "{{syntax}} 语法 · 标准输入已关闭，要交互的命令会立刻失败" })}
            </span>
          </span>
        </div>
      </div>
    </>
  );
}

/**
 * 「要不要花这笔钱」——和 `convert` 那张「已经转好了，看一眼再落盘」相反，这张卡
 * 出现时什么都还没跑（设计稿 02f 屏 1e）。四行按「是什么 → 花多少 → 去哪里 →
 * 落在哪」排；估价只有 WAV 算得出时长且模型行填了单价时才有数，否则虚线 + 一句
 * 「转写完成后按实际秒数计」。「去处」那句是隐私事实，陈述句、不加色、不进 tooltip。
 *
 * 说话人分离是**本次**的值：默认来自子代理里的偏好，作者在卡上改的只管这一次。
 * 直接写回 `proposal.diarization`——apply 读的就是这个对象，而不是这张卡的 state。
 */
export function TranscribeBody({ proposal }: { proposal: TranscribeProposal }) {
  const { t } = useTranslation();
  const [dia, setDia] = useState(proposal.diarization);
  const video = isVideoExt(proposal.ext);
  const sizeLine = proposal.seconds !== null
    ? `${formatBytes(proposal.bytes)} · ${formatClock(proposal.seconds * 1000)}`
    : t("ai.approval.transcribeNoLength", { size: formatBytes(proposal.bytes), ext: proposal.ext, defaultValue: "{{size}} · {{ext}} 上传前算不出时长" });
  const estimate = proposal.estimate !== null && proposal.seconds !== null
    ? {
        v: `¥ ${proposal.estimate.toFixed(2)}`,
        sub: t("ai.approval.transcribeEstimateSub", {
          s: Math.round(proposal.seconds).toLocaleString(),
          p: proposal.pricePerSecond,
          defaultValue: "{{s}} 秒 × ¥{{p}} / 秒",
        }),
        dash: false,
      }
    : {
        v: t("ai.approval.transcribeEstimateUnknown", { defaultValue: "转写完成后按实际秒数计" }),
        sub: proposal.pricePerSecond === undefined
          ? t("ai.approval.transcribeNoPrice", { defaultValue: "模型行没填每秒单价 · 用量页记不了这笔钱" })
          : t("ai.approval.transcribeRate", { defaultValue: "约 ¥0.8 / 小时" }),
        dash: true,
      };
  const rows: { k: string; v: string; sub?: string; dash?: boolean }[] = [
    { k: t("ai.approval.transcribeFile", { defaultValue: "文件" }), v: proposal.sourceLabel, sub: sizeLine },
    ...(proposal.modelGroup ? [{
      k: t("ai.modelPicker.modelGroups"),
      v: proposal.modelGroup.name,
      sub: t("ai.approval.transcribeGroupPlan", { models: proposal.modelGroup.candidates.map(({ name }) => name).join(" → ") }),
    }] : []),
    { k: t("ai.approval.transcribeEstimate", { defaultValue: "估价" }), ...estimate },
    {
      k: t("ai.approval.transcribeGoesTo", { defaultValue: "去处" }),
      v: proposal.sync
        ? t("ai.approval.transcribeGoesToSync", { defaultValue: "随请求直接发给千问同步识别模型，不经临时存储。" })
        : video
        ? t("ai.approval.transcribeGoesToVideo", { defaultValue: "上传到阿里云临时存储（会抽取音轨），48 小时后自动清理。由千问录音文件识别模型处理。" })
        : t("ai.approval.transcribeGoesToText", { defaultValue: "上传到阿里云临时存储，48 小时后自动清理。由千问录音文件识别模型处理。" }),
    },
    {
      k: t("ai.approval.transcribeWrites", { defaultValue: "写到" }),
      v: projectRelative(proposal.path),
      sub: t("ai.approval.transcribeWritesSub", { defaultValue: "已有同名则加序号" }),
    },
  ];
  return (
    <>
      <div className={styles.emptyNote}>
        {proposal.sync
          ? t("ai.approval.transcribeLeadSync", { defaultValue: "这一步会把文件发给识别模型并按秒计费。" })
          : t("ai.approval.transcribeLead", { defaultValue: "这一步会上传文件并按秒计费；任务提交后不能取消。" })}
      </div>
      <div className={styles.specRows}>
        {rows.map((r) => (
          <div key={r.k} className={styles.specRow}>
            <span className={styles.specKey}>{r.k}</span>
            <span className={styles.specBody}>
              <span className={r.dash ? styles.specValDash : styles.specVal}>{r.v}</span>
              {r.sub && <span className={styles.specSub}>{r.sub}</span>}
            </span>
          </div>
        ))}
        {proposal.sync ? (
          // The synchronous endpoint returns one plain string: a diarization
          // switch here would be a choice with no effect.
          <div className={styles.specRow}>
            <span className={styles.specKey}>{t("ai.approval.transcribeThisRun", { defaultValue: "本次" })}</span>
            <span className={styles.specBody}>
              <span className={styles.specVal}>{t("ai.approval.transcribeSyncPlain", { defaultValue: "整段纯文字" })}</span>
              <span className={styles.specSub}>
                {t("ai.approval.transcribeSyncPlainSub", { defaultValue: "同步识别不给时间戳和说话人 · 需要它们请在子代理里绑定录音文件识别模型" })}
              </span>
            </span>
          </div>
        ) : (
        <label className={styles.specRow}>
          <span className={styles.specKey}>{t("ai.approval.transcribeThisRun", { defaultValue: "本次" })}</span>
          <span className={styles.specBody}>
            <span className={styles.specToggleLine}>
              <input
                type="checkbox"
                checked={dia}
                onChange={(e) => {
                  proposal.diarization = e.target.checked;
                  setDia(e.target.checked);
                }}
              />
              <span className={styles.specVal}>{t("ai.approval.transcribeDiarization", { defaultValue: "说话人分离" })}</span>
            </span>
            <span className={styles.specSub}>
              {t("ai.approval.transcribeDiarizationSrc", { defaultValue: "默认来自 子代理 → 音频转写 · 只改这一次 · 开了多约 2 秒，多一列「说话人 N」" })}
            </span>
          </span>
        </label>
        )}
      </div>
    </>
  );
}
