import { estimateTextTokens } from "../ai/tokenEstimate";
import { sources, type Sources, type Offsets } from "./stateGroupsModel";

/** Keep the end of the accepted narrative and player action, and the beginning
 * of the editor selection and its following constraint. Offsets always locate
 * the evidence in the original source, including after budget trimming. */
export function fitStateSources(raw: Sources, priorLength: number, tokenBudget: number) {
  const texts = { ...raw };
  const offsets: Offsets = { accepted: priorLength, turn: 0, instruction: 0, rewrite: 0, following: 0 };
  let shortened = false;
  const count = () => estimateTextTokens(JSON.stringify(texts));
  while (count() > tokenBudget) {
    const longest = sources.reduce((best, source) => texts[source].length > texts[best].length ? source : best);
    const length = texts[longest].length;
    if (!length) break;
    const trim = Math.max(1, Math.ceil(length / 3));
    if (longest === "accepted" || longest === "turn") {
      texts[longest] = texts[longest].slice(trim);
      offsets[longest] += trim;
    } else {
      texts[longest] = texts[longest].slice(0, length - trim);
    }
    shortened = true;
  }
  return { texts, offsets, shortened };
}
