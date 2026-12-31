import type { LoreEntity } from "./model";

/** Compile once for a snapshot, keeping fields separate so phrases cannot
 * match across alias boundaries. Refreshing one entry replaces the snapshot. */
export function wallSearch(entries: LoreEntity[]) {
  const rows = entries.map(entry => ({
    entry,
    fields: [entry.name, ...entry.aliases, entry.summary].map(value => value.toLowerCase()),
  }));
  return (search: string, category = "all") => {
    const term = search.trim() ? search.toLowerCase() : "";
    if (!term && category === "all") return entries;
    const matches: LoreEntity[] = [];
    for (const { entry, fields } of rows) {
      if (category !== "all" && entry.category !== category) continue;
      if (!term || fields.some(field => field.includes(term))) matches.push(entry);
    }
    return matches;
  };
}
