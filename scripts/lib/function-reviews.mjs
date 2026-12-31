const fields = ["responsibility", "decision", "verification"];

/** Keep review text for an edited implementation, but never silently sign
 * off on changed code. Match unchanged anonymous siblings before considering
 * ordinal labels, since inserting a sibling shifts every later ordinal. */
export function refreshReviews(current, reviews) {
  const remaining = new Set(Object.keys(reviews));
  const matches = new Map();
  const group = key => key.replace(/#\d+$/, "");
  for (const [key, row] of current) {
    const candidates = [...remaining].filter(other =>
      group(other) === group(key) && reviews[other].digest === row.digest);
    const existing = candidates.includes(key) ? key : candidates[0];
    if (existing) {
      remaining.delete(existing);
      matches.set(key, existing);
    }
  }
  const result = {};
  for (const [key, { lines, digest }] of current) {
    const existing = matches.get(key) ?? (remaining.has(key) ? key : undefined);
    const text = existing ? reviews[existing] : { responsibility: "", decision: "", verification: "" };
    result[key] = { ...text, lines, digest };
    if (existing && text.digest !== digest) result[key].needsReview = true;
  }
  return result;
}

export function reviewErrors(current, reviews, baseline) {
  const problems = [];
  const seen = new Map();
  for (const [key, row] of current) {
    const review = reviews[key];
    if (!review) {
      problems.push(key + " missing review");
      continue;
    }
    if (review.lines !== row.lines || review.digest !== row.digest || review.needsReview) {
      problems.push(key + " changed, review the function again");
    }
    if (fields.some(field => typeof review[field] !== "string" || !review[field].trim())) {
      problems.push(key + " missing responsibility, decision or verification");
    } else {
      const note = JSON.stringify(fields.map(field => review[field].trim()));
      if (seen.has(note)) problems.push(key + " duplicates review for " + seen.get(note));
      seen.set(note, key);
    }
    if (review.previous !== undefined && (typeof review.previous !== "string" || !review.previous.trim()
      || (baseline && !baseline.has(review.previous)))) problems.push(key + " invalid baseline reference");
  }
  for (const key of Object.keys(reviews)) {
    if (!current.has(key)) problems.push(key + " retired or renamed");
  }
  return problems;
}
