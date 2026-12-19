import { describe, expect, it, vi } from "vitest";
import {
  isRpcAuthError,
  RpcConnection,
  RpcError,
  type RpcSpawnEvent,
  type RpcTransportFactory,
} from "../rpc";

function makeFakeFactory() {
  let emit: ((event: RpcSpawnEvent) => void) | null = null;
  const written: string[] = [];
  const kill = vi.fn(async () => {});
  const factory: RpcTransportFactory = {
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
    send: (event: RpcSpawnEvent) => emit?.(event),
  };
}

describe("RpcConnection", () => {
  it("correlates request and response", async () => {
    const fake = makeFakeFactory();
    const conn = await RpcConnection.spawn(
      { kind: "agy", exe: "/bin/agy", cwd: "/proj", sandbox: true },
      fake.factory,
    );
    const promise = conn.request<{ ok: boolean }>("initialize", { protocolVersion: 1 });
    const req = JSON.parse(fake.written[0]);
    expect(req.method).toBe("initialize");
    fake.send({
      type: "line",
      text: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }),
    });
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it("dispatches notifications to both exact and any-notification listeners", async () => {
    const fake = makeFakeFactory();
    const conn = await RpcConnection.spawn(
      { kind: "codex", exe: "/bin/codex", cwd: "/proj", sandbox: true },
      fake.factory,
    );
    const exact = vi.fn();
    const any = vi.fn();
    conn.onNotification("item/agentMessage/delta", exact);
    const off = conn.onAnyNotification(any);

    fake.send({
      type: "line",
      text: JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "hi" } }),
    });
    expect(exact).toHaveBeenCalledWith({ delta: "hi" });
    expect(any).toHaveBeenCalledWith("item/agentMessage/delta", { delta: "hi" });

    off();
    fake.send({
      type: "line",
      text: JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "!" } }),
    });
    expect(any).toHaveBeenCalledTimes(1);
  });

  it("replies -32601 to unregistered incoming requests", async () => {
    const fake = makeFakeFactory();
    await RpcConnection.spawn(
      { kind: "agy", exe: "/bin/agy", cwd: "/proj", sandbox: true },
      fake.factory,
    );
    fake.send({
      type: "line",
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "fs/readTextFile",
        params: { path: "x" },
      }),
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
    const conn = await RpcConnection.spawn(
      { kind: "agy", exe: "/bin/agy", cwd: "/proj", sandbox: true },
      fake.factory,
    );
    const pending = conn.request("session/new", {});
    fake.send({ type: "stderr", text: "boom details" });
    fake.send({ type: "exit", code: 2 });
    await expect(pending).rejects.toThrow("code 2");
    await expect(pending).rejects.toThrow("boom details");
  });

  it("detects auth errors by code or message", () => {
    expect(isRpcAuthError(new RpcError(-32000, "whatever"))).toBe(true);
    expect(isRpcAuthError(new Error("Please login first"))).toBe(true);
    expect(isRpcAuthError(new Error("authentication required"))).toBe(true);
    expect(isRpcAuthError(new Error("401 Unauthorized"))).toBe(true);
    expect(isRpcAuthError(new Error("network timeout"))).toBe(false);
  });
});
