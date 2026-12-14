import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(APP_DIR, "src", "server.mjs");
const DIST_HTML_PATH = path.join(APP_DIR, "dist", "app.html");
const PARENT_HUB = path.resolve(APP_DIR, "..", "decision_hub.py");
const DECISION_HUB_SCRIPT =
  process.env.GEMSOON_DECISION_HUB_SCRIPT ||
  (existsSync(PARENT_HUB) ? PARENT_HUB : path.join(APP_DIR, "mock_decision_hub.py"));

async function verifyHtmlBundleAndVmScript() {
  const html = await fs.readFile(DIST_HTML_PATH, "utf-8");
  assert.ok(html.length > 2000, "dist/app.html must be non-empty");
  assert.ok(
    Buffer.byteLength(html, "utf-8") < 1024 * 1024,
    "dist/app.html must be < 1 MiB",
  );
  assert.ok(
    !html.includes("<script src=") && !html.includes('<link rel="stylesheet"'),
    "dist/app.html must not contain external script/stylesheet links",
  );
  assert.ok(
    !/\sonclick\s*=/i.test(html),
    "dist/app.html must not contain inline onclick handlers",
  );
  for (const m of html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)) {
    assert.ok(
      !/<(?:h[1-6]|button)\b/i.test(m[1]),
      "HTML <summary> must not contain headings or buttons",
    );
  }
  const appTs = await fs.readFile(path.join(APP_DIR, "src", "app.ts"), "utf-8");
  for (const m of appTs.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)) {
    assert.ok(
      !/<(?:h[1-6]|button)\b/i.test(m[1]),
      "app.ts <summary> template must not contain headings or buttons",
    );
  }

  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptMatches.length, 1, "dist/app.html must have 1 inline <script>");
  const inlineJs = scriptMatches[0][1];
  // Verify 0 JS syntax errors via vm.Script
  new vm.Script(inlineJs, { filename: "dist/app.html#inline-script" });
  console.log(
    `PASS HTML/CSP/vm.Script check (${(Buffer.byteLength(html, "utf-8") / 1024).toFixed(1)} KiB, 1 inline script, 0 syntax errors)`,
  );
}

