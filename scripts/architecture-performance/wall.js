import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "../../src/i18n";
import "../../src/styles/global.css";
import { LoreWall } from "../../src/components/lore/LoreWall";
import styles from "../../src/components/lore/LoreWall.module.css";
import collections from "../../src/components/lore/collections/collections.module.css";
import { useLoreStore } from "../../src/stores/loreStore";

export async function measureWall({ main, wallMode, wallBaseline, measure, check, count, frame, wait }) {
  const characters = Array.from({ length: 10000 }, (_, i) => ({
    id: String(i), category: "characters", name: "Name" + i, aliases: ["Alias" + i],
    summary: "样本".repeat(50) + "Group" + i % 100 + ".", dirPath: "/fixture/characters/" + i,
    collections: [], avatarPath: null, images: [], mdFiles: ["index.md"], facets: [],
  }));
  useLoreStore.setState({ index: { characters } });
  main.style.height = "100vh";
  const root = createRoot(main);
  root.render(createElement(LoreWall));
  const find = key => main.getElementsByClassName(styles[key])[0];
  const until = async (test, label) => {
    const start = performance.now();
    while (!test()) {
      check(performance.now() - start < 20000, "timeout: " + label);
      await frame();
    }
  };
  await until(() => find("cardName"), "cards");
  if (wallMode === "table") find("viewSeg").querySelectorAll("button")[1].click();
  const nameKey = wallMode === "grid" ? "cardName" : "tableName";
  await until(() => find(nameKey), nameKey);
  await document.fonts.ready;
  await wait(500);
  const input = find("searchInput");
  input.focus();
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const search = term => {
    setValue.call(input, term);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  };
  const queries = [
    ["Name9999", "Name9999", 1], ["alias1234", "Name1234", 1], ["Group42.", "Name42", 100],
    ["absent", undefined, 0], ["Group", "Name0", 10000],
  ];
  await measure("wall-" + wallMode, async () => {
    const metrics = { frame: [], result: [] };
    for (let i = 0; i < (wallBaseline ? 15 : count); i++) {
      const [term, name, expected] = queries[i % queries.length];
      const start = performance.now();
      search(term);
      metrics.frame.push((await frame()) - start);
      await until(() => find(nameKey)?.textContent === name &&
        Number(find("toolbarSub").textContent.replace(/,/g, "").match(/\d+/)?.[0]) === expected, term);
      metrics.result.push((await frame()) - start);
    }
    return metrics;
  });
  if (wallBaseline) {
    root.unmount();
    await wait(100);
    return;
  }
  // Untimed assertions on the production DOM. Deliberately vary row heights
  // and keep the same IDs while replacing names, aliases and summaries.
  check(document.activeElement === input, "search lost focus");
  search("");
  const changed = characters.map((entry, i) => i === 1234
    ? { ...entry, name: "Renamed", aliases: ["ChangedAlias"], summary: "ChangedSummary" }
    : i % 3 === 0 ? { ...entry, summary: "short", collections: ["A", "B"] } : entry);
  useLoreStore.setState({ index: { characters: changed } });
  await frame();
  for (const term of ["Renamed", "changedalias", "CHANGEDSUMMARY", "alias1234", ""]) {
    search(term);
    const expected = term === "alias1234" ? undefined : term ? "Renamed" : "Name0";
    await until(() => find(nameKey)?.textContent === expected, "refresh " + term);
  }
  const panel = find("gridWrap");
  const names = main.getElementsByClassName(styles[nameKey]);
  const clickShift = node => node.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
  const countLabel = () => main.getElementsByClassName(collections.floatingCount)[0];
  clickShift(names[0]);
  await until(countLabel, "select mode");
  main.style.width = "720px";
  await frame();
  await frame();
  const jumpEnd = () => { panel.scrollTop = panel.scrollHeight; };
  jumpEnd();
  await until(() => names[names.length - 1]?.textContent === "Name9999", "last row");
  const last = names[names.length - 1];
  last.scrollIntoView({ block: "nearest" });
  await frame();
  clickShift(last);
  await until(() => countLabel()?.textContent.replace(/,/g, "").includes("10000"), "shift range");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await until(() => !countLabel(), "escape");
  main.style.width = "";
  // Keep a large result set on both sides of a query switch. In particular,
  // the previous range must not survive just because both lengths match.
  search("Name");
  await until(() => panel.scrollTop === 0 && names[0]?.textContent === "Name0", "return to start");
  panel.scrollTop = panel.scrollHeight / 2;
  await until(() => names[0]?.textContent !== "Name0", "middle");
  search("Alias");
  await until(() => panel.scrollTop === 0 && names[0]?.textContent === "Name0", "new query");
  // Exercise browser focus scrolling and overscan. This is not physical Tab.
  const selector = wallMode === "grid" ? "[data-lore-card] button" : "tbody button";
  const lastButton = () => Array.from(panel.querySelectorAll(selector)).at(-1);
  const edge = lastButton();
  edge.focus();
  await until(() => edge === document.activeElement && lastButton() !== edge, "next focus targets");
  search("Name9999");
  await until(() => names.length === 1 && names[0].textContent === "Name9999", "narrow");
  find("searchClear").click();
  await until(() => find(nameKey)?.textContent === "Name0", "clear");
  await frame();
  if (wallMode === "grid") {
    const rect = names[0].closest("[data-lore-card]").getBoundingClientRect();
    panel.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, clientX: rect.left - 3, clientY: rect.top - 3,
    }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: rect.left + 6, clientY: rect.top + 6 }));
    window.dispatchEvent(new PointerEvent("pointerup"));
    await until(() => countLabel()?.textContent.includes("1"), "marquee");
  } else {
    clickShift(names[0]);
    await until(countLabel, "table select mode");
    const first = panel.querySelector("input[type=checkbox]");
    first.focus();
    first.click();
    await until(() => !countLabel(), "toggle checkbox");
    clickShift(names[0]);
    await until(countLabel, "table selection restored");
  }
  main.getElementsByClassName(collections.floatingBtnLink)[0].click();
  await until(() => countLabel()?.textContent.replace(/,/g, "").includes("10000"), "select all");
  root.unmount();
  await wait(100);
}
