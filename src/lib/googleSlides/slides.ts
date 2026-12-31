/**
 * Google Slides v1 presentation reading, themed multi-layout creation, and
 * targeted `batchUpdate` with optimistic concurrency (`writeControl.requiredRevisionId`).
 */
import { isGoogleSlidesEnabled } from "./flag";
import { GoogleSlidesError, isGoogleSlidesError } from "./errors";
import { readGoogleSlidesAccount, GOOGLE_SLIDES_API_BASE } from "./config";
import {
  type ParsedPresentation, type RawPresentation, parsePresentation, type SlideElementUpdate,
} from "./presentationModel";
import {
  googleSlidesEditUrl, type ProjectDbLike, getCreationRecord, markCreationPopulated,
  upsertCreationRecord,
} from "./bindings";
import { googleApiFetch } from "./oauth";
import type { SlideDraftSpec, GoogleSlidesThemeId } from "./themes";
import { getDb } from "../project";
import { buildCreateDeckRequests } from "./deckRequests";

export { type ParsedPresentation, parsePresentation } from "./presentationModel";
export { buildCreateDeckRequests } from "./deckRequests";

function assertEnabledAndAuthorized() {
  if (!isGoogleSlidesEnabled()) {
    throw new GoogleSlidesError("beta_disabled", "Google Slides lab integration is disabled.");
  }
  const account = readGoogleSlidesAccount();
  if (!account) {
    throw new GoogleSlidesError("not_authorized", "Google account is not connected.");
  }
  return account;
}

/** Fetch and parse a Google Slides presentation along with its current `revisionId`. */
export async function getPresentation(
  presentationId: string,
  signal?: AbortSignal,
): Promise<ParsedPresentation> {
  assertEnabledAndAuthorized();
  const editUrl = googleSlidesEditUrl(presentationId);
  const url = `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(presentationId)}`;
  const res = await googleApiFetch(
    url,
    { method: "GET", signal },
    { editUrl, presentationId },
  );
  const raw = (await res.json()) as RawPresentation;
  return parsePresentation(raw);
}

function isBlankStarterPresentation(deck: ParsedPresentation): boolean {
  if (deck.slides.length > 1) return false;
  return deck.slides.every((s) => s.elements.every((el) => !el.text.trim()));
}

interface CreatePresentationResult {
  presentationId: string;
  editUrl: string;
  title: string;
  slides: number;
  revisionId: string;
  reusedPresentation: boolean;
}