async function seedIsolatedWorkspace(tmpDir) {
  const officeDir = path.join(tmpDir, "office");
  const inboxDir = path.join(officeDir, "session_decision_inbox");
  const closeoutDir = path.join(officeDir, "memory", "session_closeouts");
  const brainDir = path.join(tmpDir, "brain");
  await fs.mkdir(inboxDir, { recursive: true });
  await fs.mkdir(closeoutDir, { recursive: true });
  await fs.mkdir(brainDir, { recursive: true });

  const sessionUuid = "11111111-1111-4111-8111-111111111111";
  const decisionsPath = path.join(officeDir, "decisions.json");
  const morningPath = path.join(officeDir, "morning_decisions.md");
  const tasksPath = path.join(officeDir, "tasks.json");
  const regPath = path.join(officeDir, "session_registry.json");
  const quotasPath = path.join(officeDir, "agy_quotas.json");

  await fs.writeFile(
    decisionsPath,
    JSON.stringify(
      {
        version: "1.0",
        updated_at: "2026-12-07T00:00:00+09:00",
        decisions: [
          {
            id: "DEC-001",
            decision_num: 1,
            title: "[CORE] 테스트 의사결정 1",
            domain: "CORE",
            summary: "테스트 요약 1",
            options: [
              { key: "A", label: "A안: 권장안 채택" },
              { key: "B", label: "B안: 보류" },
            ],
            linked_task_id: "TASK-999",
            linked_session_ids: [sessionUuid],
            status: "pending",
            answer: null,
            resolved_by_session: null,
            resolved_evidence: null,
            resolved_at: null,
            dismiss_reason: null,
            created_at: "2026-12-07T00:00:00+09:00",
            updated_at: "2026-12-07T00:00:00+09:00",
          },
          {
            id: "DEC-002",
            decision_num: 2,
            title: "[CAREER] 테스트 의사결정 2",
            domain: "CAREER",
            summary: "테스트 요약 2",
            options: ["옵션 1", "옵션 2"],
            linked_task_id: null,
            linked_session_ids: [],
            status: "pending",
            answer: null,
            resolved_by_session: null,
            resolved_evidence: null,
            resolved_at: null,
            dismiss_reason: null,
            created_at: "2026-12-07T00:00:00+09:00",
            updated_at: "2026-12-07T00:00:00+09:00",
          },
          {
            id: "DEC-003",
            decision_num: 3,
            title: "[CORE] 이미 자동 해결된 항목",
            domain: "CORE",
            summary: "자동 해결 테스트",
            options: [],
            linked_task_id: "TASK-888",
            linked_session_ids: [],
            status: "auto_resolved",
            answer: "자동 감지 완료",
            resolved_by_session: "auto_scanner",
            resolved_evidence: "TASK-888 status=completed",
            resolved_at: "2026-12-07T00:00:00+09:00",
            dismiss_reason: null,
            created_at: "2026-12-07T00:00:00+09:00",
            updated_at: "2026-12-07T00:00:00+09:00",
          },
        ],
      },
      null,
      2,
    ),
    "utf-8",
  );

  await fs.writeFile(
    morningPath,
    `# Test Morning Decisions\n\n### ❓ Decision 1. [CORE] 테스트 의사결정 1\n테스트 요약 1\n- **A안**: 권장안 채택\n- **B안**: 보류\n\n### ❓ Decision 2. [CAREER] 테스트 의사결정 2\n테스트 요약 2\n`,
    "utf-8",
  );

  await fs.writeFile(
    tasksPath,
    JSON.stringify(
      {
        tasks: [
          {
            id: "TASK-999",
            title: "연결 테스트 태스크",
            status: "blocked",
            updated_at: "2026-12-07 00:00",
          },
          {
            id: "TASK-888",
            title: "완료된 태스크",
            status: "completed",
            updated_at: "2026-12-07 00:00",
          },
        ],
      },
      null,
      2,
    ),
    "utf-8",
  );

  await fs.writeFile(regPath, JSON.stringify({ sessions: {} }), "utf-8");
  await fs.writeFile(quotasPath, JSON.stringify({}), "utf-8");

  return {
    sessionUuid,
    decisionsPath,
    morningPath,
    tasksPath,
    inboxDir,
    env: {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME || tmpDir,
      GEMSOON_ROOT: tmpDir,
      GEMSOON_DECISIONS_FILE: decisionsPath,
      GEMSOON_MORNING_DECISIONS: morningPath,
      GEMSOON_DECISION_INBOX_DIR: inboxDir,
      GEMSOON_TASKS_FILE: tasksPath,
      GEMSOON_SESSION_REGISTRY_FILE: regPath,
      GEMSOON_CLOSEOUT_DIR: closeoutDir,
      GEMSOON_SESSION_CLOSEOUT_DIR: closeoutDir,
      GEMSOON_AGY_QUOTAS_FILE: quotasPath,
      GEMSOON_BRAIN_DIR: brainDir,
      GEMSOON_DECISION_HUB_SCRIPT: DECISION_HUB_SCRIPT,
      DECISION_APP_HTML: DIST_HTML_PATH,
    },
  };
}

