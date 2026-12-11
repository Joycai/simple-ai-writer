import { invoke } from "@tauri-apps/api/core";
import i18n from "../../i18n";
import { fetch } from "../http";
import { privacyLease, type PrivacyPurpose } from "../privacy/consent";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CATALOG_URL = "https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/google/models";
const PROJECT = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const LOCATION = /^(?:global|us|eu|[a-z]+(?:-[a-z0-9]+)+)$/;
const INTERACTIONS_LOCATIONS = new Set(["global", "us", "eu"]);
type VertexVersion = "v1" | "v1beta1";
const DEPLOYMENT_PATH = /^\/(v1|v1beta1)\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/google$/;

function vertexHost(location: string): string {
  if (location === "global") return "aiplatform.googleapis.com";
  if (location === "us" || location === "eu") return `aiplatform.${location}.rep.googleapis.com`;
  return `${location}-aiplatform.googleapis.com`;
}

export function isVertexInteractionsLocation(location: string): boolean {
  return INTERACTIONS_LOCATIONS.has(location);
}

export function vertexBaseUrl(projectId: string, location: string, version: VertexVersion = "v1"): string {
  if (!PROJECT.test(projectId) || !LOCATION.test(location)) return "";
  return `https://${vertexHost(location)}/${version}/projects/${projectId}/locations/${location}/publishers/google`;
}

export function vertexDeployment(baseUrl: string): { projectId: string; location: string; version: VertexVersion } | undefined {
  try {
    const path = DEPLOYMENT_PATH.exec(new URL(baseUrl).pathname);
    if (!path) return undefined;
    const [, rawVersion, projectId, location] = path;
    const version = rawVersion === "v1beta1" ? "v1beta1" : "v1";
    if (vertexBaseUrl(projectId, location, version) !== baseUrl) return undefined;
    return { projectId, location, version };
  } catch {
    return undefined;
  }
}

function requireDeployment(baseUrl: string) {
  const deployment = vertexDeployment(baseUrl);
  if (!deployment) throw new Error(i18n.t("aiConfig.providers.vertex.invalidDeployment"));
  return deployment;
}

const GOOGLE_MODEL_PREFIX = "publishers/google/models/";

function modelIdFromName(name: string): string {
  return name.startsWith(GOOGLE_MODEL_PREFIX) ? name.slice(GOOGLE_MODEL_PREFIX.length) : name;
}

export function vertexInteractionsModelId(name: string): string {
  const id = modelIdFromName(name);
  if (!/^[a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9._-]*)?$/i.test(id)) {
    throw new Error(i18n.t("aiConfig.providers.vertex.invalidModel"));
  }
  return id;
}

export function vertexModelUrl(baseUrl: string, name: string, action: "" | ":generateContent" | ":streamGenerateContent?alt=sse"): string {
  requireDeployment(baseUrl);
  const id = vertexInteractionsModelId(name);
  return `${baseUrl}/models/${id}${action}`;
}

export function vertexInteractionsUrl(baseUrl: string): string {
  const { projectId, location, version } = requireDeployment(baseUrl);
  if (!isVertexInteractionsLocation(location)) {
    throw new Error(i18n.t("aiConfig.providers.vertex.interactionsLocationUnsupported", { location }));
  }
  return `https://${vertexHost(location)}/${version}/projects/${projectId}/locations/${location}/interactions`;
}

export interface VertexCredentialPreview {
  projectId: string | null;
  clientEmail: string;
  maskedKeyId: string | null;
  privateKeyBytes: number;
}

export interface VertexSelection {
  selectionId: string;
  preview: VertexCredentialPreview & { projectId: string };
}

function credentialError(error: unknown): Error {
  const message = String(error);
  const status = /^VERTEX_OAUTH_REFUSED:(\d+)$/.exec(message);
  if (status) return new Error(i18n.t("aiConfig.providers.vertex.oauthRefused", { status: status[1] }));
  if (message === "VERTEX_INVALID_CREDENTIAL") return new Error(i18n.t("aiConfig.providers.vertex.invalidCredential"));
  if (message === "VERTEX_CREDENTIAL_FIELDS") return new Error(i18n.t("aiConfig.providers.vertex.credentialFields"));
  if (message === "VERTEX_CREDENTIAL_TYPE") return new Error(i18n.t("aiConfig.providers.vertex.credentialType"));
  if (message === "VERTEX_CREDENTIAL_JSON") return new Error(i18n.t("aiConfig.providers.vertex.credentialJson"));
  if (message === "VERTEX_MISSING_CREDENTIAL") return new Error(i18n.t("aiConfig.providers.vertex.missingCredential"));
  if (message.startsWith("VERTEX_OAUTH_")) return new Error(i18n.t("aiConfig.providers.vertex.oauthUnavailable"));
  return new Error(i18n.t("aiConfig.providers.vertex.credentialStoreError"));
}

