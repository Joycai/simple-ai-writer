import { type LoreEntity } from "../../lib/lore";
import { useProjectStore } from "../../stores/projectStore";
import { LoreImproveModal } from "./LoreImproveModal";
import { LoreMetaImproveModal } from "./LoreMetaImproveModal";
import { LoreDictNormalizeModal } from "./LoreDictNormalizeModal";
import { parseDictBody } from "../../lib/translate/glossary";
import { StateGroupModal } from "./StateGroupModal";
import { FacetEditModal } from "./FacetEditModal";
import { LoreSplitModal } from "./LoreSplitModal";
import { EntityAiHubModal } from "./ai/EntityAiHubModal";
import { LoreImageGenerationModal } from "./ai/LoreAvatarModal";

interface EntryDialogsProps {
  entry: {
    entity: LoreEntity;
    projectPath: string | null;
    busy: boolean;
    content: string;
    refresh: () => Promise<void>;
    setContentVersion: React.Dispatch<React.SetStateAction<number>>;
    setAvatarVersion: React.Dispatch<React.SetStateAction<number>>;
  };
  ai: {
    showAiHub: boolean;
    setShowAiHub: React.Dispatch<React.SetStateAction<boolean>>;
    showMetaImprove: boolean;
    setShowMetaImprove: React.Dispatch<React.SetStateAction<boolean>>;
    showImprove: boolean;
    setShowImprove: React.Dispatch<React.SetStateAction<boolean>>;
    showDictNormalize: boolean;
    setShowDictNormalize: React.Dispatch<React.SetStateAction<boolean>>;
  };
  media: {
    imagePurpose: "avatar" | "gallery" | null;
    setImagePurpose: React.Dispatch<React.SetStateAction<"avatar" | "gallery" | null>>;
    imageDataUrls: Record<string, string>;
  };
  organize: {
    showGroups: boolean;
    setShowGroups: React.Dispatch<React.SetStateAction<boolean>>;
    facetModal: { file: string | null; slot?: string | null; } | null;
    setFacetModal: React.Dispatch<React.SetStateAction<{ file: string | null; slot?: string | null; } | null>>;
    triggerFlash: (id: string) => void;
    showSplit: boolean;
    setShowSplit: React.Dispatch<React.SetStateAction<boolean>>;
  };
}

export function EntryDialogs({
  entry: { entity, projectPath, busy, content, refresh, setContentVersion, setAvatarVersion },
  ai: { showAiHub, setShowAiHub, showMetaImprove, setShowMetaImprove, showImprove,
    setShowImprove, showDictNormalize, setShowDictNormalize },
  media: { imagePurpose, setImagePurpose, imageDataUrls },
  organize: { showGroups, setShowGroups, facetModal, setFacetModal, triggerFlash, showSplit,
    setShowSplit },
}: EntryDialogsProps) {
  return (
    <>
      {showAiHub && (
        <EntityAiHubModal
          entityName={entity.name}
          imageGenAvailable={Boolean(projectPath) && !busy}
          dictEntry={entity.dict === true}
          dictStats={entity.dict === true
            ? { parsed: parseDictBody(content).length, lines: content.split("\n").filter((l) => l.trim()).length }
            : undefined}
          onClose={() => setShowAiHub(false)}
          onPick={(task) => {
            setShowAiHub(false);
            if (task === "meta") setShowMetaImprove(true);
            else if (task === "improve") setShowImprove(true);
            else if (task === "image") setImagePurpose("gallery");
            else if (task === "dict") setShowDictNormalize(true);
            else setShowSplit(true);
          }}
        />
      )}
      {showImprove && (
        <LoreImproveModal
          entity={entity}
          // Re-read on close: the modal may have rewritten index.md (Apply);
          // re-reading on cancel is a harmless no-op.
          onClose={() => { setShowImprove(false); setContentVersion((v) => v + 1); }}
        />
      )}
      {showMetaImprove && (
        <LoreMetaImproveModal entity={entity} onClose={() => setShowMetaImprove(false)} />
      )}
      {showDictNormalize && (
        <LoreDictNormalizeModal
          entity={entity}
          // 应用会重写 index.md 的正文，关掉时重读一次；取消时重读无害。
          onClose={() => { setShowDictNormalize(false); setContentVersion((v) => v + 1); }}
        />
      )}
      {showGroups && <StateGroupModal entity={entity} refresh={refresh} onClose={() => setShowGroups(false)} />}
      {facetModal && (
        <FacetEditModal
          entity={entity}
          imageDataUrls={imageDataUrls}
          file={facetModal.file}
          initialSlot={facetModal.slot ?? null}
          onClose={() => setFacetModal(null)}
          onSaved={(file) => triggerFlash(`facet-${file}`)}
        />
      )}
      {showSplit && (
        <LoreSplitModal
          entity={entity}
          onClose={() => setShowSplit(false)}
          onApplied={() => setContentVersion((v) => v + 1)}
        />
      )}

      {imagePurpose && projectPath && (
        <LoreImageGenerationModal
          key={`${projectPath}:${entity.dirPath}:${imagePurpose}`}
          mode={imagePurpose}
          projectPath={projectPath}
          entity={entity}
          onClose={() => setImagePurpose(null)}
          onSaved={({ avatarChanged }) => {
            if (useProjectStore.getState().projectPath !== projectPath) return;
            void refresh().then(() => {
              if (avatarChanged) setAvatarVersion((version) => version + 1);
            }).catch((cause) => console.warn("[LoreDetail] image refresh failed", cause));
          }}
        />
      )}

    </>
  );
}
