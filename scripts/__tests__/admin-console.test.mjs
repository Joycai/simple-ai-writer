// The console must link natively without Vite or a DOM implementation.
import assert from "node:assert/strict";
import test from "node:test";

test("the embedded entry links all pages and retains a deep link after session expiry", async (t) => {
  const old = { fetch: globalThis.fetch, window: globalThis.window, location: globalThis.location };
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  const hash = "#/kbs/%E4%B8%AD";
  globalThis.location = { hash };
  const events = new Map();
  globalThis.window = { addEventListener: (key, fn) => events.set(key, fn) };
  let respond;
  const session = new Promise((resolve) => { respond = resolve; });
  const calls = [];
  globalThis.fetch = (url, options) => {
    calls.push([url, options.credentials]);
    return url === "/admin/api/session"
      ? session
      : new Response('{"code":"expired"}', { status: 401 });
  };
  await import("../../server/admin/app.js");
  const { onRender, S } = await import("../../server/admin/navigation.js");
  const { api, ApiError } = await import("../../server/admin/api.js");
  const renders = [];
  onRender(() => renders.push([S.view, S.param, S.auth]));
  respond(Response.json({ authenticated: true, username: "test" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(renders, [["kbs", "中", true]]);
  await assert.rejects(api("/kbs"), ApiError);
  assert.deepEqual(renders.at(-1), ["kbs", "中", false]);
  assert.equal(S.returnTo, hash);
  assert.deepEqual(calls, [["/admin/api/session", "same-origin"], ["/admin/api/kbs", "same-origin"]]);
  globalThis.location.hash = "#/activity";
  await events.get("hashchange")();
  assert.equal(S.view, "activity");
});
