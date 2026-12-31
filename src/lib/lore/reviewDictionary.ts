import { runReview, type ReviewRequest } from "./reviewRequest";
import type { ToolDefinition } from "../ai/types";
import { formatDictBody, type GlossaryEntry } from "../translate/glossary";

export async function draftDictionary(request: ReviewRequest, body: string) {
  const dictTool: ToolDefinition = {
    type: "function",
    function: {
      name: "submit_dict_entries",
      description:
        "Submit every translation term pair extracted from the dictionary body, in source order.",
      parameters: {
        type: "object",
        properties: {
          entries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                src: { type: "string", description: "Japanese source term, copied VERBATIM" },
                dst: { type: "string", description: "Chinese translation, copied VERBATIM" },
                note: { type: "string", description: "Optional short note (person / place / skill …)" },
              },
              required: ["src", "dst"],
            },
          },
        },
        required: ["entries"],
      },
    },
  };

  const toolArgs = await runReview(request, "lore-dictionary", {

    systemPrompt: [
      "You are a data-migration assistant. The user gives you the body of a translation-dictionary",
      "note in an arbitrary format (a markdown table, prose, lists, any separator). Extract every",
      "Japanese→Chinese term pair it contains.",
      "Rules:",
      "- COPY both sides VERBATIM. You are moving the author's word list, not making one:",
      "  never invent, translate, merge, or 'improve' a term. A pair you are unsure about is",
      "  still copied as written.",
      "- Keep the source order. Do not deduplicate unless two lines are literally identical.",
      "- Prose or headings that are not term pairs are simply skipped.",
      "- A note is only what the author attached to that pair (e.g. 人名/地名/技能); do not write new notes.",
    ].join("\n"),
    toolInstruction: "Call the submit_dict_entries tool exactly once with every pair.",
    jsonInstruction:
      'Respond with ONLY a JSON object — no markdown fences, no prose: {"entries": [{"src": string, "dst": string, "note"?: string}]}.',
    outputTool: dictTool,
    userContent: `DICTIONARY BODY:\n${body.trim() || "(empty)"}`,
  });

  const parsed = JSON.parse(toolArgs) as { entries?: Array<Partial<GlossaryEntry>> };
  const entries: GlossaryEntry[] = (parsed.entries ?? [])
    .filter((e): e is GlossaryEntry => typeof e?.src === "string" && typeof e?.dst === "string")
    .map((e) => ({
      src: e.src.trim(),
      dst: e.dst.trim(),
      note: typeof e.note === "string" && e.note.trim() ? e.note.trim() : undefined,
    }))
    .filter((e) => e.src && e.dst && e.src !== e.dst);
  return formatDictBody(entries);
}
