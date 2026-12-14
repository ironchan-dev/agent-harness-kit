import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";

type DecisionOption =
  | string
  | {
      key?: string;
      label?: string;
      value?: string;
      description?: string;
    };

interface DecisionItem {
  id: string;
  title: string;
  domain?: string;
  summary?: string;
  options?: DecisionOption[];
  linked_task_id?: string | null;
  linked_session_ids?: string[];
  status?: string;
  created_at?: string | null;
  answer?: string | null;
  dismiss_reason?: string | null;
  resolved_by_session?: string | null;
  resolved_evidence?: string | null;
  resolved_at?: string | null;
  delivery_status?: string | null;
  delivery_target?: string | null;
  delivered_to_session?: boolean;
  stale_warning?: string | null;
}

interface HubPayload {
  ok?: boolean;
  error?: string;
  updated_at?: string;
  last_scanned_at?: string | null;
  pending?: DecisionItem[];
  auto_resolved?: DecisionItem[];
  resolved?: DecisionItem[];
  dismissed?: DecisionItem[];
  counts?: {
    pending?: number;
    auto_resolved?: number;
    resolved?: number;
    dismissed?: number;
    total?: number;
  };
  inbox_written?: string[];
  closed_sessions?: string[];
  activeFilter?: {
    status?: FilterMode;
    decision_id?: string | null;
  };
}

type FilterMode = "all" | "pending" | "auto_resolved" | "resolved";

interface CardDraft {
  open: boolean;
  answer: string;
  selectedOptIdx: number | null;
  closeLinked: boolean;
  error: string;
}

const app = new App({ name: "Gemsoon Decision Hub", version: "1.0.0" }, {});

let currentPayload: HubPayload | null = null;
let currentFilter: FilterMode = "all";
let focusDecisionId: string | null = null;
let hasReceivedToolResult = false;
let hasReceivedToolInput = false;
let canSendMessage = false;
let isRefreshing = false;
let archiveOpen = false;
const busyIds = new Set<string>();
const cardDrafts = new Map<string, CardDraft>();

const pendingCountEl = document.getElementById("pending-count")!;
const autoResolvedPillEl = document.getElementById(
  "auto-resolved-pill",
) as HTMLButtonElement;
const refreshBtnEl = document.getElementById("refresh-btn") as HTMLButtonElement;
const statusLiveEl = document.getElementById("status-live")!;
const pendingSectionEl = document.getElementById("pending-section")!;
const pendingContainerEl = document.getElementById("pending-container")!;
const archiveSectionEl = document.getElementById("archive-section")!;
const archiveStripEl = document.getElementById(
  "archive-strip",
) as HTMLDetailsElement;
const archiveSummaryLabelEl = document.getElementById("archive-summary-label")!;
const archiveContainerEl = document.getElementById("archive-container")!;
const syncMetaEl = document.getElementById("sync-meta")!;
const filterButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>(".filter-btn[data-filter]"),
);

function escHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showStatus(
  message: string,
  tone: "info" | "success" | "error" = "info",
): void {
  if (!message) {
    statusLiveEl.hidden = true;
    statusLiveEl.textContent = "";
    statusLiveEl.removeAttribute("data-tone");
    return;
  }
  statusLiveEl.hidden = false;
  statusLiveEl.setAttribute("data-tone", tone);
  statusLiveEl.textContent = message;
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

function getDraft(id: string): CardDraft {
  let draft = cardDrafts.get(id);
  if (!draft) {
    draft = {
      open: focusDecisionId === id,
      answer: "",
      selectedOptIdx: null,
      closeLinked: false,
      error: "",
    };
    cardDrafts.set(id, draft);
  }
  return draft;
}

function normalizeOption(opt: DecisionOption): {
  key: string;
  label: string;
  answerValue: string;
} {
  if (typeof opt === "string") {
    return { key: "", label: opt, answerValue: opt };
  }
  const key = (opt.key ?? "").trim();
  const label = (opt.label ?? opt.value ?? opt.description ?? key).trim();
  const rawVal = (opt.value ?? "").trim();
  const answerValue = rawVal || (key && label && !label.startsWith(key) ? `${key}: ${label}` : label || key);
  return { key, label, answerValue };
}

function applyFilterArgs(args?: Record<string, unknown>): void {
  if (!args) return;
  const st = args.status;
  if (
    st === "all" ||
    st === "pending" ||
    st === "auto_resolved" ||
    st === "resolved"
  ) {
    currentFilter = st;
    if (st === "auto_resolved" || st === "resolved") {
      archiveOpen = true;
    }
  }
  if (typeof args.decision_id === "string" && args.decision_id.trim()) {
    focusDecisionId = args.decision_id.trim();
    const draft = getDraft(focusDecisionId);
    draft.open = true;
  }
}

function extractPayloadFromResult(result: {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}): HubPayload | null {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as HubPayload;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && c.text);
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text);
      if (parsed && typeof parsed === "object") {
        return parsed as HubPayload;
      }
    } catch {
      return {
        ok: !result.isError,
        error: result.isError ? textBlock.text : undefined,
      };
    }
  }
  return null;
}

