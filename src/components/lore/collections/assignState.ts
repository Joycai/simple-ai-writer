import { sameCollection } from "../../../lib/lore";

export type AssignDelta = "add" | "remove";

export function deltaOf(
  changes: Record<string, AssignDelta>,
  name: string,
): AssignDelta | undefined {
  const key = Object.keys(changes).find((k) => sameCollection(k, name));
  return key ? changes[key] : undefined;
}

export function withDelta(
  changes: Record<string, AssignDelta>,
  name: string,
  next: AssignDelta | undefined,
): Record<string, AssignDelta> {
  const copy = { ...changes };
  for (const k of Object.keys(copy)) {
    if (sameCollection(k, name)) delete copy[k];
  }
  if (next) copy[name] = next;
  return copy;
}

export function nextBatchDelta(
  changes: Record<string, AssignDelta>,
  name: string,
  inCount: number,
  total: number,
): Record<string, AssignDelta> {
  const base: "all" | "none" | "some" =
    inCount === total ? "all" : inCount === 0 ? "none" : "some";
  const cur = deltaOf(changes, name);
  if (base === "all") {
    return withDelta(changes, name, cur === "remove" ? undefined : "remove");
  }
  if (base === "none") {
    return withDelta(changes, name, cur === "add" ? undefined : "add");
  }
  const next: AssignDelta | undefined =
    !cur ? "add" : cur === "add" ? "remove" : undefined;
  return withDelta(changes, name, next);
}

export function rowDisplayState(
  delta: AssignDelta | undefined,
  inCount: number,
  total: number,
): { checked: boolean; indeterminate: boolean } {
  const all = total > 0 && inCount === total;
  const some = inCount > 0 && inCount < total;
  return {
    checked: delta === "add" || (delta === undefined && all),
    indeterminate: delta === undefined && some,
  };
}

export function collectAssignCommit(
  changes: Record<string, AssignDelta>,
): { add: string[]; remove: string[] } {
  const add: string[] = [];
  const remove: string[] = [];
  for (const [name, d] of Object.entries(changes)) {
    if (d === "add") add.push(name);
    else remove.push(name);
  }
  return { add, remove };
}