async function writeSpeakerNotes(params: {
  presentationId: string;
  editUrl: string;
  slides: readonly SlideDraftSpec[];
  suffix: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const slideNotes = params.slides
    .map((s, idx) => ({
      slideObjectId: `saw_s_${idx}_${params.suffix}`,
      notes: s.notes?.trim() ?? "",
    }))
    .filter((entry) => entry.notes.length > 0);
  if (!slideNotes.length) return undefined;

  const url = `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(params.presentationId)}?fields=slides(objectId,slideProperties/notesPage/notesProperties/speakerNotesObjectId)`;
  const res = await googleApiFetch(
    url,
    { method: "GET", signal: params.signal },
    { editUrl: params.editUrl, presentationId: params.presentationId },
  );
  const raw = (await res.json()) as RawPresentation;
  const notesMap = new Map<string, string>();
  for (const s of raw.slides ?? []) {
    const sid = s.objectId;
    const notesObjId = s.slideProperties?.notesPage?.notesProperties?.speakerNotesObjectId;
    if (sid && notesObjId) {
      notesMap.set(sid, notesObjId);
    }
  }

  const requests: Record<string, unknown>[] = [];
  for (const entry of slideNotes) {
    const notesObjId = notesMap.get(entry.slideObjectId);
    if (!notesObjId) continue;
    requests.push({
      insertText: {
        objectId: notesObjId,
        insertionIndex: 0,
        text: entry.notes,
      },
    });
  }
  if (!requests.length) return undefined;

  const notesRes = await googleApiFetch(
    `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(params.presentationId)}:batchUpdate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requests }),
      signal: params.signal,
    },
    { editUrl: params.editUrl, presentationId: params.presentationId },
  );
  const notesData = (await notesRes.json()) as {
    writeControl?: { requiredRevisionId?: string };
  };
  return notesData.writeControl?.requiredRevisionId;
}

/**
 * Create a new Google Slides presentation and populate its styled slides.
 *
 * Persists the created `presentationId` immediately after `presentations.create`
 * succeeds so a failed/interrupted slide-population step retains the ID and a
 * retry reuses the same cloud deck instead of spawning duplicates.
 */
export async function createPresentationWithSlides(params: {
  projectPath: string;
  title: string;
  theme?: GoogleSlidesThemeId;
  slides: readonly SlideDraftSpec[];
  requestKey: string;
  existingPresentationId?: string;
  db?: ProjectDbLike;
  signal?: AbortSignal;
}): Promise<CreatePresentationResult> {
  const account = assertEnabledAndAuthorized();
  if (!params.slides.length) {
    throw new Error("At least one slide is required to create a presentation.");
  }
  const db = params.db ?? (await getDb(params.projectPath));

  let presentationId = params.existingPresentationId?.trim() || "";
  let editUrl = presentationId ? googleSlidesEditUrl(presentationId) : "";
  let starterSlideId: string | undefined;
  let reusedPresentation = false;

  if (!presentationId) {
    const prev = await getCreationRecord(db, params.requestKey);
    if (prev && !prev.populated && prev.accountId === account.accountId) {
      presentationId = prev.presentationId;
      editUrl = prev.editUrl;
    }
  }

  if (presentationId) {
    try {
      const existing = await getPresentation(presentationId, params.signal);
      if (isBlankStarterPresentation(existing)) {
        starterSlideId = existing.slides[0]?.objectId;
        editUrl = existing.editUrl;
        reusedPresentation = true;
      } else {
        await markCreationPopulated(db, params.requestKey);
        return {
          presentationId: existing.presentationId,
          editUrl: existing.editUrl,
          title: existing.title,
          slides: existing.slides.length,
          revisionId: existing.revisionId,
          reusedPresentation: true,
        };
      }
    } catch (err) {
      if (isGoogleSlidesError(err, "remote_not_found") && !params.existingPresentationId) {
        presentationId = "";
      } else {
        throw err;
      }
    }
  }

  if (!presentationId) {
    const createRes = await googleApiFetch(`${GOOGLE_SLIDES_API_BASE}/presentations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: params.title }),
      signal: params.signal,
    });
    const created = (await createRes.json()) as RawPresentation;
    if (!created.presentationId) {
      throw new GoogleSlidesError("api_error", "Google Slides did not return a presentation ID.");
    }
    presentationId = created.presentationId;
    editUrl = googleSlidesEditUrl(presentationId);
    starterSlideId = created.slides?.[0]?.objectId;

    const now = Date.now();
    await upsertCreationRecord(db, {
      requestKey: params.requestKey,
      presentationId,
      editUrl,
      accountId: account.accountId,
      title: params.title,
      populated: false,
      createdAt: now,
      updatedAt: now,
    });

    if (!starterSlideId) {
      const fetched = await getPresentation(presentationId, params.signal);
      starterSlideId = fetched.slides[0]?.objectId;
    }
  }

  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const requests = buildCreateDeckRequests(params.slides, starterSlideId, suffix, params.theme);

  try {
    const batchRes = await googleApiFetch(
      `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(presentationId)}:batchUpdate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requests }),
        signal: params.signal,
      },
      { editUrl, presentationId },
    );
    const batchData = (await batchRes.json()) as {
      presentationId?: string;
      writeControl?: { requiredRevisionId?: string };
    };
    const finalPresentationId = batchData.presentationId || presentationId;
    await markCreationPopulated(db, params.requestKey);
    let notesRevisionId: string | undefined;
    try {
      notesRevisionId = await writeSpeakerNotes({
        presentationId: finalPresentationId,
        editUrl,
        slides: params.slides,
        suffix,
        signal: params.signal,
      });
    } catch {
      // Slide population succeeded and is marked populated; keep deck usable even if optional speaker notes fail.
    }
    return {
      presentationId: finalPresentationId,
      editUrl,
      title: params.title,
      slides: params.slides.length,
      revisionId: notesRevisionId || batchData.writeControl?.requiredRevisionId || "",
      reusedPresentation,
    };
  } catch (err) {
    if (err instanceof GoogleSlidesError) {
      throw new GoogleSlidesError(
        err.code,
        `${err.message} (Created presentation ID: ${presentationId})`,
        {
          status: err.status,
          editUrl,
          presentationId,
          cause: err,
        },
      );
    }
    throw new GoogleSlidesError(
      "api_error",
      `Failed to populate slides after creating presentation ${presentationId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { editUrl, presentationId, cause: err },
    );
  }
}

interface UpdateSlideElementsResult {
  presentationId: string;
  editUrl: string;
  revisionId: string;
  updatedCount: number;
}

/**
 * Apply targeted text updates to a Google Slides presentation using
 * `writeControl.requiredRevisionId` so concurrent browser edits are detected.
 */
export async function updateSlideElements(params: {
  presentationId: string;
  requiredRevisionId: string;
  updates: readonly SlideElementUpdate[];
  signal?: AbortSignal;
}): Promise<UpdateSlideElementsResult> {
  assertEnabledAndAuthorized();
  if (!params.updates.length) {
    throw new Error("At least one slide element update is required.");
  }

  const editUrl = googleSlidesEditUrl(params.presentationId);
  const requests: Record<string, unknown>[] = [];
  for (const u of params.updates) {
    if (u.originalText.length > 0) {
      requests.push({
        deleteText: {
          objectId: u.elementId,
          textRange: { type: "ALL" },
        },
      });
    }
    if (u.newText.length > 0) {
      requests.push({
        insertText: {
          objectId: u.elementId,
          insertionIndex: 0,
          text: u.newText,
        },
      });
    }
  }

  const res = await googleApiFetch(
    `${GOOGLE_SLIDES_API_BASE}/presentations/${encodeURIComponent(params.presentationId)}:batchUpdate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests,
        writeControl: { requiredRevisionId: params.requiredRevisionId },
      }),
      signal: params.signal,
    },
    { editUrl, presentationId: params.presentationId },
  );
  const data = (await res.json()) as {
    presentationId?: string;
    writeControl?: { requiredRevisionId?: string };
  };
  return {
    presentationId: data.presentationId || params.presentationId,
    editUrl,
    revisionId: data.writeControl?.requiredRevisionId ?? "",
    updatedCount: params.updates.length,
  };
}
