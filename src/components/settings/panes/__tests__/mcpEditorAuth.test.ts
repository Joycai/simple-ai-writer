import { describe, expect, it } from "vitest";
import { headerPatch, oauthPatch, type Header } from "../mcpEditorAuth";

const oauth: Parameters<typeof oauthPatch>[0] = {
  clientId: " client ", scopesList: ["read"], authEndpoint: "", tokenEndpoint: "",
  revokeEndpoint: "", resource: "", hasSavedSecret: true, secretMode: "keep", clientSecret: " new ",
};
const headers: Parameters<typeof headerPatch>[0] = {
  auth: "bearer", existingAuth: "headers", credentialsChanged: false,
  hasSavedBearer: true, bearerMode: "keep", token: "", headers: [],
};

describe("MCP editor credential updates", () => {
  it("distinguishes OAuth keep, explicit removal and replacement", () => {
    expect(oauthPatch(oauth)).toMatchObject({ oauth: { clientId: "client", clientSecret: undefined } });
    expect(oauthPatch({ ...oauth, secretMode: "remove" })).toMatchObject({ oauth: { clientSecret: null } });
    expect(oauthPatch({ ...oauth, secretMode: "replace" })).toMatchObject({ oauth: { clientSecret: "new" } });
    expect(oauthPatch({ ...oauth, hasSavedSecret: false, clientSecret: "" }))
      .toMatchObject({ oauth: { clientSecret: undefined } });
  });

  it("rejects unpaired endpoints and malformed IDs", () => {
    expect(oauthPatch({ ...oauth, authEndpoint: "https://example.org" })).toBe("oauth_config");
    expect(oauthPatch({ ...oauth, clientId: "bad id" })).toBe("oauth_config");
  });

  it("keeps a saved bearer only until credentials change", () => {
    expect(headerPatch(headers)).toMatchObject({ headers: undefined });
    expect(headerPatch({ ...headers, credentialsChanged: true })).toBe("token");
    expect(headerPatch({ ...headers, token: " a ", bearerMode: "replace" }))
      .toMatchObject({ headers: { Authorization: "Bearer a" }, replaceHeaders: true });
    expect(headerPatch({ ...headers, auth: "none", existingAuth: "oauth" }))
      .toEqual({ authType: "none", headers: {}, replaceHeaders: true });
  });

  it("does not overwrite saved headers or mutate the draft after validation fails", () => {
    const saved: Header = { name: "x-client", value: "", saved: true, mode: "keep" };
    const remove: Header = { ...saved, name: "X-id", mode: "remove" };
    const custom = { ...headers, credentialsChanged: true, auth: "custom" as const };
    const invalid = Object.freeze({ ...saved, name: "X-CLIENT", value: "draft", mode: "replace" as const });
    expect(headerPatch({ ...custom, headers: [saved, invalid] })).toBe("headers");
    expect(headerPatch({ ...custom, headers: [saved, remove] }))
      .toEqual({ authType: "headers", headers: { "X-id": null }, replaceHeaders: false });
    expect(headerPatch({ ...custom, headers: [remove] })).toMatchObject({ authType: "none" });
  });
});
