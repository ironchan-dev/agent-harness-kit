#!/usr/bin/env node
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, "..");

const APP_URI = "ui://decisions/app.html";
const DEFAULT_HTML_PATH = path.join(APP_ROOT, "dist", "app.html");
const PARENT_HUB_SCRIPT = path.resolve(APP_ROOT, "..", "decision_hub.py");
const MOCK_HUB_SCRIPT = path.join(APP_ROOT, "mock_decision_hub.py");
const DEFAULT_PYTHON_BIN = fsSync.existsSync("/usr/bin/python3")
  ? "/usr/bin/python3"
  : "python3";

function getHtmlPath() {
  return process.env.DECISION_APP_HTML || DEFAULT_HTML_PATH;
}

function getHubScript() {
  if (process.env.GEMSOON_DECISION_HUB_SCRIPT) {
    return process.env.GEMSOON_DECISION_HUB_SCRIPT;
  }
  return fsSync.existsSync(PARENT_HUB_SCRIPT)
    ? PARENT_HUB_SCRIPT
    : MOCK_HUB_SCRIPT;
}

function getPythonBin() {
  return process.env.GEMSOON_PYTHON_BIN || DEFAULT_PYTHON_BIN;
}

function parseJsonOutput(stdout, stderr) {
  const trimmed = (stdout || "").trim();
  if (!trimmed) {
    throw new Error(
      `decision_hub.py returned empty output.${stderr ? ` stderr: ${stderr.trim()}` : ""}`,
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // Fall through to descriptive error below
      }
    }
    throw new Error(
      `Invalid JSON from decision_hub.py: ${trimmed.slice(0, 300)}`,
    );
  }
}