function setRefreshingState(busy: boolean): void {
  isRefreshing = busy;
  refreshBtnEl.disabled = busy;
  refreshBtnEl.setAttribute("aria-busy", busy ? "true" : "false");
  refreshBtnEl.innerHTML = busy
    ? '<span class="spinner" aria-hidden="true"></span><span>동기화 중...</span>'
    : "🔄 새로고침";
}

function syncFilterButtons(): void {
  for (const btn of filterButtons) {
    const mode = btn.dataset.filter as FilterMode;
    btn.setAttribute("aria-pressed", mode === currentFilter ? "true" : "false");
  }
  autoResolvedPillEl.setAttribute(
    "aria-pressed",
    currentFilter === "auto_resolved" ? "true" : "false",
  );
}

function render(): void {
  syncFilterButtons();

  const payload = currentPayload;
  if (!payload) {
    pendingContainerEl.innerHTML =
      '<div class="empty-state">의사결정 목록을 불러오는 중...</div>';
    return;
  }

  const pending = Array.isArray(payload.pending) ? payload.pending : [];
  const autoResolved = Array.isArray(payload.auto_resolved)
    ? payload.auto_resolved
    : [];
  const resolved = Array.isArray(payload.resolved) ? payload.resolved : [];
  const dismissed = Array.isArray(payload.dismissed) ? payload.dismissed : [];

  const counts = {
    pending: payload.counts?.pending ?? pending.length,
    auto_resolved: payload.counts?.auto_resolved ?? autoResolved.length,
    resolved: payload.counts?.resolved ?? resolved.length,
    dismissed: payload.counts?.dismissed ?? dismissed.length,
  };

  pendingCountEl.textContent = String(counts.pending);
  autoResolvedPillEl.textContent = `🤖 자동 해결 ${counts.auto_resolved}건`;

  const lastSync = payload.last_scanned_at || payload.updated_at;
  if (lastSync) {
    syncMetaEl.textContent = `최종 반영: ${lastSync}`;
  }

  // Clean up drafts for items no longer pending
  const pendingIds = new Set(pending.map((item) => item.id));
  for (const key of Array.from(cardDrafts.keys())) {
    if (!pendingIds.has(key)) {
      cardDrafts.delete(key);
    }
  }

  // Show/hide pending section depending on filter
  const showPending = currentFilter === "all" || currentFilter === "pending";
  pendingSectionEl.hidden = !showPending;

  if (showPending) {
    if (pending.length === 0) {
      pendingContainerEl.innerHTML =
        '<div class="empty-state">🎉 현재 보류 중인 의사결정이 없습니다.</div>';
    } else {
      pendingContainerEl.innerHTML = pending
        .map((item) => renderPendingCardHtml(item))
        .join("");
      attachPendingCardListeners();
    }
  }

  // Archive strip (auto_resolved + resolved + dismissed)
  const showAuto =
    currentFilter === "all" || currentFilter === "auto_resolved";
  const showResolved =
    currentFilter === "all" || currentFilter === "resolved";
  const showArchiveSection = showAuto || showResolved;
  archiveSectionEl.hidden = !showArchiveSection;

  if (showArchiveSection) {
    const archiveItems: Array<{ kind: "auto" | "manual" | "dismissed"; item: DecisionItem }> =
      [];
    if (showAuto) {
      for (const item of autoResolved) {
        archiveItems.push({ kind: "auto", item });
      }
    }
    if (showResolved) {
      for (const item of resolved) {
        archiveItems.push({ kind: "manual", item });
      }
      for (const item of dismissed) {
        archiveItems.push({ kind: "dismissed", item });
      }
    }

    if (focusDecisionId) {
      const inArchive = archiveItems.some((e) => e.item.id === focusDecisionId);
      if (inArchive) archiveOpen = true;
    }

    archiveSummaryLabelEl.textContent = `🤖 자동 해결 ${counts.auto_resolved}건 · ✅ 완료 ${counts.resolved}건 · 🚫 제외 ${counts.dismissed}건`;
    archiveStripEl.open = archiveOpen;

    if (archiveItems.length === 0) {
      archiveContainerEl.innerHTML =
        '<div class="empty-state">표시할 자동 해결 또는 완료 내역이 없습니다.</div>';
    } else {
      archiveContainerEl.innerHTML = archiveItems
        .map(({ kind, item }) => renderArchiveItemHtml(kind, item))
        .join("");
      attachArchiveListeners();
    }
  }
}

