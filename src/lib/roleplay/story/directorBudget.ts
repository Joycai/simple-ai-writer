/** Weighted character budgets for director dossiers. Keep whole sections when possible. */
export function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed || maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return maxChars === 1 ? "…" : `${trimmed.slice(0, maxChars - 1)}…`;
}

const MIN_SECTION_SLICE = 24;

function allocateSubset(
  subset: readonly { index: number; text: string; weight: number }[],
  budgetChars: number,
): { index: number; text: string; alloc: number }[] | null {
  if (!subset.length || budgetChars <= 0) return [];
  const totalSep = (subset.length - 1) * 2;
  const avail = budgetChars - totalSep;
  if (avail <= 0) return null;

  const allocs = subset.map(() => 0);
  const wants = subset.map((s) => s.text.length);
  let remaining = avail;
  const active = subset.map((_, i) => i);

  while (remaining > 0 && active.length > 0) {
    const weightSum = active.reduce((sum, idx) => sum + subset[idx].weight, 0);
    if (weightSum <= 0) break;
    let allocatedThisRound = 0;
    const stillHungry: number[] = [];
    for (const idx of active) {
      const share = Math.max(1, Math.floor((remaining * subset[idx].weight) / weightSum));
      const need = wants[idx] - allocs[idx];
      const add = Math.min(need, share, remaining - allocatedThisRound);
      if (add > 0) {
        allocs[idx] += add;
        allocatedThisRound += add;
      }
      if (allocs[idx] < wants[idx]) {
        stillHungry.push(idx);
      }
    }
    if (allocatedThisRound === 0) break;
    remaining -= allocatedThisRound;
    active.splice(0, active.length, ...stillHungry);
  }

  if (subset.length > 1 && allocs.some((a, i) => a < wants[i] && a < MIN_SECTION_SLICE)) {
    return null;
  }

  return subset
    .map((s, i) => {
      const text = allocs[i] >= wants[i] ? s.text : clipText(s.text, allocs[i]);
      return text ? { index: s.index, text, alloc: allocs[i] } : null;
    })
    .filter((x): x is { index: number; text: string; alloc: number } => x !== null);
}

export function packSectionsWithinBudget(
  sections: readonly { text: string; weight: number }[],
  budgetChars: number,
): { index: number; text: string; alloc: number }[] {
  if (!sections.length || budgetChars <= 0) return [];
  const totalSep = (sections.length - 1) * 2;
  const totalChars = sections.reduce((sum, s) => sum + s.text.length, 0) + totalSep;
  if (totalChars <= budgetChars) {
    return sections.map((s, index) => ({ index, text: s.text, alloc: s.text.length }));
  }

  const subset = sections.map((s, index) => ({ index, ...s }));
  while (subset.length > 0) {
    const packed = allocateSubset(subset, budgetChars);
    if (packed !== null) return packed;
    // Drop lowest-weight (on tie, latest) section so remaining sections stay readable.
    let dropIdx = subset.length - 1;
    for (let i = subset.length - 2; i >= 0; i--) {
      if (subset[i].weight < subset[dropIdx].weight) {
        dropIdx = i;
      }
    }
    subset.splice(dropIdx, 1);
  }
  return [];
}
