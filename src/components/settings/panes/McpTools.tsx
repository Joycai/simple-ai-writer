import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Copy, Search } from "lucide-react";
import { isObject } from "../../../lib/mcp/config";
import type { McpTool } from "../../../lib/mcp/client";
import styles from "./McpManagement.module.css";

export function McpTools({
  tools,
  fetchedAt,
  protocolVersion,
  loading,
  stale,
  persisted,
  onStop,
}: {
  tools: McpTool[];
  fetchedAt?: string;
  protocolVersion?: string;
  loading?: boolean;
  stale?: boolean;
  persisted?: boolean;
  onStop?: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [openTools, setOpenTools] = useState<Set<string>>(() =>
    tools[0] ? new Set([tools[0].name]) : new Set(),
  );
  const [copiedKey, setCopiedKey] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const copy = async (value: string, key: string) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setCopyStatus(t("mcp.manage.copied"));
    } catch {
      setCopiedKey("");
      setCopyStatus(t("mcp.manage.copyFailed"));
    }
    timerRef.current = setTimeout(() => {
      setCopiedKey("");
      setCopyStatus("");
    }, 1500);
  };

  const trimmed = query.trim().toLowerCase();
  const filtered = tools.filter((tool) =>
    `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(trimmed),
  );

  const metaText = fetchedAt
    ? protocolVersion
      ? t("mcp.manage.toolsCachedMeta", { date: fetchedAt, version: protocolVersion })
      : t("mcp.manage.toolsCachedMetaNoVer", { date: fetchedAt })
    : "";

  return (
    <>
      <div className={styles.toolsBar}>
        <div className={styles.toolsSearch}>
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label={t("mcp.manage.searchTools")}
            placeholder={t("mcp.manage.searchTools")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {(metaText || loading) && (
          <div className={styles.toolsMeta}>
            {loading ? (
              <>
                <span className={styles.spinner} aria-hidden="true" />
                <span>{t("mcp.manage.refreshing")}</span>
                {onStop && (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
                    onClick={onStop}
                  >
                    {t("mcp.stop")}
                  </button>
                )}
              </>
            ) : (
              <span>{metaText}</span>
            )}
          </div>
        )}
      </div>

      {!loading && stale && fetchedAt && (
        <p className={styles.toolsHintRow}>{t("mcp.manage.stale", { date: fetchedAt })}</p>
      )}
      {persisted === false && (
        <p className={styles.toolsHintRow} role="status">
          {t("mcp.manage.notPersisted")}
        </p>
      )}

      {!filtered.length ? (
        <div className={`${styles.emptyState} ${styles.emptyStateCompact}`}>
          <p>{t(tools.length ? "mcp.manage.noMatches" : "mcp.manage.noTools")}</p>
        </div>
      ) : (
        <div className={styles.toolList}>
          {filtered.map((tool) => {
            const props = isObject(tool.inputSchema.properties)
              ? Object.entries(tool.inputSchema.properties)
              : [];
            const req = new Set(
              Array.isArray(tool.inputSchema.required)
                ? tool.inputSchema.required.filter((r): r is string => typeof r === "string")
                : [],
            );
            const nameCopyKey = `name:${tool.name}`;
            const schemaCopyKey = `schema:${tool.name}`;

            return (
              <details
                className={styles.toolItem}
                key={tool.name}
                open={openTools.has(tool.name)}
                onToggle={(e) => {
                  const isOpen = e.currentTarget.open;
                  setOpenTools((prev) => {
                    if (prev.has(tool.name) === isOpen) return prev;
                    const next = new Set(prev);
                    if (isOpen) next.add(tool.name);
                    else next.delete(tool.name);
                    return next;
                  });
                }}
              >
                <summary>
                  <span className={styles.toolChev} aria-hidden="true">
                    <ChevronRight size={13} />
                  </span>
                  <div className={styles.toolHeadMain}>
                    <div className={styles.toolNameLine}>
                      <span className={styles.toolName}>{tool.name}</span>
                    </div>
                    {tool.description && (
                      <p className={styles.toolSummary}>{tool.description}</p>
                    )}
                  </div>
                  <span className={styles.toolParamCount}>
                    {t("mcp.manage.paramCount", { count: props.length })}
                  </span>
                </summary>

                <div className={styles.toolBody}>
                  <div className={styles.toolActions}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
                      onClick={() => void copy(tool.name, nameCopyKey)}
                    >
                      <Copy size={12} aria-hidden="true" />
                      {copiedKey === nameCopyKey
                        ? t("mcp.manage.copied")
                        : t("mcp.manage.copyName")}
                    </button>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
                      onClick={() =>
                        void copy(JSON.stringify(tool.inputSchema, null, 2), schemaCopyKey)
                      }
                    >
                      <Copy size={12} aria-hidden="true" />
                      {copiedKey === schemaCopyKey
                        ? t("mcp.manage.copied")
                        : t("mcp.manage.copySchema")}
                    </button>
                  </div>

                  {props.length > 0 ? (
                    <div className={styles.tableScroll}>
                      <table className={styles.paramTable}>
                        <thead>
                          <tr>
                            <th>{t("mcp.manage.parameter")}</th>
                            <th>{t("mcp.manage.type")}</th>
                            <th>{t("mcp.manage.description")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {props.map(([paramName, value]) => {
                            const hasNested =
                              isObject(value) &&
                              (value.enum !== undefined ||
                                value.default !== undefined ||
                                value.properties !== undefined ||
                                value.items !== undefined ||
                                value.oneOf !== undefined ||
                                value.$ref !== undefined);
                            return (
                              <tr key={paramName}>
                                <td>
                                  {paramName}
                                  {req.has(paramName) && (
                                    <span className={styles.reqMark}>
                                      {t("mcp.manage.required")}
                                    </span>
                                  )}
                                </td>
                                <td>
                                  <span className={styles.typePill}>
                                    {isObject(value) && typeof value.type === "string"
                                      ? value.type
                                      : t("mcp.manage.complex")}
                                  </span>
                                </td>
                                <td>
                                  {isObject(value) && typeof value.description === "string"
                                    ? value.description
                                    : "—"}
                                  {hasNested && (
                                    <details className={styles.constraintFold}>
                                      <summary>{t("mcp.manage.constraints")}</summary>
                                      <pre>{JSON.stringify(value, null, 2)}</pre>
                                    </details>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className={styles.fieldHint}>{t("mcp.manage.noParamsHint")}</p>
                  )}

                  <details className={styles.rawSchema}>
                    <summary>{t("mcp.manage.rawSchema")}</summary>
                    <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
                  </details>
                </div>
              </details>
            );
          })}
        </div>
      )}

      {copyStatus && !copiedKey && (
        <p className={styles.formError} role="status">
          {copyStatus}
        </p>
      )}
    </>
  );
}