function renderPendingCardHtml(item: DecisionItem): string {
  const id = String(item.id || "");
  const safeId = escHtml(id);
  const domId = safeId.replace(/[^A-Za-z0-9_-]/g, "_");
  const draft = getDraft(id);
  const isBusy = busyIds.has(id);
  const linkedSessions = Array.isArray(item.linked_session_ids)
    ? item.linked_session_ids
    : [];
  const options = Array.isArray(item.options) ? item.options : [];
  const openAttr = draft.open || focusDecisionId === id ? " open" : "";

  const domainBadge = item.domain
    ? `<span class="domain-badge">${escHtml(item.domain)}</span>`
    : "";
  const taskChip = item.linked_task_id
    ? `<span class="meta-chip">${escHtml(item.linked_task_id)}</span>`
    : "";
  const sessionChip =
    linkedSessions.length > 0
      ? `<span class="meta-chip">세션 ${linkedSessions.length}개</span>`
      : "";

  const summaryHtml = item.summary
    ? `<p class="card-summary-text">${escHtml(item.summary)}</p>`
    : "";

  const metaChips: string[] = [];
  if (item.created_at) {
    metaChips.push(`<span>🕒 등록: ${escHtml(item.created_at)}</span>`);
  }
  if (item.stale_warning) {
    metaChips.push(`<span>⚠️ ${escHtml(item.stale_warning)}</span>`);
  }
  if (item.linked_task_id) {
    metaChips.push(
      `<span>연결 태스크: <code class="mono-chip">${escHtml(item.linked_task_id)}</code></span>`,
    );
  }
  if (linkedSessions.length > 0) {
    const sessHtml = linkedSessions
      .map((s) => `<code class="mono-chip">${escHtml(s)}</code>`)
      .join(" ");
    metaChips.push(`<span>대기 세션: ${sessHtml}</span>`);
  }
  const metaRowHtml =
    metaChips.length > 0
      ? `<div class="meta-row">${metaChips.join("")}</div>`
      : "";

  const optionsHtml =
    options.length > 0
      ? `<div class="options-group" role="group" aria-label="선택지">${options
          .map((opt, idx) => {
            const norm = normalizeOption(opt);
            const pressed = draft.selectedOptIdx === idx ? "true" : "false";
            const keySpan = norm.key
              ? `<span class="option-key">${escHtml(norm.key)}</span>`
              : "";
            return `<button type="button" class="option-btn js-option-btn" data-id="${safeId}" data-opt-idx="${idx}" data-answer="${escHtml(norm.answerValue)}" aria-pressed="${pressed}" ${isBusy ? "disabled" : ""}>${keySpan}<span>${escHtml(norm.label)}</span></button>`;
          })
          .join("")}</div>`
      : "";

  const notifyBtnHtml = canSendMessage
    ? `<button type="button" class="btn btn-ghost js-notify-btn" data-id="${safeId}" ${isBusy ? "disabled" : ""}>💬 채팅에 알리기</button>`
    : "";

  const closeLabelSuffix =
    linkedSessions.length > 0 ? ` (${linkedSessions.length}개)` : "";

  const errHidden = draft.error ? "" : " hidden";
  const errAttrs = draft.error
    ? ` aria-invalid="true" aria-describedby="err-${domId}"`
    : "";

  return `<details class="decision-card" data-id="${safeId}"${openAttr}>
    <summary class="card-summary">
      <svg class="card-chevron" aria-hidden="true" viewBox="0 0 16 16" fill="none">
        <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <span class="id-badge">${safeId}</span>
      ${domainBadge}
      <span class="card-title-text">${escHtml(item.title)}</span>
      ${taskChip}
      ${sessionChip}
    </summary>
    <div class="card-body">
      ${summaryHtml}
      ${metaRowHtml}
      ${optionsHtml}
      <div class="field-group">
        <label class="field-label" for="ans-${domId}">결정 내용 / 답변</label>
        <input type="text" id="ans-${domId}" class="answer-input js-answer-input" data-id="${safeId}" value="${escHtml(draft.answer)}" placeholder="선택지를 고르거나 직접 답변을 입력하세요"${errAttrs} ${isBusy ? "disabled" : ""}>
        <span id="err-${domId}" class="field-error" data-err-for="${safeId}"${errHidden}>${escHtml(draft.error)}</span>
      </div>
      <div class="checkbox-row">
        <input type="checkbox" id="cls-${domId}" class="js-close-cb" data-id="${safeId}" ${draft.closeLinked ? "checked" : ""} ${isBusy ? "disabled" : ""}>
        <label for="cls-${domId}">연결 세션도 함께 완료·아카이브${escHtml(closeLabelSuffix)}</label>
      </div>
      <div class="action-row">
        <button type="button" class="btn btn-primary js-resolve-btn" data-id="${safeId}" ${isBusy ? "disabled" : ""}>
          ${isBusy ? '<span class="spinner" aria-hidden="true"></span><span>처리 중...</span>' : "▶ 답변 전달 & 완료"}
        </button>
        <button type="button" class="btn btn-secondary js-dismiss-btn" data-id="${safeId}" ${isBusy ? "disabled" : ""}>
          🚫 보류/제외
        </button>
        ${notifyBtnHtml}
      </div>
    </div>
  </details>`;
}

