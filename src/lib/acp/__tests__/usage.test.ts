import { describe, expect, it } from "vitest";
import {
  formatQuotaPercent,
  formatQuotaReset,
  lowestQuotaFraction,
  parseAcpUsageJson,
  pickRelevantQuotaGroup,
} from "../usage";

const SAMPLE_USAGE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Gemini group",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "weekly desc",
              window: "weekly",
              remaining_fraction: 0.0525,
              reset_time: "2026-12-20T16:52:00Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "5h desc",
              window: "5h",
              remaining_fraction: 0.8771,
              reset_time: "2026-12-19T16:01:57Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "3p group",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              description: "weekly desc",
              window: "weekly",
              remaining_fraction: 0.6124,
              reset_time: "2026-12-26T11:43:22Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              description: "5h desc",
              window: "5h",
              remaining_fraction: 0.2248,
              reset_time: "2026-12-19T16:43:22Z",
            },
          ],
        },
      ],
    },
  },
});

describe("acp usage parser and formatters", () => {
  it("parses agy usage --json output", () => {
    const quota = parseAcpUsageJson(SAMPLE_USAGE, 1234);
    expect(quota.fetchedAt).toBe(1234);
    expect(quota.groups).toHaveLength(2);
    expect(quota.groups[0].name).toBe("Gemini Models");
    expect(quota.groups[0].buckets[0]).toMatchObject({
      id: "gemini-weekly",
      window: "weekly",
      remainingFraction: 0.0525,
      resetTime: "2026-12-20T16:52:00Z",
    });
  });

  it("picks the relevant group and lowest remaining fraction", () => {
    const quota = parseAcpUsageJson(SAMPLE_USAGE);
    const gemini = pickRelevantQuotaGroup(quota, "gemini-4-neon");
    const claude = pickRelevantQuotaGroup(quota, "claude-sonnet-5-5");
    expect(gemini?.name).toBe("Gemini Models");
    expect(claude?.name).toBe("Claude and GPT models");
    expect(lowestQuotaFraction(gemini)).toBeCloseTo(0.0525);
    expect(lowestQuotaFraction(claude)).toBeCloseTo(0.2248);
    expect(formatQuotaPercent(0.0525)).toBe("5%");
    expect(formatQuotaPercent(1.5)).toBe("100%");
    expect(formatQuotaPercent(-0.2)).toBe("0%");
  });

  it("formats reset durations in zh and en", () => {
    const now = Date.parse("2026-12-19T14:34:00Z");
    expect(formatQuotaReset("2026-12-20T16:52:00Z", true, now)).toBe("1 天 2 小时");
    expect(formatQuotaReset("2026-12-20T16:52:00Z", false, now)).toBe("1d 2h");
    expect(formatQuotaReset("2026-12-19T16:01:57Z", true, now)).toBe("1 小时 27 分");
    expect(formatQuotaReset("2026-12-20T14:34:00Z", true, now)).toBe("1 天");
    expect(formatQuotaReset("2026-12-20T14:34:00Z", false, now)).toBe("1d");
    expect(formatQuotaReset("2026-12-19T16:34:00Z", true, now)).toBe("2 小时");
    expect(formatQuotaReset("2026-12-19T16:34:00Z", false, now)).toBe("2h");
    expect(formatQuotaReset("2026-12-19T14:30:00Z", true, now)).toBe("即将");
  });

  it("rejects non-success and malformed payloads", () => {
    expect(() => parseAcpUsageJson("not-json")).toThrow(/Invalid agy usage JSON/);
    expect(() => parseAcpUsageJson(JSON.stringify({ status: "ERROR", error: "auth required" }))).toThrow(/auth required/);
    expect(() => parseAcpUsageJson(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }))).toThrow(/No quota groups/);
  });
});
