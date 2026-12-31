import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { McpServer } from "../../../../lib/mcp/config";
import { McpOAuthStatus } from "../McpOAuthStatus";

const phase = vi.hoisted(() => ({ status: "idle" }));
vi.mock("../../../../lib/mcp/oauth", () => ({
  mcpOAuthPhase: () => phase,
  cancelPendingMcpAuth: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, values?: { clientId?: string }) => key + (values?.clientId ?? "") }),
}));

it("shows the current authorization state and masks client IDs", () => {
  const id = "0123456789hidden0123456789";
  const server: McpServer = {
    id: "fixture", name: "Fixture", revision: "1", enabled: true, authType: "oauth",
    url: "https://example.test", oauth: { clientId: id, scopes: [] },
  };
  const render = () => renderToStaticMarkup(createElement(McpOAuthStatus, {
    server, connection: { disconnectingId: null, startOAuth: vi.fn(), disconnectOAuth: vi.fn(), date: () => "" },
  }));
  expect(render()).toContain("oauth.needTitle");
  expect(render()).not.toContain(id);
  phase.status = "authorizing";
  expect(render()).toContain("oauth.waitingTitle");
  phase.status = "idle";
  server.oauth!.authorized = true;
  expect(render()).toContain("oauth.authorizedTitle");
  expect(render()).toContain("0123456789…0123456789");
  server.oauth!.expired = true;
  expect(render()).toContain("oauth.expiredTitle");
});