function renderArchiveItemHtml(
  kind: "auto" | "manual" | "dismissed",
  item: DecisionItem,
): string {
  const pillClass =
    kind === "auto" ? "auto" : kind === "manual" ? "manual" : "dismissed";
  const pillText =
    kind === "auto"
      ? "🤖 자동 해결"
      : kind === "manual"
        ? "✅ 완료"
        : "🚫 제외";
  const safeId = escHtml(item.id);
  const isBusy = busyIds.has(item.id);
  const openAttr = focusDecisionId === item.id ? " open" : "";

  const summaryHtml = item.summary
    ? `<p class="card-summary-text">${escHtml(item.summary)}</p>`
    : "";

  const detailsParts: string[] = [];
  if (item.created_at) {
    detailsParts.push(`🕒 등록: ${escHtml(item.created_at)}`);
  }
  if (item.answer) {
    detailsParts.push(`답변: ${escHtml(item.answer)}`);
  }
  if (item.dismiss_reason) {
    detailsParts.push(`사유: ${escHtml(item.dismiss_reason)}`);
  }
  if (item.resolved_by_session) {
    detailsParts.push(
      `처리 주체: <code class="mono-chip">${escHtml(item.resolved_by_session)}</code>`,
    );
  }
  if (item.resolved_evidence) {
    detailsParts.push(`근거: ${escHtml(item.resolved_evidence)}`);
  }

  const isDelivered =
    Boolean(item.delivered_to_session) || item.delivery_status === "delivered";
  const deliveryText = isDelivered ? "전달 완료" : "다음 활성 세션 대기";
  const deliveryTarget = item.delivery_target
    ? ` (${escHtml(item.delivery_target)})`
    : "";
  detailsParts.push(`전달 상태: ${deliveryText}${deliveryTarget}`);

  const notifyBtnHtml = canSendMessage
    ? `<button type="button" class="btn btn-ghost btn-compact js-archive-notify-btn" data-id="${safeId}" ${isBusy ? "disabled" : ""}>💬 채팅에 알리기</button>`
    : "";

  const reopenBtnHtml = `<button type="button" class="btn btn-secondary btn-compact js-reopen-btn" data-id="${safeId}" ${isBusy ? "disabled" : ""}>${isBusy ? '<span class="spinner" aria-hidden="true"></span><span>되돌리는 중...</span>' : "↩️ 다시 보류로 되돌리기"}</button>`;

  return `<details class="decision-card archive-item" data-id="${safeId}"${openAttr}>
    <summary class="card-summary archive-item-head">
      <svg class="card-chevron" aria-hidden="true" viewBox="0 0 16 16" fill="none">
        <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <span class="status-pill ${pillClass}">${pillText}</span>
      <span class="id-badge">${safeId}</span>
      <span class="card-title-text">${escHtml(item.title)}</span>
    </summary>
    <div class="card-body">
      ${summaryHtml}
      ${detailsParts.length > 0 ? `<div class="archive-detail">${detailsParts.join(" · ")}</div>` : ""}
      <div class="action-row">
        ${reopenBtnHtml}
        ${notifyBtnHtml}
      </div>
    </div>
  </details>`;
}

