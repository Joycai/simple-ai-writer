import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import {
  GEMINI_HARM_CATEGORIES,
  GEMINI_THRESHOLD_LEVELS,
  type GeminiSafetySettings,
  type GeminiHarmCategory,
} from "../../../lib/ai/safety";
import { PLATFORM_IDS, type PlatformId } from "../../../lib/ai/platforms";
import { capabilityVerdict, hasCapability } from "../../../lib/ai/capabilities";
import { newChannelEndpoints, ROUTE_LONG, ROUTE_SHORT, standardOf } from "../../../lib/ai/routes";
import { SERVER_TOOL_IDS } from "../../../lib/ai/serverTools";
import styles from "../settingsCommon.module.css";
import hub from "./ProvidersModels.module.css";
import r from "./Routes.module.css";
import { type StarterModel } from "./starterModels";

export function DrawerHead({ title, sub, onClose }: { title: string; sub?: string; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <div className={hub.drawerHead}>
      <div style={{ minWidth: 0 }}>
        <div className={hub.drawerTitle}>{title}</div>
        {sub && <div className={hub.drawerSub}>{sub}</div>}
      </div>
      <span className={hub.footSpacer} />
      <button className={hub.iconBtn} onClick={onClose} title={t("aiConfig.providers.cancel")}>
        <X size={16} />
      </button>
    </div>
  );
}

/** The platform cards (屏 02): name + the routes it would create. */
export function PlatformGrid({ current, onPick }: { current: PlatformId | null; onPick: (p: PlatformId) => void }) {
  const { t } = useTranslation();
  return (
    <div className={r.platformGrid}>
      {PLATFORM_IDS.filter((id) => id !== "vertex-express").map((id) => (
        <button key={id} type="button"
          className={`${r.platformCard} ${current === id ? r.platformCardOn : ""}`}
          aria-pressed={current === id}
          onClick={() => onPick(id)}>
          <span className={r.platformName}>{t(id === "vertex-service-account" ? "aiConfig.providers.vertex.platform" : `aiConfig.platforms.${id}`)}</span>
          {id !== "comfyui" && (
            <span className={r.badges}>
              {newChannelEndpoints(id).map((e) => (
                <span key={e.family} className={r.badge}>{ROUTE_SHORT[e.family]}</span>
              ))}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * A caveat the author needs *before* typing a key (05k 屏 2a). Only where a
 * wrong pick fails in a way the connection test can't explain: 火山方舟's two
 * key kinds each 401 on the other's path, and both sit on one host; 百炼's
 * Token Plan key is a 401 on the pay-as-you-go host and back. 智谱 the
 * other way round: one key reaches every path, so nothing stops a plan key
 * from quietly billing the balance here.
 */
const PLATFORM_NOTES: Partial<Record<PlatformId, string>> = {
  "dashscope-plan": "aiConfig.providers.platformNoteDashscopePlan",
  volcengine: "aiConfig.providers.platformNoteVolcengine",
  "volcengine-plan": "aiConfig.providers.platformNoteVolcenginePlan",
  zhipu: "aiConfig.providers.platformNoteZhipu",
};

/** What picking this platform will create (屏 02 right side): routes, their tools, starter rows. */
export function PlatformPreview({ platform, starters }: { platform: PlatformId; starters: StarterModel[] }) {
  const { t } = useTranslation();
  if (platform === "comfyui") return null;
  const routes = newChannelEndpoints(platform);
  const note = PLATFORM_NOTES[platform];
  return (
    <div className={r.preview}>
      {note && <div className={r.previewNote}>{t(note)}</div>}
      <div className={r.previewRow}>
        <span className={r.previewLabel}>{t("aiConfig.providers.previewRoutes")}</span>
        <span className={r.badges}>
          {routes.map((e) => <span key={e.family} className={r.badge}>{ROUTE_LONG[e.family]}</span>)}
        </span>
      </div>
      {routes.map((e) => {
        const wire = { platform, standard: standardOf(e) };
        const tools = SERVER_TOOL_IDS.filter((id) => hasCapability(id, wire));
        return (
          <div key={e.family} className={r.previewRow}>
            <span className={r.previewLabel}>{ROUTE_SHORT[e.family]}</span>
            <span>
              {tools.length
                ? tools.map((id) => t(`aiConfig.models.serverTool_${id}`)
                  + (capabilityVerdict(id, wire).status === "unknown" ? ` (${t("aiConfig.providers.previewUnmeasured")})` : "")).join(" · ")
                : t("aiConfig.providers.previewNoTools")}
            </span>
          </div>
        );
      })}
      {starters.length > 0 && (
        <div className={r.previewRow}>
          <span className={r.previewLabel}>{t("aiConfig.providers.previewStarters")}</span>
          <span>{starters.map((m) => m.name).join(" · ")}</span>
        </div>
      )}
    </div>
  );
}

// ─── Gemini safety filtering editor ───────────────────────────────────────────

export function GeminiSafetyEditor({
  value,
  onChange,
}: {
  value: GeminiSafetySettings;
  onChange: (next: GeminiSafetySettings) => void;
}) {
  const { t } = useTranslation();
  const maxIdx = GEMINI_THRESHOLD_LEVELS.length - 1;

  return (
    <div className={styles.safetyCard}>
      <div className={styles.safetyTitle}>{t("aiConfig.providers.safetyLabel")}</div>
      <div className={styles.safetyHint}>{t("aiConfig.providers.safetyHint")}</div>
      <div className={styles.safetyList}>
        {GEMINI_HARM_CATEGORIES.map((category: GeminiHarmCategory) => {
          const threshold = value[category] ?? "BLOCK_NONE";
          const idx = Math.max(0, GEMINI_THRESHOLD_LEVELS.indexOf(threshold));
          return (
            <div key={category} className={styles.safetyRow}>
              <span className={styles.safetyCategory}>{t(`aiConfig.providers.harmCategories.${category}`)}</span>
              <input
                type="range"
                className={styles.rangeSlider}
                min={0}
                max={maxIdx}
                step={1}
                value={idx}
                onChange={(e) =>
                  onChange({ ...value, [category]: GEMINI_THRESHOLD_LEVELS[Number(e.target.value)] })
                }
              />
              <span className={styles.safetyThreshold}>{t(`aiConfig.providers.thresholds.${threshold}`)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