async function runDecisionHub(cliArgs) {
  const pythonBin = getPythonBin();
  const hubScript = getHubScript();
  const repoRoot = path.resolve(path.dirname(hubScript), "..");
  const existingPyPath = process.env.PYTHONPATH || "";
  const pyPathParts = existingPyPath.split(path.delimiter).filter(Boolean);
  if (!pyPathParts.includes(repoRoot)) {
    pyPathParts.unshift(repoRoot);
  }
  const childEnv = {
    ...process.env,
    PYTHONPATH: pyPathParts.join(path.delimiter),
  };
  try {
    const { stdout, stderr } = await execFileAsync(
      pythonBin,
      [hubScript, ...cliArgs],
      {
        timeout: 25_000,
        maxBuffer: 4 * 1024 * 1024,
        env: childEnv,
      },
    );
    const parsed = parseJsonOutput(stdout, stderr);
    if (parsed && parsed.ok === false) {
      throw new Error(parsed.error || "decision_hub.py reported ok=false");
    }
    return parsed;
  } catch (err) {
    if (err && typeof err === "object" && "stdout" in err) {
      const stdout = String(err.stdout || "").trim();
      const stderr = String(err.stderr || "").trim();
      if (stdout) {
        try {
          const parsedErr = parseJsonOutput(stdout, stderr);
          if (parsedErr?.error) {
            throw new Error(String(parsedErr.error));
          }
        } catch (nested) {
          if (nested instanceof Error && nested.message !== err.message) {
            throw nested;
          }
        }
      }
      const detail = stderr || err.message || "Unknown subprocess error";
      throw new Error(`decision_hub.py failed: ${detail}`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

function normalizeHubPayload(payload, extras = {}) {
  const pending = Array.isArray(payload?.pending) ? payload.pending : [];
  const autoResolved = Array.isArray(payload?.auto_resolved)
    ? payload.auto_resolved
    : [];
  const resolved = Array.isArray(payload?.resolved) ? payload.resolved : [];
  const dismissed = Array.isArray(payload?.dismissed) ? payload.dismissed : [];
  const counts = payload?.counts ?? {
    pending: pending.length,
    auto_resolved: autoResolved.length,
    resolved: resolved.length,
    dismissed: dismissed.length,
  };
  return {
    ok: payload?.ok !== false,
    updated_at: payload?.updated_at ?? new Date().toISOString(),
    ...(payload?.last_scanned_at
      ? { last_scanned_at: payload.last_scanned_at }
      : {}),
    pending,
    auto_resolved: autoResolved,
    resolved,
    dismissed,
    counts: {
      pending: counts.pending ?? pending.length,
      auto_resolved: counts.auto_resolved ?? autoResolved.length,
      resolved: counts.resolved ?? resolved.length,
      dismissed: counts.dismissed ?? dismissed.length,
      total:
        counts.total ??
        pending.length + autoResolved.length + resolved.length + dismissed.length,
    },
    ...(Array.isArray(payload?.newly_auto_resolved)
      ? { newly_auto_resolved: payload.newly_auto_resolved }
      : {}),
    ...(Array.isArray(payload?.inbox_written)
      ? { inbox_written: payload.inbox_written }
      : {}),
    ...(Array.isArray(payload?.closed_sessions)
      ? { closed_sessions: payload.closed_sessions }
      : {}),
    ...extras,
  };
}

function hasFullPayloadShape(payload) {
  return (
    payload &&
    typeof payload === "object" &&
    Array.isArray(payload.pending) &&
    payload.counts &&
    typeof payload.counts === "object"
  );
}

function formatSummaryText(payload, filter = {}) {
  const { counts, pending, auto_resolved: autoResolved, resolved, dismissed } =
    payload;
  const lines = [
    `Gemsoon 의사결정 허브 — 보류 ${counts.pending}건 · 자동해결 ${counts.auto_resolved}건 · 완료 ${counts.resolved}건 · 제외 ${counts.dismissed}건`,
  ];

  const targetId = filter.decision_id;
  if (targetId) {
    const allItems = [...pending, ...autoResolved, ...resolved, ...dismissed];
    const target = allItems.find((item) => item?.id === targetId);
    if (target) {
      lines.push(
        `포커스 대상 [${target.id}] (${target.status}): ${target.title}`,
      );
    } else {
      lines.push(`포커스 대상 [${targetId}] 항목을 찾지 못했습니다.`);
    }
  }

  const showStatus = filter.status || "all";
  if ((showStatus === "all" || showStatus === "pending") && pending.length > 0) {
    lines.push("보류 중:");
    for (const item of pending) {
      const domain = item.domain ? `[${item.domain}] ` : "";
      const task = item.linked_task_id ? ` (${item.linked_task_id})` : "";
      lines.push(`- ${item.id}: ${domain}${item.title}${task}`);
    }
  } else if (showStatus === "pending" && pending.length === 0) {
    lines.push("보류 중인 의사결정이 없습니다.");
  }

  if (showStatus === "auto_resolved" && autoResolved.length > 0) {
    lines.push("자동 해결:");
    for (const item of autoResolved.slice(0, 5)) {
      lines.push(`- ${item.id}: ${item.title}`);
    }
  }

  if (showStatus === "resolved" && resolved.length > 0) {
    lines.push("해결 완료:");
    for (const item of resolved.slice(0, 5)) {
      lines.push(`- ${item.id}: ${item.title}`);
    }
  }

  return lines.join("\n");
}

function toolErrorResult(message) {
  return {
    isError: true,
    content: [{ type: "text", text: `오류: ${message}` }],
    structuredContent: {
      ok: false,
      error: message,
    },
  };
}

async function fetchFullPayload(args = {}) {
  const raw = await runDecisionHub(["--sync", "--scan", "--json"]);
  const activeFilter =
    args?.status || args?.decision_id
      ? {
          status: args?.status || "all",
          decision_id: args?.decision_id || null,
        }
      : undefined;
  return normalizeHubPayload(
    raw,
    activeFilter ? { activeFilter } : {},
  );
}

export function createServer() {
  const server = new McpServer(
    {
      name: "gemsoon-decision-app",
      version: "1.0.0",
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    },
  );

  registerAppResource(
    server,
    "Gemsoon Decision Hub UI",
    APP_URI,
    {
      title: "Gemsoon Decision Hub",
      description:
        "Interactive inline chat & pane UI for Gemsoon pending human decisions",
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = getHtmlPath();
      const html = await fs.readFile(htmlPath, "utf-8");
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  const viewFilterSchema = {
    status: z
      .enum(["all", "pending", "auto_resolved", "resolved"])
      .optional()
      .describe("표시할 상태 필터 (all | pending | auto_resolved | resolved)"),
    decision_id: z
      .string()
      .optional()
      .describe("특정 의사결정 ID (예: DEC-001)를 펼쳐 포커스"),
  };

  // Model-visible inline chat tool (no aux_pane entrypoint -> renders inline in chat)
  registerAppTool(
    server,
    "decision_cards",
    {
      title: "의사결정 결재 카드",
      description:
        "Gemsoon 보류 중인 의사결정과 타 세션 자동 해결 내역을 Antigravity 채팅 내 인터랙티브 카드로 표시합니다.",
      inputSchema: viewFilterSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
      },
    },
    async (args = {}) => {
      try {
        const payload = await fetchFullPayload(args);
        return {
          content: [
            {
              type: "text",
              text: formatSummaryText(payload, args),
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  );

  // Side-pane and global launcher tool (all args optional so {} works)
  registerAppTool(
    server,
    "open_decision_hub",
    {
      title: "Decision Hub",
      description:
        "Gemsoon 통합 의사결정 허브(결재판)를 사이드 패널 또는 전체 화면에서 엽니다.",
      inputSchema: viewFilterSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Decision Hub" },
            { type: "global", title: "Decision Hub" },
          ],
        },
      },
    },
    async (args = {}) => {
      try {
        const payload = await fetchFullPayload(args);
        return {
          content: [
            {
              type: "text",
              text: formatSummaryText(payload, args),
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  );

  // App-only tools (hidden from model, callable only by the UI app)
  registerAppTool(
    server,
    "decision_list",
    {
      title: "List Decisions (App)",
      description: "Synchronize and list all Gemsoon decisions for the UI app.",
      inputSchema: viewFilterSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args = {}) => {
      try {
        const payload = await fetchFullPayload(args);
        return {
          content: [
            {
              type: "text",
              text: formatSummaryText(payload, args),
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  );

  registerAppTool(
    server,
    "decision_resolve",
    {
      title: "Resolve Decision (App)",
      description:
        "Resolve a pending Gemsoon decision, sync markdown/tasks/inbox, and optionally close linked sessions.",
      inputSchema: {
        id: z.string().min(1).describe("Decision ID (e.g. DEC-001)"),
        answer: z.string().min(1).describe("Human decision answer text"),
        close_linked_sessions: z
          .boolean()
          .optional()
          .default(false)
          .describe("Also closeout & archive linked Antigravity sessions"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async ({ id, answer, close_linked_sessions = false }) => {
      try {
        const cliArgs = [
          "--resolve",
          "--id",
          id,
          "--answer",
          answer,
          ...(close_linked_sessions ? ["--close-linked-sessions"] : []),
          "--resolved-by",
          "mcp_app",
          "--json",
        ];
        const raw = await runDecisionHub(cliArgs);
        const fullRaw = hasFullPayloadShape(raw)
          ? raw
          : await runDecisionHub(["--sync", "--scan", "--json"]);
        const payload = normalizeHubPayload(fullRaw);
        return {
          content: [
            {
              type: "text",
              text: `[${id}] 답변 전달 및 완료 처리됨: ${answer}\n${formatSummaryText(payload)}`,
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  );

  registerAppTool(
    server,
    "decision_dismiss",
    {
      title: "Dismiss Decision (App)",
      description:
        "Dismiss/defer a pending Gemsoon decision and sync markdown/state.",
      inputSchema: {
        id: z.string().min(1).describe("Decision ID (e.g. DEC-001)"),
        reason: z
          .string()
          .optional()
          .describe("Optional dismissal or deferral reason"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async ({ id, reason }) => {
      try {
        const trimmedReason = reason?.trim();
        const cliArgs = [
          "--dismiss",
          "--id",
          id,
          ...(trimmedReason ? ["--reason", trimmedReason] : []),
          "--resolved-by",
          "mcp_app",
          "--json",
        ];
        const raw = await runDecisionHub(cliArgs);
        const fullRaw = hasFullPayloadShape(raw)
          ? raw
          : await runDecisionHub(["--sync", "--scan", "--json"]);
        const payload = normalizeHubPayload(fullRaw);
        return {
          content: [
            {
              type: "text",
              text: `[${id}] 보류/제외 처리됨${trimmedReason ? `: ${trimmedReason}` : ""}\n${formatSummaryText(payload)}`,
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  );

  registerAppTool(
    server,
    "decision_reopen",
    {
      title: "Reopen Decision (App)",
      description:
        "Reopen a resolved or dismissed Gemsoon decision back to pending.",
      inputSchema: {
        id: z.string().min(1).describe("Decision ID (e.g. DEC-001)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async ({ id }) => {
      try {
        const cliArgs = [
          "--reopen",
          "--id",
          id,
          "--resolved-by",
          "mcp_app",
          "--json",
        ];
        const raw = await runDecisionHub(cliArgs);
        const fullRaw = hasFullPayloadShape(raw)
          ? raw
          : await runDecisionHub(["--sync", "--scan", "--json"]);
        const payload = normalizeHubPayload(fullRaw);
        return {
          content: [
            {
              type: "text",
              text: `[${id}] 보류 상태로 되돌렸습니다.\n${formatSummaryText(payload)}`,
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  );

  return server;
}

async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[gemsoon-decision-app] Fatal server error:", err);
    process.exit(1);
  });
}
