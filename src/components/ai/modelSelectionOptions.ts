import type { TFunction } from "i18next";
import type { Model } from "../../lib/ai/configDb";
import { groupSelectionId, resolveModelSelection, type ModelGroup } from "../../lib/ai/modelGroups";

export function modelGroupOptions(
  groups: readonly ModelGroup[] = [],
  candidates: readonly Model[],
  t: TFunction,
) {
  return groups.flatMap((group) => {
    const value = groupSelectionId(group.id);
    const count = resolveModelSelection(value, candidates, groups).length;
    return count ? [{
      value,
      label: `${group.name} · ${t("ai.modelPicker.modelGroupCount", { count })}`,
      group: t("ai.modelPicker.modelGroups"),
    }] : [];
  });
}
