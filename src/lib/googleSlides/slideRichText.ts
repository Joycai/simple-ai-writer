// ─── Rich Text & Bullet Parsing ──────────────────────────────────────────────

type BulletPreset = "BULLET_DISC_CIRCLE_SQUARE" | "NUMBERED_DIGIT_ALPHA_ROMAN";

interface TextRangeSpan {
  start: number;
  end: number;
}

interface BulletRun {
  start: number;
  end: number;
  preset: BulletPreset;
}

interface ParsedRichText {
  text: string;
  boldRanges: TextRangeSpan[];
  bulletRuns: BulletRun[];
}

function stripInlineBold(line: string, offset: number): { clean: string; bolds: TextRangeSpan[] } {
  const bolds: TextRangeSpan[] = [];
  let clean = "";
  let cursor = 0;
  const re = /\*\*([^*\n]+?)\*\*/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    if (match.index > cursor) {
      clean += line.slice(cursor, match.index);
    }
    const start = offset + clean.length;
    clean += match[1];
    const end = offset + clean.length;
    if (end > start) {
      bolds.push({ start, end });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < line.length) {
    clean += line.slice(cursor);
  }
  return { clean, bolds };
}

export function parseRichText(rawInput: string, enableBullets = true): ParsedRichText {
  const normalized = rawInput.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return { text: "", boldRanges: [], bulletRuns: [] };
  }

  const lines = normalized.split("\n");
  const outLines: string[] = [];
  const boldRanges: TextRangeSpan[] = [];
  const bulletRuns: BulletRun[] = [];

  let offset = 0;
  let activeRun: BulletRun | null = null;

  const closeRun = () => {
    if (activeRun && activeRun.end > activeRun.start) {
      bulletRuns.push(activeRun);
    }
    activeRun = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let preset: BulletPreset | null = null;
    let bodyLine = line;

    if (enableBullets) {
      const unordered = /^\s*(?:[-*•])\s+(.+)$/.exec(line);
      const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
      if (unordered) {
        preset = "BULLET_DISC_CIRCLE_SQUARE";
        bodyLine = unordered[1];
      } else if (ordered) {
        preset = "NUMBERED_DIGIT_ALPHA_ROMAN";
        bodyLine = ordered[1];
      }
    }

    const { clean, bolds } = stripInlineBold(bodyLine, offset);
    boldRanges.push(...bolds);
    outLines.push(clean);

    const lineStart = offset;
    const lineEnd = offset + clean.length;
    if (preset && clean.length > 0) {
      if (activeRun && activeRun.preset === preset) {
        activeRun.end = lineEnd;
      } else {
        closeRun();
        activeRun = { start: lineStart, end: lineEnd, preset };
      }
    } else {
      closeRun();
    }

    offset = lineEnd + (i < lines.length - 1 ? 1 : 0);
  }
  closeRun();

  return {
    text: outLines.join("\n"),
    boldRanges,
    bulletRuns,
  };
}