export async function pickVertexCredential(): Promise<VertexSelection | null> {
  try {
    return await invoke("vertex_pick_credential", { filterName: i18n.t("aiConfig.providers.vertex.jsonFile") });
  } catch (error) {
    throw credentialError(error);
  }
}

export async function stageVertexCredential(json: string): Promise<VertexSelection> {
  try {
    return await invoke("vertex_stage_credential", { json });
  } catch (error) {
    throw credentialError(error);
  }
}

export function discardVertexCredential(selectionId: string): Promise<void> {
  return invoke("vertex_discard_credential", { selectionId });
}

export async function saveVertexCredential(providerId: string, selectionId: string): Promise<void> {
  try {
    await invoke("vertex_save_credential", { providerId, selectionId });
  } catch (error) {
    throw credentialError(error);
  }
}

export async function deleteVertexCredential(providerId: string): Promise<void> {
  try {
    await invoke("secret_delete", { providerId });
  } catch (error) {
    throw credentialError(error);
  }
}

export async function savedVertexCredentialPreview(providerId: string): Promise<VertexCredentialPreview | null> {
  try {
    return await invoke("vertex_credential_preview", { providerId });
  } catch (error) {
    throw credentialError(error);
  }
}

export async function vertexAuthHeaders(
  providerId: string,
  purpose: PrivacyPurpose,
  signal?: AbortSignal,
  selectionId?: string,
): Promise<Record<string, string>> {
  signal?.throwIfAborted();
  const lease = await privacyLease(TOKEN_URL, purpose, signal);
  try {
    const token = await invoke<string>("vertex_access_token", { providerId, selectionId });
    (lease?.signal ?? signal)?.throwIfAborted();
    return { Authorization: `Bearer ${token}` };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw credentialError(error);
  } finally {
    lease?.release();
  }
}

interface CatalogPage {
  publisherModels?: { name?: string; displayName?: string }[];
  nextPageToken?: string;
}

function catalogGeminiId(name: string | undefined): string | undefined {
  if (!name?.startsWith(GOOGLE_MODEL_PREFIX)) return undefined;
  const id = modelIdFromName(name);
  // The catalog also includes tuning, embeddings, and other modalities.
  if (!/^gemini-[a-z0-9._-]+$/.test(id) || /(?:^|-)(?:embedding|embed|image|tts|audio|live|robotics|transcribe|computer-use)(?:-|$)/.test(id)) {
    return undefined;
  }
  return id;
}

export async function fetchVertexModels(
  providerId: string,
  baseUrl: string,
  options?: { selectionId?: string; testOnly?: boolean },
): Promise<{ id: string; name: string }[]> {
  const { projectId } = requireDeployment(baseUrl);
  const headers = {
    ...await vertexAuthHeaders(providerId, "probe", undefined, options?.selectionId),
    "x-goog-user-project": projectId,
  };
  const url = new URL(CATALOG_URL);
  url.searchParams.set("pageSize", options?.testOnly ? "1" : "100");
  const models = new Map<string, { id: string; name: string }>();
  const pageTokens = new Set<string>();
  for (;;) {
    const response = await fetch(url, { headers, redirect: "manual" }, "probe");
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(i18n.t("aiConfig.providers.vertex.catalogFailed", { status: response.status }));
    }
    const page: CatalogPage = await response.json();
    if (options?.testOnly) return [];
    for (const model of page.publisherModels ?? []) {
      const id = catalogGeminiId(model.name);
      if (id && !models.has(id)) models.set(id, { id, name: model.displayName || id });
    }
    const next = page.nextPageToken;
    if (!next) return [...models.values()];
    if (pageTokens.has(next)) throw new Error(i18n.t("aiConfig.providers.vertex.catalogPagination"));
    pageTokens.add(next);
    url.searchParams.set("pageToken", next);
  }
}
