/** Composer syntax only; execution still belongs to the approved agent runtime. */
export function parseSlash(text: string): { command: string; request: string } | null {
  const match = /^\/([^\s]*)\s*([\s\S]*)$/.exec(text);
  // File paths and literal slash-prefixed prose remain ordinary messages.
  return match && !match[1].includes("/") ? { command: match[1], request: match[2].trim() } : null;
}
export const isSettingsRequest = (text: string): boolean => {
  const parsed = parseSlash(text);
  return parsed?.command === "settings" && !!parsed.request;
};
export const isWorkspaceInitRequest = (text: string): boolean => parseSlash(text)?.command === "init";

/** Replace only the command token; preserve the author’s request verbatim. */
export function insertSlashCommand(draft: string, command: string): string {
  const tail = /^\/[^\s]*(\s[\s\S]*)$/.exec(draft)?.[1];
  return `/${command}${tail ?? " "}`;
}
export function mcpCommand(server: string, tool: string): string {
  return `${encodeURIComponent(server)}:${encodeURIComponent(tool)}`;
}
export function mcpTarget(command: string): { server: string; tool: string } | null {
  const parts = command.split(":");
  if (parts.length !== 2 || !parts.every(Boolean)) return null;
  try { return { server: decodeURIComponent(parts[0]), tool: decodeURIComponent(parts[1]) }; }
  catch { return null; }
}
export function commandRequest(command: string, request: string): string {
  if (command === "imageGen") return `Use the built-in generate_image tool through the imagegen subagent for this request. Ask for any missing destination or details and retain the normal approval flow.\n\n${request}`;
  if (command === "slides") {
    return `Use the built-in Google Slides tools (google_slides_read, google_slides_create, google_slides_edit) for this request — do NOT use local export_pptx and do NOT only reply with a plain markdown outline. When creating a new presentation, choose an appropriate visual theme and varied structured layouts (title, section, bullets, two_column, cards, metrics, table, quote). When editing an existing presentation, call google_slides_read first to inspect slide numbers and element_ids. Retain the normal approval flow and ask for any missing details.\n\n${request}`;
  }
  const target = mcpTarget(command);
  if (!target) return request;
  return `Use the MCP tool selected by the author: ${JSON.stringify(target)}. Discover its current schema using discover_mcp_tools, prepare arguments from the request below, and call it through call_mcp_tool with the normal approval flow. Ask for missing required information; do not substitute another tool.\n\n${request}`;
}
