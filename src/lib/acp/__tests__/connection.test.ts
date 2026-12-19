import { describe, expect, it, vi } from "vitest";
import { AcpConnection, AcpRpcError, isAcpAuthError, type AcpTransportFactory } from "../connection";
import type { AcpSpawnEvent } from "../protocol";

function makeFakeFactory() {
  let emit: ((event: AcpSpawnEvent) => void) | null = null;
  const written: string[] = [];
  const kill = vi.fn(async () => {});
  const factory: AcpTransportFactory = {
    async spawn(_req, onEvent) {
      emit = onEvent;
      return {
        write: async (line) => {
          written.push(line);
        },
        kill,
      };
    },
  };
  return {
    factory,
    written,
    kill,
    send: (event: AcpSpawnEvent) => emit?.(event),
  };
}

describe("AcpConnection", () => {
  it("correlates request and response", async () => {
    const fake = makeFakeFactory();
    const conn = await AcpConnection.spawn({ exe: "/bin/agy", cwd: "/proj", sandbox: true }, fake.factory);
    const promise = conn.request<{ ok: boolean }>("initialize", { protocolVersion: 1 });
    const req = JSON.parse(fake.written[0]);
    expect(req.method).toBe("initialize");
    fake.send({ type: "line", text: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) });
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it("replies -32601 to unregistered incoming requests", async () => {
    const fake = makeFakeFactory();
    await AcpConnection.spawn({ exe: "/bin/agy", cwd: "/proj", sandbox: true }, fake.factory);
    fake.send({
      type: "line",
      text: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "fs/readTextFile", params: { path: "x" } }),
    });
    await Promise.resolve();
    const reply = JSON.parse(fake.written[0]);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 99,
      error: { code: -32601, message: "Method not found: fs/readTextFile" },
    });
  });

  it("rejects pending requests on exit with stderr tail", async () => {
    const fake = makeFakeFactory();
    const conn = await AcpConnection.spawn({ exe: "/bin/agy", cwd: "/proj", sandbox: true }, fake.factory);
    const pending = conn.request("session/new", {});
    fake.send({ type: "stderr", text: "boom details" });
    fake.send({ type: "exit", code: 2 });
    await expect(pending).rejects.toThrow("code 2");
    await expect(pending).rejects.toThrow("boom details");
  });

  it("detects auth errors by code or message", () => {
    expect(isAcpAuthError(new AcpRpcError(-32000, "whatever"))).toBe(true);
    expect(isAcpAuthError(new Error("Please login first"))).toBe(true);
    expect(isAcpAuthError(new Error("authentication required"))).toBe(true);
    expect(isAcpAuthError(new Error("network timeout"))).toBe(false);
  });
});