function attachPendingCardListeners(): void {
  for (const card of pendingContainerEl.querySelectorAll<HTMLDetailsElement>(
    "details.decision-card",
  )) {
    const id = card.dataset.id || "";
    card.addEventListener("toggle", () => {
      const draft = getDraft(id);
      draft.open = card.open;
      if (!card.open && focusDecisionId === id) {
        focusDecisionId = null;
      }
    });
  }

  for (const btn of pendingContainerEl.querySelectorAll<HTMLButtonElement>(
    ".js-option-btn",
  )) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id || "";
      const optIdx = Number(btn.dataset.optIdx ?? "-1");
      const answerVal = btn.dataset.answer || "";
      const draft = getDraft(id);
      draft.selectedOptIdx = optIdx;
      draft.answer = answerVal;
      draft.error = "";

      const card = btn.closest(".decision-card");
      if (card) {
        for (const sibling of card.querySelectorAll<HTMLButtonElement>(
          ".js-option-btn",
        )) {
          sibling.setAttribute(
            "aria-pressed",
            sibling === btn ? "true" : "false",
          );
        }
        const input = card.querySelector<HTMLInputElement>(".js-answer-input");
        if (input) {
          input.value = answerVal;
          input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
          input.removeAttribute("aria-describedby");
        }
        const errEl = card.querySelector<HTMLElement>(
          `[data-err-for="${CSS.escape(id)}"]`,
        );
        if (errEl) {
          errEl.textContent = "";
          errEl.hidden = true;
        }
      }
    });
  }

  for (const input of pendingContainerEl.querySelectorAll<HTMLInputElement>(
    ".js-answer-input",
  )) {
    input.addEventListener("input", () => {
      const id = input.dataset.id || "";
      const draft = getDraft(id);
      draft.answer = input.value;
      draft.error = "";
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
      const errEl = pendingContainerEl.querySelector<HTMLElement>(
        `[data-err-for="${CSS.escape(id)}"]`,
      );
      if (errEl) {
        errEl.textContent = "";
        errEl.hidden = true;
      }
    });
  }

  for (const cb of pendingContainerEl.querySelectorAll<HTMLInputElement>(
    ".js-close-cb",
  )) {
    cb.addEventListener("change", () => {
      const id = cb.dataset.id || "";
      getDraft(id).closeLinked = cb.checked;
    });
  }

  for (const btn of pendingContainerEl.querySelectorAll<HTMLButtonElement>(
    ".js-resolve-btn",
  )) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id || "";
      void handleResolve(id);
    });
  }

  for (const btn of pendingContainerEl.querySelectorAll<HTMLButtonElement>(
    ".js-dismiss-btn",
  )) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id || "";
      void handleDismiss(id);
    });
  }

  for (const btn of pendingContainerEl.querySelectorAll<HTMLButtonElement>(
    ".js-notify-btn",
  )) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id || "";
      void handleNotifyChat(id, btn);
    });
  }
}

function attachArchiveListeners(): void {
  for (const btn of archiveContainerEl.querySelectorAll<HTMLButtonElement>(
    ".js-reopen-btn",
  )) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id || "";
      void handleReopen(id);
    });
  }
  for (const btn of archiveContainerEl.querySelectorAll<HTMLButtonElement>(
    ".js-archive-notify-btn",
  )) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id || "";
      void handleNotifyChat(id, btn);
    });
  }
}

