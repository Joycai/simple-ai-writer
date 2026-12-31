import { googleSlidesEditUrl } from "./bindings";

interface ParsedSlideElement {
  objectId: string;
  kind: "title" | "subtitle" | "body" | "shape" | "table";
  text: string;
  placeholderType?: string;
}

interface ParsedSlide {
  slideNumber: number;
  objectId: string;
  elements: ParsedSlideElement[];
  speakerNotes: string;
}

export interface ParsedPresentation {
  presentationId: string;
  title: string;
  revisionId: string;
  editUrl: string;
  slides: ParsedSlide[];
}

export interface SlideElementUpdate {
  slideNumber: number;
  elementId: string;
  originalText: string;
  newText: string;
}

interface RawTextElement {
  textRun?: { content?: string };
}

interface RawPageElement {
  objectId?: string;
  shape?: {
    placeholder?: { type?: string };
    text?: { textElements?: RawTextElement[] };
  };
  table?: {
    tableRows?: {
      tableCells?: { text?: { textElements?: RawTextElement[] } }[];
    }[];
  };
}

interface RawSlide {
  objectId?: string;
  pageElements?: RawPageElement[];
  slideProperties?: {
    notesPage?: {
      notesProperties?: { speakerNotesObjectId?: string };
      pageElements?: RawPageElement[];
    };
  };
}

export interface RawPresentation {
  presentationId?: string;
  title?: string;
  revisionId?: string;
  slides?: RawSlide[];
}

function extractTextRuns(elements: RawTextElement[] | undefined): string {
  if (!elements?.length) return "";
  const raw = elements.map((el) => el.textRun?.content ?? "").join("");
  return raw.replace(/\r?\n$/, "");
}

function classifyElementKind(
  placeholderType?: string,
  objectId = "",
): ParsedSlideElement["kind"] {
  switch (placeholderType) {
    case "TITLE":
    case "CENTERED_TITLE":
      return "title";
    case "SUBTITLE":
      return "subtitle";
    case "BODY":
      return "body";
    default:
      if (objectId.startsWith("saw_title_")) return "title";
      if (objectId.startsWith("saw_sub_")) return "subtitle";
      if (objectId.startsWith("saw_body_")) return "body";
      return "shape";
  }
}

export function parsePresentation(raw: RawPresentation): ParsedPresentation {
  const presentationId = raw.presentationId ?? "";
  const slides: ParsedSlide[] = (raw.slides ?? []).map((slide, idx) => {
    const elements: ParsedSlideElement[] = [];
    for (const pe of slide.pageElements ?? []) {
      const objectId = pe.objectId ?? "";
      if (!objectId) continue;
      if (pe.shape) {
        const placeholderType = pe.shape.placeholder?.type;
        const text = extractTextRuns(pe.shape.text?.textElements);
        if (objectId.startsWith("saw_deco_") && !text.trim()) {
          continue;
        }
        elements.push({
          objectId,
          kind: classifyElementKind(placeholderType, objectId),
          text,
          ...(placeholderType ? { placeholderType } : {}),
        });
      } else if (pe.table) {
        const rows = (pe.table.tableRows ?? [])
          .map((row) =>
            (row.tableCells ?? [])
              .map((cell) => extractTextRuns(cell.text?.textElements).replace(/\n+/g, " "))
              .join(" | "),
          )
          .filter(Boolean);
        elements.push({
          objectId,
          kind: "table",
          text: rows.join("\n"),
        });
      }
    }

    let speakerNotes = "";
    const notesPage = slide.slideProperties?.notesPage;
    if (notesPage) {
      const notesId = notesPage.notesProperties?.speakerNotesObjectId;
      const notesShape = (notesPage.pageElements ?? []).find((el) =>
        notesId ? el.objectId === notesId : el.shape?.placeholder?.type === "BODY",
      );
      speakerNotes = extractTextRuns(notesShape?.shape?.text?.textElements);
    }

    return {
      slideNumber: idx + 1,
      objectId: slide.objectId ?? `slide-${idx + 1}`,
      elements,
      speakerNotes,
    };
  });

  return {
    presentationId,
    title: raw.title || "Untitled presentation",
    revisionId: raw.revisionId ?? "",
    editUrl: googleSlidesEditUrl(presentationId),
    slides,
  };
}
