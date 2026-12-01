import { describe, expect, it, vi } from "vitest";
import type { AiSettingsSnapshot } from "../../agent/subagentModel";
import { asrGroupApproval, isAsrUnavailable, resolveAsrConn } from "../conn";

vi.mock("../../keyStore", () => ({ loadApiKey: async () => "fixture-key" }));

const file = { ext: "mp3", bytes: 200_000, seconds: 20 };
const provider = {
  id: "p", name: "Test provider", baseUrl: "https://asr.invalid/compatible-mode/v1",
  apiStandard: "openai_compat" as const, createdAt: 1,
};
const model = (id: string, sync: boolean) => ({
  id, providerId: provider.id, name: id, type: "asr" as const, enabled: true,
  modelId: sync ? "qwen3-asr-flash" : "qwen3-asr-flash-filetrans",
  asrFormat: sync ? "dashscope-sync" as const : "dashscope-filetrans" as const,
  priceIn: 0, priceCachedIn: 0, priceOut: 0,
});
const settings = () => ({
  providers: [provider], models: [model("sync", true), model("file", false), model("new", false)],
  subAgents: { asr: { kind: "asr", enabled: true, modelId: "group:g" } } as AiSettingsSnapshot["subAgents"],
  modelGroups: [{ id: "g", name: "Ordered ASR", memberIds: ["sync", "file"] }],
});

describe("transcription group approvals", () => {
  it("keeps the upload method displayed at approval, and skips sync when the input is too long", async () => {
    const short = await resolveAsrConn(settings(), file);
    expect(short).toMatchObject({ format: "dashscope-sync", modelGroup: { candidates: [{ model: { id: "sync" } }] } });

    const long = await resolveAsrConn(settings(), { ...file, seconds: 600 });
    expect(long).toMatchObject({ format: "dashscope-filetrans", modelGroup: { candidates: [{ model: { id: "file" } }] } });
  });

  it("applies only the candidates named on the approval card and rejects a changed binding", async () => {
    const longFile = { ...file, seconds: 600 };
    const before = await resolveAsrConn(settings(), longFile);
    if (isAsrUnavailable(before)) throw new Error(before.error);
    const approved = asrGroupApproval(before);
    const next = settings();
    next.modelGroups[0].memberIds = ["new", "file", "sync"];
    expect(await resolveAsrConn(next, longFile, approved)).toMatchObject({ modelGroup: { candidates: [{ model: { id: "file" } }] } });

    next.subAgents.asr.modelId = "file";
    expect(await resolveAsrConn(next, longFile, approved)).toMatchObject({ reason: "group-changed" });
  });
});