function findDecisionById(id: string): DecisionItem | undefined {
  if (!currentPayload) return undefined;
  const all = [
    ...(currentPayload.pending || []),
    ...(currentPayload.auto_resolved || []),
    ...(currentPayload.resolved || []),
    ...(currentPayload.dismissed || []),
  ];
  return all.find((d) => d.id === id);
}

async function loadDecisions(quiet = false): Promise<void> {
  if (isRefreshing) return;
  setRefreshingState(true);
  if (!quiet) {
    showStatus("의사결정 허브 상태를 동기화하는 중...", "info");
  }
  try {
    const result = await app.callServerTool({
      name: "decision_list",
      arguments: {
        status: currentFilter,
        ...(focusDecisionId ? { decision_id: focusDecisionId } : {}),
      },
    });
    const nextPayload = extractPayloadFromResult(result);
    if (result.isError || !nextPayload || nextPayload.ok === false) {
      throw new Error(nextPayload?.error || "목록 조회 실패");
    }
    currentPayload = nextPayload;
    hasReceivedToolResult = true;
    render();
    if (!quiet) {
      showStatus(
        `동기화 완료 (보류 ${nextPayload.counts?.pending ?? 0}건)`,
        "success",
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    syncMetaEl.textContent = "❌ 재스캔 실패: " + msg;
    showStatus(`동기화 오류: ${msg}`, "error");
  } finally {
    setRefreshingState(false);
  }
}

async function handleResolve(id: string): Promise<void> {
  const draft = getDraft(id);
  const answer = draft.answer.trim();
  if (!answer) {
    draft.error = "선택지를 고르거나 답변 내용을 입력해 주세요.";
    render();
    const input = pendingContainerEl.querySelector<HTMLInputElement>(
      `.js-answer-input[data-id="${CSS.escape(id)}"]`,
    );
    input?.focus();
    return;
  }

  busyIds.add(id);
  render();
  showStatus(`[${id}] 답변을 전달하고 상태를 동기화하는 중...`, "info");

  try {
    const result = await app.callServerTool({
      name: "decision_resolve",
      arguments: {
        id,
        answer,
        close_linked_sessions: draft.closeLinked,
      },
    });
    const nextPayload = extractPayloadFromResult(result);
    if (result.isError || !nextPayload || nextPayload.ok === false) {
      throw new Error(nextPayload?.error || "의사결정 완료 처리 실패");
    }
    cardDrafts.delete(id);
    if (focusDecisionId === id) focusDecisionId = null;
    currentPayload = nextPayload;
    const inboxCount = nextPayload.inbox_written?.length ?? 0;
    const closedCount = nextPayload.closed_sessions?.length ?? 0;
    const extras: string[] = [];
    if (inboxCount > 0) extras.push(`세션 인박스 ${inboxCount}건 전달`);
    if (closedCount > 0) extras.push(`연결 세션 ${closedCount}개 완료`);
    const extraSuffix = extras.length > 0 ? ` · ${extras.join(", ")}` : "";
    showStatus(
      `[${id}] 답변 전달 및 완료 처리되었습니다 (${answer}${extraSuffix}).`,
      "success",
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showStatus(`[${id}] 처리 오류: ${msg}`, "error");
  } finally {
    busyIds.delete(id);
    render();
  }
}

async function handleDismiss(id: string): Promise<void> {
  const draft = getDraft(id);
  const reason = draft.answer.trim();

  busyIds.add(id);
  render();
  showStatus(`[${id}] 보류/제외 처리 중...`, "info");

  try {
    const result = await app.callServerTool({
      name: "decision_dismiss",
      arguments: {
        id,
        ...(reason ? { reason } : {}),
      },
    });
    const nextPayload = extractPayloadFromResult(result);
    if (result.isError || !nextPayload || nextPayload.ok === false) {
      throw new Error(nextPayload?.error || "보류/제외 처리 실패");
    }
    cardDrafts.delete(id);
    if (focusDecisionId === id) focusDecisionId = null;
    currentPayload = nextPayload;
    showStatus(`[${id}] 보류/제외 처리되었습니다.`, "success");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showStatus(`[${id}] 제외 오류: ${msg}`, "error");
  } finally {
    busyIds.delete(id);
    render();
  }
}

async function handleReopen(id: string): Promise<void> {
  if (!id) return;
  busyIds.add(id);
  render();
  showStatus(`[${id}] 보류 상태로 되돌리는 중...`, "info");

  try {
    const result = await app.callServerTool({
      name: "decision_reopen",
      arguments: { id },
    });
    const nextPayload = extractPayloadFromResult(result);
    if (result.isError || !nextPayload || nextPayload.ok === false) {
      throw new Error(nextPayload?.error || "보류 되돌리기 실패");
    }
    focusDecisionId = id;
    currentPayload = nextPayload;
    showStatus(`[${id}] 다시 보류 상태로 되돌렸습니다.`, "success");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showStatus(`[${id}] 되돌리기 오류: ${msg}`, "error");
  } finally {
    busyIds.delete(id);
    render();
  }
}

async function handleNotifyChat(
  id: string,
  buttonEl: HTMLButtonElement,
): Promise<void> {
  if (!canSendMessage) return;
  const item = findDecisionById(id);
  if (!item) return;

  const draft = cardDrafts.get(id);
  const effectiveAnswer = draft?.answer?.trim() || item.answer || "";
  const lines = [
    `[Decision Hub 알림] ${item.id} (${item.domain || "CORE"}): ${item.title}`,
    `상태: ${item.status || "pending"}`,
  ];
  if (effectiveAnswer) {
    lines.push(`결정/입력 내용: ${effectiveAnswer}`);
  }
  if (item.resolved_evidence) {
    lines.push(`근거: ${item.resolved_evidence}`);
  }

  buttonEl.disabled = true;
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: lines.join("\n") }],
    });
    if (res?.isError) {
      throw new Error("호스트가 메시지 전송을 거부했습니다.");
    }
    showStatus(`[${id}] 채팅 대화에 내용을 전달했습니다.`, "success");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showStatus(`채팅 전달 오류: ${msg}`, "error");
  } finally {
    buttonEl.disabled = false;
  }
}