async function runMcpIntegrationTests() {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "gemsoon_decision_mcp_test_"),
  );
  const client = new Client(
    { name: "gemsoon-decision-test-client", version: "1.0.0" },
    { capabilities: {} },
  );

  try {
    const fixture = await seedIsolatedWorkspace(tmpDir);

    // Spawn from /tmp to prove cwd-independence!
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      cwd: "/tmp",
      env: fixture.env,
      stderr: "pipe",
    });

    await client.connect(transport);

    // 1. Capabilities check
    const caps = client.getServerCapabilities();
    assert.ok(caps?.resources, "Server must declare resources capability");
    assert.ok(caps?.tools, "Server must declare tools capability");
    console.log("PASS initialize (capabilities: resources + tools)");

    // 2. resources/list & resources/read
    const resList = await client.listResources();
    const uiRes = resList.resources.find(
      (r) => r.uri === "ui://decisions/app.html",
    );
    assert.ok(uiRes, "ui://decisions/app.html must be in resources/list");
    assert.equal(uiRes.mimeType, "text/html;profile=mcp-app");
    assert.equal(uiRes._meta?.ui?.prefersBorder, false);

    const resRead = await client.readResource({
      uri: "ui://decisions/app.html",
    });
    assert.equal(resRead.contents.length, 1);
    assert.equal(resRead.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(
      typeof resRead.contents[0].text === "string" &&
        resRead.contents[0].text.includes("Gemsoon Decision Hub"),
      "Read resource HTML must be non-empty app HTML",
    );
    console.log("PASS resources/list & resources/read");

    // 3. tools/list metadata verification
    const toolsList = await client.listTools();
    const byName = new Map(toolsList.tools.map((t) => [t.name, t]));

    const cardsTool = byName.get("decision_cards");
    assert.ok(cardsTool, "decision_cards must be registered");
    assert.equal(cardsTool._meta?.ui?.resourceUri, "ui://decisions/app.html");
    assert.equal(
      cardsTool._meta?.["com.google.antigravity/ui"],
      undefined,
      "decision_cards must NOT have aux_pane entrypoint so it renders inline",
    );

    const hubTool = byName.get("open_decision_hub");
    assert.ok(hubTool, "open_decision_hub must be registered");
    assert.equal(hubTool._meta?.ui?.resourceUri, "ui://decisions/app.html");
    const entrypoints =
      hubTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
    assert.ok(Array.isArray(entrypoints) && entrypoints.length === 2);
    assert.deepEqual(entrypoints, [
      { type: "aux_pane", title: "Decision Hub" },
      { type: "global", title: "Decision Hub" },
    ]);

    for (const appToolName of [
      "decision_list",
      "decision_resolve",
      "decision_dismiss",
    ]) {
      const t = byName.get(appToolName);
      assert.ok(t, `${appToolName} must be registered`);
      assert.deepEqual(t._meta?.ui?.visibility, ["app"]);
    }
    console.log("PASS tools/list metadata & visibility checks");

    // 4. tools/call decision_cards
    const cardsRes = await client.callTool({
      name: "decision_cards",
      arguments: { status: "pending", decision_id: "DEC-001" },
    });
    assert.ok(
      !cardsRes.isError,
      `decision_cards should succeed: ${JSON.stringify(cardsRes)}`,
    );
    assert.ok(
      cardsRes.content[0]?.text?.includes("DEC-001"),
      "decision_cards content summary must mention pending IDs",
    );
    assert.equal(cardsRes.structuredContent?.ok, true);
    assert.equal(cardsRes.structuredContent?.counts?.pending, 2);
    assert.equal(cardsRes.structuredContent?.counts?.auto_resolved, 1);
    assert.deepEqual(cardsRes.structuredContent?.activeFilter, {
      status: "pending",
      decision_id: "DEC-001",
    });

    // 5. tools/call open_decision_hub with {}
    const openHubRes = await client.callTool({
      name: "open_decision_hub",
      arguments: {},
    });
    assert.ok(!openHubRes.isError, "open_decision_hub({}) must succeed");
    assert.equal(openHubRes.structuredContent?.counts?.pending, 2);

    // 6. tools/call decision_list
    const listRes = await client.callTool({
      name: "decision_list",
      arguments: {},
    });
    assert.ok(!listRes.isError, "decision_list must succeed");
    assert.equal(listRes.structuredContent?.pending?.length, 2);

    // 7. tools/call decision_resolve on DEC-001 -> verify disk parity
    const resolveRes = await client.callTool({
      name: "decision_resolve",
      arguments: {
        id: "DEC-001",
        answer: "A안: 권장안 채택",
        close_linked_sessions: false,
      },
    });
    assert.ok(!resolveRes.isError, "decision_resolve must succeed");
    assert.equal(resolveRes.structuredContent?.counts?.pending, 1);
    assert.equal(resolveRes.structuredContent?.counts?.resolved, 1);

    const dec1Resolved = resolveRes.structuredContent?.resolved?.find(
      (d) => d.id === "DEC-001",
    );
    assert.ok(dec1Resolved, "DEC-001 must move to resolved list");
    assert.equal(dec1Resolved.resolved_by_session, "mcp_app");
    assert.equal(dec1Resolved.answer, "A안: 권장안 채택");

    // Parity check on temp files
    const diskDecisions = JSON.parse(
      await fs.readFile(fixture.decisionsPath, "utf-8"),
    );
    const diskDec1 = diskDecisions.decisions.find((d) => d.id === "DEC-001");
    assert.equal(diskDec1.status, "resolved_manual");
    assert.equal(diskDec1.resolved_by_session, "mcp_app");

    const inboxPath = path.join(
      fixture.inboxDir,
      `${fixture.sessionUuid}.json`,
    );
    const inboxData = JSON.parse(await fs.readFile(inboxPath, "utf-8"));
    assert.equal(inboxData.items.length, 1);
    assert.equal(inboxData.items[0].decision_id, "DEC-001");
    assert.equal(inboxData.items[0].answer, "A안: 권장안 채택");
    assert.equal(inboxData.items[0].delivered, false);

    const diskTasks = JSON.parse(
      await fs.readFile(fixture.tasksPath, "utf-8"),
    );
    const task999 = diskTasks.tasks.find((t) => t.id === "TASK-999");
    assert.equal(task999.status, "in_progress");
    assert.equal(task999.decision_notes[0].resolved_by, "mcp_app");

    // 8. tools/call decision_dismiss on DEC-002 -> verify disk parity
    const dismissRes = await client.callTool({
      name: "decision_dismiss",
      arguments: {
        id: "DEC-002",
        reason: "다음 주 재검토",
      },
    });
    assert.ok(!dismissRes.isError, "decision_dismiss must succeed");
    assert.equal(dismissRes.structuredContent?.counts?.pending, 0);
    assert.equal(dismissRes.structuredContent?.counts?.dismissed, 1);

    const diskDecisionsAfterDismiss = JSON.parse(
      await fs.readFile(fixture.decisionsPath, "utf-8"),
    );
    const diskDec2 = diskDecisionsAfterDismiss.decisions.find(
      (d) => d.id === "DEC-002",
    );
    assert.equal(diskDec2.status, "dismissed");
    assert.equal(diskDec2.dismiss_reason, "다음 주 재검토");
    assert.equal(diskDec2.resolved_by_session, "mcp_app");

    // 8b. tools/call decision_reopen on DEC-002 -> verify pending count & disk parity
    const reopenRes = await client.callTool({
      name: "decision_reopen",
      arguments: {
        id: "DEC-002",
      },
    });
    assert.ok(!reopenRes.isError, "decision_reopen must succeed");
    assert.equal(reopenRes.structuredContent?.counts?.pending, 1);
    assert.equal(reopenRes.structuredContent?.counts?.dismissed, 0);

    const diskDecisionsAfterReopen = JSON.parse(
      await fs.readFile(fixture.decisionsPath, "utf-8"),
    );
    const reopenedDec2 = diskDecisionsAfterReopen.decisions.find(
      (d) => d.id === "DEC-002",
    );
    assert.equal(reopenedDec2.status, "pending");
    assert.equal(reopenedDec2.dismiss_reason, null);

    const mdAfter = await fs.readFile(fixture.morningPath, "utf-8");
    assert.ok(
      mdAfter.includes("A안: 권장안 채택") && mdAfter.includes("DEC-001"),
      "morning_decisions.md must be synced with resolved answer",
    );

    // 9. Error handling check for nonexistent decision ID
    const missingRes = await client.callTool({
      name: "decision_resolve",
      arguments: {
        id: "DEC-999",
        answer: "없는 항목",
        close_linked_sessions: false,
      },
    });
    assert.equal(missingRes.isError, true, "Missing ID must return isError=true");

    console.log(
      "PASS tools/call (decision_cards, open_decision_hub, decision_list, decision_resolve, decision_dismiss, decision_reopen, error-case) + 100% disk parity",
    );
  } finally {
    try {
      await client.close();
    } catch {
      // ignore close errors
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await verifyHtmlBundleAndVmScript();
  await runMcpIntegrationTests();
  console.log("ALL MCP APP VERIFICATION CHECKS PASSED");
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