archiveStripEl.addEventListener("toggle", () => {
  archiveOpen = archiveStripEl.open;
});

refreshBtnEl.addEventListener("click", () => {
  void loadDecisions(false);
});

autoResolvedPillEl.addEventListener("click", () => {
  currentFilter = currentFilter === "auto_resolved" ? "all" : "auto_resolved";
  if (currentFilter === "auto_resolved") {
    archiveOpen = true;
  }
  render();
});

for (const btn of filterButtons) {
  btn.addEventListener("click", () => {
    const nextFilter = btn.dataset.filter as FilterMode;
    currentFilter = nextFilter;
    if (nextFilter === "auto_resolved" || nextFilter === "resolved") {
      archiveOpen = true;
    }
    render();
  });
}

// Register all MCP App event handlers BEFORE calling app.connect()
app.ontoolinput = ({ arguments: args }) => {
  hasReceivedToolInput = true;
  applyFilterArgs(args);
  if (!hasReceivedToolResult) {
    showStatus("의사결정 허브 데이터를 불러오는 중...", "info");
  } else {
    render();
  }
};

app.ontoolresult = (result) => {
  hasReceivedToolResult = true;
  const payload = extractPayloadFromResult(result);
  if (payload?.activeFilter) {
    applyFilterArgs(payload.activeFilter as Record<string, unknown>);
  }
  if (result.isError || !payload || payload.ok === false) {
    showStatus(payload?.error || "도구 실행 중 오류가 발생했습니다.", "error");
    if (payload) {
      currentPayload = payload;
      render();
    }
    return;
  }
  currentPayload = payload;
  showStatus("");
  render();
};

app.ontoolcancelled = ({ reason }) => {
  setRefreshingState(false);
  showStatus(
    reason ? `작업이 취소되었습니다: ${reason}` : "작업이 취소되었습니다.",
    "info",
  );
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function bootstrap(): Promise<void> {
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    const caps = app.getHostCapabilities();
    canSendMessage = Boolean(caps?.message);
    if (currentPayload) {
      render();
    }

    // If opened directly (e.g. aux_pane/global or no pushed toolresult), fetch via app-only tool
    const delayMs = hasReceivedToolInput ? 1800 : 150;
    window.setTimeout(() => {
      if (!hasReceivedToolResult && !isRefreshing) {
        void loadDecisions(true);
      }
    }, delayMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showStatus(`MCP App 초기화 오류: ${msg}`, "error");
  }
}

void bootstrap();
