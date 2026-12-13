import { store, subscribe, isEffectivelyTrashed } from "../state/store.js";
import { updateNoteContent, togglePinNote, trashNote } from "../services/noteService.js";
import { openManageLockModal } from "./lockModal.js";
import { showToast } from "./homeView.js";
import {
  DEFAULT_FONT_SIZE,
  MIN_FONT_SIZE,
  MAX_FONT_SIZE,
  FONT_SIZE_STEP,
  escapeHtml,
  clampFontSize,
  normalizeColor,
  getContrastTextColor,
  getSelectionRangeIn,
  isSelectionTouchingExplanationHeader,
  isRangeCrossingExplanationBoundary,
  isFullNoteSelected,
  placeCaretInside,
  toggleExplanationBlock,
  syncExplanationBlocks,
  normalizeEditorDom,
  sanitizeHtmlForSave,
  extractPlainText
} from "../editor/domModel.js";
import {
  CUSTOM_TEXT_COLORS_KEY,
  CUSTOM_HIGHLIGHT_COLORS_KEY,
  loadCustomColors,
  saveCustomColor,
  removeCustomColor,
  renderCustomSwatches,
  getActiveFormat,
  resetActiveFormat,
  hasAnyActiveFormat,
  syncActiveFormatFromSelection,
  ensureCaretMatchesActiveFormat,
  pruneOrphanFormatAnchors,
  toggleSemanticMark,
  applyTextColorToSelection,
  applyHighlightColorToSelection,
  clearAllInlineFormatting,
  applyNoteFontSize,
  upgradeLegacyPixelSpansToEm,
  getSelectionFontSizeBounds,
  adjustSelectionFontSize
} from "../editor/inlineEngine.js";
import { insertSanitizedClipboard } from "../editor/clipboardEngine.js";
import {
  getSelectionBlockState,
  setHeadingAtSelection,
  toggleListAtSelection,
  toggleChecklistAtSelection,
  handleTabAction,
  insertDividerAtCursor,
  insertExplanationAtCursor,
  handleEnterAction,
  handleBackspaceAction,
  handleDeleteAction,
  tryHandleMarkdownSpaceShortcut
} from "../editor/blockEngine.js";
import { createHistoryManager } from "../editor/historyEngine.js";

const DRAFT_PREFIX = "nv_draft_";

let currentNoteId = null;
let currentNoteFontSize = DEFAULT_FONT_SIZE;
let isEditMode = false;
let draftTimer = null;
let saveStatusFallbackTimer = null;
let isDirty = false;
let savedRange = null;
let activePopover = null; // "text" | "highlight" | null
let onCloseCallback = null;
let editorHeaderObserver = null;
let preserveFormatOnNextLine = false;
let lastSyncedUpdatedAtMs = 0;
let lastLocalSaveSignature = "";
let savedContentSignature = "";
let keydownHandledGuard = null;
let keydownGuardTimer = null;

const history = createHistoryManager({
  getBodyEl: () => document.getElementById("editor-body"),
  getTitleEl: () => document.getElementById("editor-title"),
  getFontSize: () => currentNoteFontSize,
  onRestoreSnapshot: (snap) => {
    const titleEl = document.getElementById("editor-title");
    const bodyEl = document.getElementById("editor-body");
    if (!bodyEl) return;

    if (titleEl && typeof snap.title === "string" && titleEl.value !== snap.title) {
      titleEl.value = snap.title;
    }
    currentNoteFontSize = clampFontSize(snap.fontSize);
    applyNoteFontSize(bodyEl, currentNoteFontSize);
    bodyEl.innerHTML = snap.html;
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
  },
  onButtonsChange: ({ canUndo, canRedo }) => {
    const undoBtn = document.getElementById("editor-undo-btn");
    const redoBtn = document.getElementById("editor-redo-btn");
    if (undoBtn) undoBtn.disabled = !canUndo;
    if (redoBtn) redoBtn.disabled = !canRedo;
  }
});

// Exposed for safe PWA SW updates (never reloads mid-edit)
window.__nvHasUnsavedEdits = () => Boolean(currentNoteId && isDirty);

/* ---------- Local Auto-Draft Storage (Survives Mobile App Switching) ---------- */

function getDraftKey(uid, noteId) {
  if (!uid || !noteId) return null;
  return `${DRAFT_PREFIX}${uid}_${noteId}`;
}

function loadLocalDraft(uid, noteId) {
  const key = getDraftKey(uid, noteId);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.contentHtml !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeLocalDraft(uid, noteId, payload) {
  const key = getDraftKey(uid, noteId);
  if (!key) return false;
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        title: payload.title,
        contentHtml: payload.contentHtml,
        fontSize: payload.fontSize,
        updatedAt: Date.now()
      })
    );
    return true;
  } catch {
    return false;
  }
}

function clearLocalDraft(uid, noteId) {
  const key = getDraftKey(uid, noteId);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

export function clearAllLocalDrafts() {
  try {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(DRAFT_PREFIX)) toRemove.push(k);
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore storage errors
  }
}

export function clearLockedLocalDrafts(uid, notes = []) {
  if (!uid) return;
  notes.forEach((n) => {
    if (n.lockHash) {
      clearLocalDraft(uid, n.id);
    }
  });
}

/* ---------- Core Helpers ---------- */

function setKeydownGuard(kind) {
  keydownHandledGuard = kind;
  if (keydownGuardTimer) clearTimeout(keydownGuardTimer);
  keydownGuardTimer = setTimeout(() => {
    keydownHandledGuard = null;
  }, 50);
}

function consumeKeydownGuard(kind) {
  if (keydownHandledGuard === kind) {
    keydownHandledGuard = null;
    if (keydownGuardTimer) {
      clearTimeout(keydownGuardTimer);
      keydownGuardTimer = null;
    }
    return true;
  }
  return false;
}

function getCurrentNote() {
  return store.notes.find((n) => n.id === currentNoteId) || null;
}

function buildContentSignature(title, fontSize, contentHtml) {
  return `${(title || "Untitled note").trim()}|${clampFontSize(fontSize)}|${contentHtml || ""}`;
}

function buildSignatureFromRawNote(note) {
  const temp = document.createElement("div");
  temp.innerHTML = note.contentHtml || "";
  normalizeEditorDom(temp, { isEditMode: false, preserveSelection: false });
  temp.querySelectorAll(".explanation-block").forEach((block) => {
    block.classList.add("is-collapsed");
    block.setAttribute("data-collapsed", "true");
    const icon = block.querySelector(".explanation-toggle-icon");
    if (icon) icon.textContent = "▸";
    const label = block.querySelector(".explanation-label");
    if (label) {
      const cleaned = (label.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
      label.textContent = cleaned || "Explanation";
      label.setAttribute("contenteditable", "false");
    }
    const expBody = block.querySelector(".explanation-body");
    if (expBody) {
      expBody.setAttribute("contenteditable", "false");
      expBody.classList.remove("is-empty");
    }
  });
  const normalizedHtml = sanitizeHtmlForSave(temp.innerHTML);
  return buildContentSignature(note.title, note.fontSize, normalizedHtml);
}

function setSaveStatus(text) {
  const el = document.getElementById("editor-save-status");
  if (el) el.textContent = text;
}

function updateSaveButtonUI() {
  const saveBtn = document.getElementById("editor-save-btn");
  if (!saveBtn) return;

  saveBtn.classList.toggle("hidden", !isEditMode);
  if (!isEditMode) return;

  saveBtn.disabled = !isDirty;
  saveBtn.className = `btn ${isDirty ? "btn-primary" : "btn-ghost"} btn-pill`;
  saveBtn.title = isDirty ? "Save changes & keep editing (Ctrl+S)" : "All changes saved";
}

function captureCurrentPayload() {
  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  if (!titleEl || !bodyEl) return null;
  return buildSavePayload(titleEl, bodyEl);
}

function syncDraftAndDirtyNow() {
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (!currentNoteId || !isEditMode) return false;

  const payload = captureCurrentPayload();
  if (!payload) return false;

  const currentSig = buildContentSignature(payload.title, payload.fontSize, payload.contentHtml);
  isDirty = currentSig !== savedContentSignature;

  if (isDirty) {
    const wrote = writeLocalDraft(store.user?.uid, currentNoteId, payload);
    setSaveStatus(wrote ? "Draft saved" : "Unsaved");
  } else {
    clearLocalDraft(store.user?.uid, currentNoteId);
    setSaveStatus("Saved");
  }

  updateSaveButtonUI();
  return isDirty;
}

function markDirty() {
  if (!isEditMode) return;
  isDirty = true;
  setSaveStatus("Unsaved...");
  updateSaveButtonUI();

  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    syncDraftAndDirtyNow();
  }, 500);
}

export function hasUnsavedEditorChanges() {
  if (!currentNoteId || !isEditMode) return false;
  return syncDraftAndDirtyNow();
}

export function getActiveEditorNoteId() {
  return currentNoteId;
}

function saveSelection() {
  const body = document.getElementById("editor-body");
  const range = getSelectionRangeIn(body);
  if (range) {
    savedRange = range.cloneRange();
  }
}

function restoreSelection() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;
  if (!body.contains(document.activeElement)) {
    body.focus();
  }
  if (
    savedRange &&
    savedRange.startContainer.isConnected &&
    savedRange.endContainer.isConnected &&
    body.contains(savedRange.startContainer) &&
    body.contains(savedRange.endContainer)
  ) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
}

function updateNoteStats() {
  const bodyEl = document.getElementById("editor-body");
  const statsEl = document.getElementById("editor-stats");
  if (!bodyEl || !statsEl) return;

  const plain = extractPlainText(bodyEl);
  const cleanWords = plain.replace(/[☐☑]/g, " ").trim();
  const words = cleanWords ? cleanWords.split(/\s+/).length : 0;

  const boxes = bodyEl.querySelectorAll(".checklist-box");
  const parts = [`${words} ${words === 1 ? "word" : "words"}`];
  if (boxes.length > 0) {
    let checked = 0;
    boxes.forEach((b) => {
      if (b.checked || b.hasAttribute("checked")) checked++;
    });
    parts.push(`${checked}/${boxes.length} done`);
  }

  statsEl.textContent = parts.join(" · ");
}

function updateToolbarIndicators() {
  const toolbar = document.getElementById("editor-toolbar");
  const bodyEl = document.getElementById("editor-body");
  if (!toolbar || !bodyEl) return;

  const fmt = getActiveFormat();

  ["bold", "italic", "underline", "strikeThrough"].forEach((cmd) => {
    const btn = toolbar.querySelector(`[data-cmd="${cmd}"]`);
    if (btn) btn.classList.toggle("active", Boolean(fmt[cmd]));
  });

  const textBtn = document.getElementById("open-text-color-btn");
  const textInd = document.getElementById("text-color-indicator");
  const hasTextColor = Boolean(fmt.foreColor);
  if (textBtn) textBtn.classList.toggle("active", hasTextColor);
  if (textInd) {
    textInd.style.background = fmt.foreColor || "var(--text-muted)";
  }
  const activeForeNorm = normalizeColor(fmt.foreColor);
  toolbar.querySelectorAll("[data-text-color]").forEach((swatch) => {
    const val = swatch.dataset.textColor;
    const selected = hasTextColor
      ? normalizeColor(val) === activeForeNorm
      : val === "default";
    swatch.classList.toggle("selected", selected);
  });

  const hlBtn = document.getElementById("open-highlight-btn");
  const hlInd = document.getElementById("highlight-indicator");
  const hasHl = Boolean(fmt.hiliteColor);
  if (hlBtn) hlBtn.classList.toggle("active", hasHl);
  if (hlInd) {
    hlInd.style.background = fmt.hiliteColor || "transparent";
    hlInd.style.color = hasHl ? getContrastTextColor(fmt.hiliteColor) : "var(--text)";
    hlInd.classList.toggle("is-none", !hasHl);
  }
  const activeHlNorm = normalizeColor(fmt.hiliteColor);
  toolbar.querySelectorAll("[data-highlight-color]").forEach((swatch) => {
    const val = swatch.dataset.highlightColor;
    const selected = hasHl
      ? normalizeColor(val) === activeHlNorm
      : val === "transparent";
    swatch.classList.toggle("selected", selected);
  });

  const blockState = getSelectionBlockState(bodyEl);
  toolbar.querySelectorAll('[data-cmd="formatBlock"]').forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.val === blockState.blockTag);
  });
  toolbar.querySelector('[data-cmd="insertUnorderedList"]')?.classList.toggle("active", blockState.inUl);
  toolbar.querySelector('[data-cmd="insertOrderedList"]')?.classList.toggle("active", blockState.inOl);
  document.getElementById("insert-checklist-btn")?.classList.toggle("active", blockState.allChecklist);

  const sizeBounds = getSelectionFontSizeBounds(bodyEl, currentNoteFontSize);
  const sizeResetBtn = document.getElementById("font-size-reset-btn");
  const sizeDecBtn = document.getElementById("font-size-dec-btn");
  const sizeIncBtn = document.getElementById("font-size-inc-btn");
  if (sizeResetBtn) {
    sizeResetBtn.textContent = `${sizeBounds.display}`;
    sizeResetBtn.classList.toggle("active", sizeBounds.display !== DEFAULT_FONT_SIZE);
  }
  if (sizeDecBtn) sizeDecBtn.disabled = sizeBounds.max <= MIN_FONT_SIZE;
  if (sizeIncBtn) sizeIncBtn.disabled = sizeBounds.min >= MAX_FONT_SIZE;
}

function finalizeMutation(bodyEl, { pushHistory = true, carryFormat = false } = {}) {
  saveSelection();
  if (carryFormat && hasAnyActiveFormat()) {
    preserveFormatOnNextLine = true;
    requestAnimationFrame(() => {
      preserveFormatOnNextLine = false;
      ensureCaretMatchesActiveFormat(bodyEl);
      saveSelection();
      updateToolbarIndicators();
    });
  } else {
    syncActiveFormatFromSelection(bodyEl);
  }
  if (pushHistory) history.push();
  updateToolbarIndicators();
  updateNoteStats();
  markDirty();
}

function adjustTextSize(delta) {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode) return;

  restoreSelection();
  if (isSelectionTouchingExplanationHeader(bodyEl)) return;

  const range = getSelectionRangeIn(bodyEl);
  if (range && !range.collapsed) {
    history.push();
    const changed = adjustSelectionFontSize(bodyEl, delta, currentNoteFontSize);
    if (!changed) return;
    finalizeMutation(bodyEl);
    return;
  }

  const nextNoteSize =
    delta === 0 ? DEFAULT_FONT_SIZE : clampFontSize(currentNoteFontSize + delta);
  if (nextNoteSize === currentNoteFontSize) return;

  history.push();
  upgradeLegacyPixelSpansToEm(bodyEl, currentNoteFontSize);
  currentNoteFontSize = nextNoteSize;
  applyNoteFontSize(bodyEl, currentNoteFontSize);
  finalizeMutation(bodyEl);
}

function handleToggleInline(cmd) {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode) return;

  if (!bodyEl.contains(document.activeElement)) {
    restoreSelection();
  }
  if (isSelectionTouchingExplanationHeader(bodyEl)) return;

  const range = getSelectionRangeIn(bodyEl);
  const isRangeOp = Boolean(range && !range.collapsed);
  if (isRangeOp) history.push();

  const ok = toggleSemanticMark(bodyEl, cmd);
  if (!ok) return;

  saveSelection();
  if (isRangeOp) history.push();
  updateToolbarIndicators();
  if (isRangeOp) markDirty();
}

/* ---------- Unsaved Changes Confirmation Modal (Back + Swipe Back) ---------- */

export function promptUnsavedChanges({ onDiscard, onSaveAndLeave }) {
  const modalRoot = document.getElementById("modal-root");
  if (!modalRoot) {
    onDiscard?.();
    return;
  }

  // Avoid flickering if user swipes back twice while prompt is already visible
  if (document.getElementById("unsaved-changes-modal")) return;

  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="active-modal">
      <div class="modal-card" id="unsaved-changes-modal">
        <h3>Unsaved changes</h3>
        <p class="muted">Your edits are backed up as a draft on this device, but not saved to the note yet.</p>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Keep editing</button>
          <button type="button" class="btn btn-ghost" id="modal-discard-btn" style="color: var(--danger-text);">Don't save</button>
          <button type="button" class="btn btn-primary" id="modal-save-leave-btn">Save &amp; leave</button>
        </div>
      </div>
    </div>
  `;

  const close = () => {
    modalRoot.innerHTML = "";
  };

  document.getElementById("modal-cancel-btn")?.addEventListener("click", close);
  document.getElementById("active-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "active-modal") close();
  });
  document.getElementById("modal-discard-btn")?.addEventListener("click", () => {
    close();
    onDiscard?.();
  });
  document.getElementById("modal-save-leave-btn")?.addEventListener("click", () => {
    close();
    onSaveAndLeave?.();
  });

  document.getElementById("modal-save-leave-btn")?.focus();
}

/* ---------- Persistence & Multi-Device Sync ---------- */

function buildSavePayload(titleEl, bodyEl) {
  const title = titleEl.value.trim() || "Untitled note";
  const saveClone = bodyEl.cloneNode(true);
  saveClone.querySelectorAll(".explanation-block").forEach((block) => {
    block.classList.add("is-collapsed");
    block.setAttribute("data-collapsed", "true");
    const icon = block.querySelector(".explanation-toggle-icon");
    if (icon) icon.textContent = "▸";
    const label = block.querySelector(".explanation-label");
    if (label) {
      const cleaned = (label.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
      label.textContent = cleaned || "Explanation";
      label.setAttribute("contenteditable", "false");
    }
    const expBody = block.querySelector(".explanation-body");
    if (expBody) {
      expBody.setAttribute("contenteditable", "false");
      expBody.classList.remove("is-empty");
    }
  });
  const contentHtml = sanitizeHtmlForSave(saveClone.innerHTML);
  const plainText = extractPlainText(bodyEl);
  return { title, contentHtml, plainText, fontSize: currentNoteFontSize };
}

function persistNoteNow() {
  if (!currentNoteId || !store.user) return;
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (saveStatusFallbackTimer) {
    clearTimeout(saveStatusFallbackTimer);
    saveStatusFallbackTimer = null;
  }

  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  if (!titleEl || !bodyEl) return;

  const noteId = currentNoteId;
  const uid = store.user.uid;
  const payload = buildSavePayload(titleEl, bodyEl);
  const sig = buildContentSignature(payload.title, payload.fontSize, payload.contentHtml);
  lastLocalSaveSignature = sig;
  savedContentSignature = sig;
  isDirty = false;
  clearLocalDraft(uid, noteId);
  updateSaveButtonUI();

  const writePromise = updateNoteContent(uid, noteId, payload);

  if (!navigator.onLine) {
    setSaveStatus("Saved offline");
    writePromise.catch((err) => console.error("Offline sync error:", err));
    return;
  }

  setSaveStatus("Saving...");
  saveStatusFallbackTimer = setTimeout(() => {
    if (currentNoteId === noteId && !isDirty) {
      setSaveStatus("Saved locally");
    }
  }, 3000);

  writePromise
    .then(() => {
      if (saveStatusFallbackTimer) {
        clearTimeout(saveStatusFallbackTimer);
        saveStatusFallbackTimer = null;
      }
      if (currentNoteId === noteId && !isDirty) {
        setSaveStatus("Saved");
      }
    })
    .catch((err) => {
      if (saveStatusFallbackTimer) {
        clearTimeout(saveStatusFallbackTimer);
        saveStatusFallbackTimer = null;
      }
      console.error("Save error:", err);
      if (currentNoteId === noteId) {
        setSaveStatus("Saved offline");
      }
    });
}

function syncRemoteNoteIfSafe() {
  const note = getCurrentNote();

  // If the note was deleted or trashed on another device while open, exit cleanly
  if (!note || isEffectivelyTrashed(note, false)) {
    if (currentNoteId) {
      clearLocalDraft(store.user?.uid, currentNoteId);
      teardownEditorState();
      showToast("This note was moved to Trash or deleted.");
      if (onCloseCallback) onCloseCallback();
    }
    return;
  }

  updateHeaderActionButtons();

  // Never overwrite local unsaved draft
  if (isDirty) return;
  if ((note.updatedAtMs || 0) <= lastSyncedUpdatedAtMs) return;

  const remoteSize = clampFontSize(note.fontSize);
  const remoteSig = buildContentSignature(note.title, remoteSize, note.contentHtml || "");
  lastSyncedUpdatedAtMs = note.updatedAtMs || Date.now();

  if (remoteSig === lastLocalSaveSignature) return;

  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  if (!titleEl || !bodyEl) return;

  const activelyTyping =
    isEditMode &&
    (document.activeElement === titleEl || bodyEl.contains(document.activeElement));
  if (activelyTyping) return;

  titleEl.value = note.title || "";
  currentNoteFontSize = remoteSize;
  applyNoteFontSize(bodyEl, currentNoteFontSize);
  bodyEl.innerHTML = note.contentHtml || "";
  normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
  syncExplanationBlocks(bodyEl, !isEditMode, isEditMode);
  lastLocalSaveSignature = remoteSig;
  const freshPayload = captureCurrentPayload();
  if (freshPayload) {
    savedContentSignature = buildContentSignature(
      freshPayload.title,
      freshPayload.fontSize,
      freshPayload.contentHtml
    );
  }
  history.reset();
  updateNoteStats();
}

/* ---------- Popover Positioning ---------- */

function closePopovers() {
  activePopover = null;
  document.getElementById("text-color-popover")?.classList.add("hidden");
  document.getElementById("highlight-color-popover")?.classList.add("hidden");
}

function openPopoverAlignedTo(popoverId, triggerBtnId) {
  const popover = document.getElementById(popoverId);
  const trigger = document.getElementById(triggerBtnId);
  const toolbar = document.getElementById("editor-toolbar");
  if (!popover || !trigger || !toolbar) return;

  popover.classList.remove("hidden");

  const toolbarRect = toolbar.getBoundingClientRect();
  const btnRect = trigger.getBoundingClientRect();
  const popWidth = popover.offsetWidth || 200;
  const maxLeft = Math.max(6, toolbarRect.width - popWidth - 6);
  const desiredLeft = btnRect.left - toolbarRect.left;
  const clampedLeft = Math.max(6, Math.min(desiredLeft, maxLeft));

  popover.style.left = `${clampedLeft}px`;
}

/* ---------- Mode, Header & Lifecycle ---------- */

function applyEditModeUI(focusBody = false) {
  const shell = document.getElementById("editor-shell");
  const toolbar = document.getElementById("editor-toolbar");
  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  const modeBtn = document.getElementById("editor-mode-btn");
  if (!shell || !toolbar || !titleEl || !bodyEl || !modeBtn) return;

  closePopovers();

  shell.classList.toggle("is-read-mode", !isEditMode);
  toolbar.classList.toggle("hidden", !isEditMode);

  titleEl.readOnly = !isEditMode;
  titleEl.tabIndex = isEditMode ? 0 : -1;
  bodyEl.setAttribute("contenteditable", String(isEditMode));

  if (!isEditMode) {
    pruneOrphanFormatAnchors(bodyEl);
    normalizeEditorDom(bodyEl, { isEditMode: false, preserveSelection: false });
    syncExplanationBlocks(bodyEl, true, false);
  } else {
    normalizeEditorDom(bodyEl, { isEditMode: true, preserveSelection: false });
    if (!isDirty) {
      const payload = captureCurrentPayload();
      if (payload) {
        savedContentSignature = buildContentSignature(
          payload.title,
          payload.fontSize,
          payload.contentHtml
        );
      }
    }
    if (!history.hasEntries()) {
      history.reset();
    }
  }

  if (isEditMode) {
    modeBtn.innerHTML = `<span>✓</span><span class="btn-label">Done</span>`;
    modeBtn.className = "btn btn-ghost btn-pill";
    modeBtn.title = "Save & return to Read Mode";
    if (focusBody) {
      bodyEl.focus();
      placeCaretInside(bodyEl, true);
      saveSelection();
      syncActiveFormatFromSelection(bodyEl);
    }
    updateToolbarIndicators();
  } else {
    modeBtn.innerHTML = `<span>✏️</span><span>Edit</span>`;
    modeBtn.className = "btn btn-ghost btn-pill";
    modeBtn.title = "Edit note";
    titleEl.blur();
    bodyEl.blur();
  }

  updateSaveButtonUI();
  updateNoteStats();
}

function updateHeaderActionButtons() {
  const note = getCurrentNote();
  const pinBtn = document.getElementById("editor-pin-btn");
  const lockBtn = document.getElementById("editor-lock-btn");
  if (!note) return;

  if (pinBtn) {
    pinBtn.innerHTML = `<span>📌</span><span class="btn-label">${note.isPinned ? "Pinned" : "Pin"}</span>`;
    pinBtn.classList.toggle("active", Boolean(note.isPinned));
    pinBtn.title = note.isPinned ? "Unpin note" : "Pin note";
  }
  if (lockBtn) {
    lockBtn.innerHTML = `<span>${note.lockHash ? "🔒" : "🔓"}</span><span class="btn-label">${note.lockHash ? "Locked" : "Lock"}</span>`;
    lockBtn.classList.toggle("active", Boolean(note.lockHash));
    lockBtn.title = note.lockHash ? "Manage lock" : "Lock note";
  }
}

function syncEditorHeaderHeight() {
  const header = document.querySelector("#editor-shell .editor-header");
  if (!header) return;
  const h = header.getBoundingClientRect().height;
  if (h > 0) {
    document.documentElement.style.setProperty("--editor-header-height", `${h}px`);
  }
}

function observeEditorHeaderHeight() {
  if (editorHeaderObserver) {
    editorHeaderObserver.disconnect();
    editorHeaderObserver = null;
  }
  const header = document.querySelector("#editor-shell .editor-header");
  if (!header) return;
  syncEditorHeaderHeight();
  if (typeof ResizeObserver !== "undefined") {
    editorHeaderObserver = new ResizeObserver(syncEditorHeaderHeight);
    editorHeaderObserver.observe(header);
  }
}

function teardownEditorState() {
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (saveStatusFallbackTimer) {
    clearTimeout(saveStatusFallbackTimer);
    saveStatusFallbackTimer = null;
  }
  if (keydownGuardTimer) {
    clearTimeout(keydownGuardTimer);
    keydownGuardTimer = null;
  }
  if (editorHeaderObserver) {
    editorHeaderObserver.disconnect();
    editorHeaderObserver = null;
  }
  document.body.classList.remove("editor-open");
  currentNoteId = null;
  isEditMode = false;
  isDirty = false;
  savedRange = null;
  activePopover = null;
  preserveFormatOnNextLine = false;
  lastSyncedUpdatedAtMs = 0;
  lastLocalSaveSignature = "";
  savedContentSignature = "";
  keydownHandledGuard = null;
  resetActiveFormat();
  history.clear();
  const container = document.getElementById("editor-view");
  if (container) container.innerHTML = "";
}

function renderEditorShell(note, restoredDraft = null) {
  const container = document.getElementById("editor-view");
  document.body.classList.add("editor-open");

  const displayTitle = restoredDraft ? restoredDraft.title : note.title || "";
  const displayHtml = restoredDraft ? restoredDraft.contentHtml : note.contentHtml || "";

  container.innerHTML = `
    <div id="editor-shell" class="editor-shell ${isEditMode ? "" : "is-read-mode"}">
      <div class="editor-header">
        <div class="editor-header-left">
          <button type="button" class="btn btn-ghost btn-pill" id="editor-back-btn" title="Back">← <span class="btn-label">Back</span></button>
          <span id="editor-save-status" class="save-status">${restoredDraft ? "Draft saved" : "Saved"}</span>
        </div>
        <div class="editor-header-right">
          <button type="button" class="btn btn-ghost btn-pill ${isEditMode ? "" : "hidden"}" id="editor-save-btn" title="Save changes & keep editing (Ctrl+S)" disabled>
            <span class="btn-icon-desktop">💾</span><span>Save</span>
          </button>
          <button type="button" class="btn btn-ghost btn-pill" id="editor-mode-btn">
            ${isEditMode ? `<span>✓</span><span class="btn-label">Done</span>` : `<span>✏️</span><span>Edit</span>`}
          </button>
          <button type="button" class="btn btn-ghost btn-pill ${note.isPinned ? "active" : ""}" id="editor-pin-btn" title="${note.isPinned ? "Unpin note" : "Pin note"}">
            <span>📌</span><span class="btn-label">${note.isPinned ? "Pinned" : "Pin"}</span>
          </button>
          <button type="button" class="btn btn-ghost btn-pill ${note.lockHash ? "active" : ""}" id="editor-lock-btn" title="${note.lockHash ? "Manage lock" : "Lock note"}">
            <span>${note.lockHash ? "🔒" : "🔓"}</span><span class="btn-label">${note.lockHash ? "Locked" : "Lock"}</span>
          </button>
          <button type="button" class="btn btn-ghost btn-pill" id="editor-trash-btn" style="color: var(--danger-text);" title="Move to Trash" aria-label="Move to Trash">
            🗑️
          </button>
        </div>
      </div>

      <input
        id="editor-title"
        type="text"
        class="editor-title-input"
        placeholder="Note title..."
        value="${escapeHtml(displayTitle)}"
      />

      <div class="editor-toolbar ${isEditMode ? "" : "hidden"}" id="editor-toolbar">
        <div class="editor-toolbar-scroll" id="editor-toolbar-scroll">
          <div class="toolbar-group">
            <button type="button" class="tool-btn" id="editor-undo-btn" title="Undo (Ctrl+Z)" disabled>↶</button>
            <button type="button" class="tool-btn" id="editor-redo-btn" title="Redo (Ctrl+Y)" disabled>↷</button>
          </div>

          <div class="toolbar-group">
            <button type="button" class="tool-btn" data-cmd="formatBlock" data-val="H1" title="Heading 1">H1</button>
            <button type="button" class="tool-btn" data-cmd="formatBlock" data-val="H2" title="Heading 2">H2</button>
            <button type="button" class="tool-btn" data-cmd="formatBlock" data-val="P" title="Normal text">P</button>
          </div>

          <div class="toolbar-group">
            <button type="button" class="tool-btn" id="font-size-dec-btn" title="Decrease text size">A−</button>
            <button type="button" class="tool-btn font-size-badge" id="font-size-reset-btn" title="Reset text size">16</button>
            <button type="button" class="tool-btn" id="font-size-inc-btn" title="Increase text size">A+</button>
          </div>

          <div class="toolbar-group">
            <button type="button" class="tool-btn" data-cmd="bold" title="Bold (Ctrl+B)"><strong>B</strong></button>
            <button type="button" class="tool-btn" data-cmd="italic" title="Italic (Ctrl+I)"><em>I</em></button>
            <button type="button" class="tool-btn" data-cmd="underline" title="Underline (Ctrl+U)"><u>U</u></button>
            <button type="button" class="tool-btn" data-cmd="strikeThrough" title="Strikethrough"><s>S</s></button>
          </div>

          <div class="toolbar-group">
            <button type="button" class="tool-btn" id="open-text-color-btn" title="Text colour">
              <span style="display:flex;flex-direction:column;align-items:center;line-height:1;">
                <span>A</span>
                <span id="text-color-indicator" class="color-indicator"></span>
              </span>
            </button>

            <button type="button" class="tool-btn" id="open-highlight-btn" title="Highlight colour">
              <span id="highlight-indicator" class="highlight-indicator is-none">H</span>
            </button>
          </div>

          <div class="toolbar-group">
            <button type="button" class="tool-btn" data-cmd="insertUnorderedList" title="Bullet list">• List</button>
            <button type="button" class="tool-btn" data-cmd="insertOrderedList" title="Numbered list">1. List</button>
            <button type="button" class="tool-btn" id="insert-checklist-btn" title="Toggle checklist">☑ Checklist</button>
            <button type="button" class="tool-btn" id="insert-explanation-btn" title="Add collapsible explanation">> Explain</button>
            <button type="button" class="tool-btn" id="insert-divider-btn" title="Insert divider line">— Divider</button>
          </div>

          <div class="toolbar-group">
            <button type="button" class="tool-btn" data-cmd="removeFormat" title="Clear formatting">Tx</button>
          </div>
        </div>

        <div id="text-color-popover" class="color-popover hidden">
          <button
            type="button"
            class="swatch-btn"
            data-text-color="default"
            title="Default text colour"
          >✕</button>
          <label class="swatch-btn color-add-btn" title="Pick a colour">
            <span>+</span>
            <input
              type="color"
              id="custom-text-color-input"
              class="color-native-input"
              value="${loadCustomColors(CUSTOM_TEXT_COLORS_KEY)[0] || "#38bdf8"}"
              aria-label="Pick custom text colour"
            />
          </label>
          <span id="text-color-divider" class="color-bar-divider hidden"></span>
          <div id="custom-text-swatches" class="color-bar-scroll hidden"></div>
        </div>

        <div id="highlight-color-popover" class="color-popover hidden">
          <button
            type="button"
            class="swatch-btn"
            data-highlight-color="transparent"
            title="No highlight"
          >✕</button>
          <label class="swatch-btn color-add-btn" title="Pick a highlight colour">
            <span>+</span>
            <input
              type="color"
              id="custom-highlight-color-input"
              class="color-native-input"
              value="${loadCustomColors(CUSTOM_HIGHLIGHT_COLORS_KEY)[0] || "#fde047"}"
              aria-label="Pick custom highlight colour"
            />
          </label>
          <span id="highlight-color-divider" class="color-bar-divider hidden"></span>
          <div id="custom-highlight-swatches" class="color-bar-scroll hidden"></div>
        </div>
      </div>

      <div
        id="editor-body"
        class="editor-body"
        contenteditable="${isEditMode}"
        data-placeholder="Start writing your thoughts, notes, or checklists..."
      ></div>

      <div class="editor-footer-stats" id="editor-stats"></div>
    </div>
  `;

  const bodyEl = document.getElementById("editor-body");
  applyNoteFontSize(bodyEl, currentNoteFontSize);
  bodyEl.innerHTML = displayHtml;
  normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
  history.reset();
  renderCustomSwatches("custom-text-swatches", "text-color-divider", CUSTOM_TEXT_COLORS_KEY, "data-text-color");
  renderCustomSwatches("custom-highlight-swatches", "highlight-color-divider", CUSTOM_HIGHLIGHT_COLORS_KEY, "data-highlight-color");
  attachEditorEvents();
  applyEditModeUI(isEditMode);
  observeEditorHeaderHeight();
  updateToolbarIndicators();
  updateNoteStats();

  if (restoredDraft) {
    showToast("Unsaved draft restored");
  }
}

function attachEditorEvents() {
  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  const toolbar = document.getElementById("editor-toolbar");
  const toolbarScroll = document.getElementById("editor-toolbar-scroll");

  let longPressTimer = null;
  let suppressNextSwatchClick = false;

  titleEl.addEventListener("input", () => {
    if (!isEditMode || history.isApplying()) return;
    history.schedule("insert");
    markDirty();
  });

  toolbarScroll?.addEventListener(
    "scroll",
    () => {
      if (activePopover) closePopovers();
    },
    { passive: true }
  );

  const mutationCallbacks = {
    onBeforeMutate: () => history.push(),
    onAfterMutate: ({ carryFormat = false, deferFormat = false } = {}) => {
      if (deferFormat) {
        if (hasAnyActiveFormat()) {
          preserveFormatOnNextLine = true;
          requestAnimationFrame(() => {
            preserveFormatOnNextLine = false;
            ensureCaretMatchesActiveFormat(bodyEl);
            saveSelection();
            updateToolbarIndicators();
          });
        }
        return;
      }
      finalizeMutation(bodyEl, { pushHistory: true, carryFormat });
    }
  };

  bodyEl.addEventListener("beforeinput", (e) => {
    if (!isEditMode || history.isApplying()) return;

    const inputType = e.inputType || "";

    if (inputType === "insertParagraph" || inputType === "insertLineBreak") {
      if (consumeKeydownGuard("enter")) return;
      handleEnterAction(e, bodyEl, {
        isShift: inputType === "insertLineBreak",
        isEditMode,
        ...mutationCallbacks
      });
      return;
    }

    if (inputType === "deleteContentBackward") {
      if (consumeKeydownGuard("backspace")) return;
      handleBackspaceAction(e, bodyEl, { isEditMode, ...mutationCallbacks });
      return;
    }

    if (inputType === "deleteContentForward") {
      if (consumeKeydownGuard("delete")) return;
      handleDeleteAction(e, bodyEl, { isEditMode, ...mutationCallbacks });
      return;
    }

    if (inputType === "insertText" && e.data === " " && !e.isComposing) {
      if (tryHandleMarkdownSpaceShortcut(e, bodyEl, { isEditMode, ...mutationCallbacks })) {
        return;
      }
    }

    const range = getSelectionRangeIn(bodyEl);
    if (range && !range.collapsed) {
      if (isFullNoteSelected(range, bodyEl)) {
        if (inputType.startsWith("insert") || inputType.startsWith("delete")) {
          history.push();
          bodyEl.innerHTML = "";
          placeCaretInside(bodyEl, false);
        }
      } else if (isRangeCrossingExplanationBoundary(range, bodyEl)) {
        e.preventDefault();
        return;
      }
    }

    if (
      inputType === "insertText" &&
      !e.isComposing &&
      range &&
      range.collapsed &&
      hasAnyActiveFormat() &&
      !isSelectionTouchingExplanationHeader(bodyEl)
    ) {
      ensureCaretMatchesActiveFormat(bodyEl);
    }
  });

  bodyEl.addEventListener("input", (e) => {
    if (!isEditMode || history.isApplying()) return;
    if (!e.isComposing) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const node = sel.anchorNode;
        if (node && node.nodeType === 3 && node.nodeValue.includes("\u200B") && node.nodeValue.length > 1) {
          const pos = sel.anchorOffset;
          const before = node.nodeValue.slice(0, pos);
          const removedBefore = (before.match(/\u200B/g) || []).length;
          node.nodeValue = node.nodeValue.replace(/\u200B/g, "");
          const nextPos = Math.max(0, Math.min(pos - removedBefore, node.nodeValue.length));
          const r = document.createRange();
          r.setStart(node, nextPos);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
        }
      }
      if (
        bodyEl.querySelector(":scope > li, .checklist-text ul, .checklist-text ol, h1 h1, h1 h2, h2 h1, h2 h2")
      ) {
        normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      }
    }
    const kind = (e.inputType || "").startsWith("delete") ? "delete" : "insert";
    history.schedule(kind);
    updateNoteStats();
    markDirty();
  });

  bodyEl.addEventListener("compositionstart", () => {
    if (isEditMode && hasAnyActiveFormat() && !isSelectionTouchingExplanationHeader(bodyEl)) {
      ensureCaretMatchesActiveFormat(bodyEl);
    }
  });

  toolbar.addEventListener("mousedown", (e) => {
    if (e.target.closest("input, .color-add-btn")) {
      saveSelection();
      return;
    }
    if (e.target.closest(".color-bar-scroll") && !e.target.closest(".swatch-btn")) {
      saveSelection();
      return;
    }
    saveSelection();
    e.preventDefault();
  });

  function deleteSwatchElement(swatch) {
    if (!swatch) return;
    const textHex = swatch.dataset.textColor;
    const hlHex = swatch.dataset.highlightColor;
    if (textHex && textHex !== "default") {
      removeCustomColor(CUSTOM_TEXT_COLORS_KEY, textHex);
      renderCustomSwatches("custom-text-swatches", "text-color-divider", CUSTOM_TEXT_COLORS_KEY, "data-text-color");
      updateToolbarIndicators();
    } else if (hlHex && hlHex !== "transparent") {
      removeCustomColor(CUSTOM_HIGHLIGHT_COLORS_KEY, hlHex);
      renderCustomSwatches("custom-highlight-swatches", "highlight-color-divider", CUSTOM_HIGHLIGHT_COLORS_KEY, "data-highlight-color");
      updateToolbarIndicators();
    }
  }

  toolbar.addEventListener("contextmenu", (e) => {
    const swatch = e.target.closest(".color-bar-scroll .swatch-btn");
    if (!swatch) return;
    e.preventDefault();
    deleteSwatchElement(swatch);
  });

  toolbar.addEventListener(
    "touchstart",
    (e) => {
      saveSelection();
      const swatch = e.target.closest(".color-bar-scroll .swatch-btn");
      if (!swatch) return;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        suppressNextSwatchClick = true;
        deleteSwatchElement(swatch);
      }, 550);
    },
    { passive: true }
  );

  ["touchend", "touchmove", "touchcancel"].forEach((evt) => {
    toolbar.addEventListener(
      evt,
      () => {
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
      },
      { passive: true }
    );
  });

  function applyTextColor(val) {
    restoreSelection();
    if (isSelectionTouchingExplanationHeader(bodyEl)) {
      closePopovers();
      return;
    }

    if (val && val !== "default") {
      saveCustomColor(CUSTOM_TEXT_COLORS_KEY, val);
      renderCustomSwatches("custom-text-swatches", "text-color-divider", CUSTOM_TEXT_COLORS_KEY, "data-text-color");
      const input = document.getElementById("custom-text-color-input");
      if (input) input.value = val;
    }

    closePopovers();
    const range = getSelectionRangeIn(bodyEl);
    const isRangeOp = Boolean(range && !range.collapsed);
    if (isRangeOp) history.push();

    applyTextColorToSelection(bodyEl, val);
    saveSelection();
    if (isRangeOp) history.push();
    updateToolbarIndicators();
    if (isRangeOp) markDirty();
  }

  function applyHighlightColor(val) {
    restoreSelection();
    if (isSelectionTouchingExplanationHeader(bodyEl)) {
      closePopovers();
      return;
    }

    if (val && val !== "transparent") {
      saveCustomColor(CUSTOM_HIGHLIGHT_COLORS_KEY, val);
      renderCustomSwatches("custom-highlight-swatches", "highlight-color-divider", CUSTOM_HIGHLIGHT_COLORS_KEY, "data-highlight-color");
      const input = document.getElementById("custom-highlight-color-input");
      if (input) input.value = val;
    }

    closePopovers();
    const range = getSelectionRangeIn(bodyEl);
    const isRangeOp = Boolean(range && !range.collapsed);
    if (isRangeOp) history.push();

    applyHighlightColorToSelection(bodyEl, val);
    saveSelection();
    if (isRangeOp) history.push();
    updateToolbarIndicators();
    if (isRangeOp) markDirty();
  }

  toolbar.addEventListener("change", (e) => {
    if (!isEditMode) return;
    if (e.target.id === "custom-text-color-input") {
      applyTextColor(e.target.value);
    } else if (e.target.id === "custom-highlight-color-input") {
      applyHighlightColor(e.target.value);
    }
  });

  // Checkboxes: save immediately in Read Mode; auto-draft & wait for Save/Done in Edit Mode
  bodyEl.addEventListener("change", (e) => {
    if (!e.target.classList.contains("checklist-box")) return;
    const box = e.target;
    if (isEditMode) history.push();
    if (box.checked) {
      box.setAttribute("checked", "");
    } else {
      box.removeAttribute("checked");
    }
    box.closest(".checklist-item")?.classList.toggle("checked", box.checked);
    updateNoteStats();

    if (isEditMode) {
      history.push();
      markDirty();
    } else {
      if (history.hasEntries()) history.reset();
      persistNoteNow();
    }
  });

  bodyEl.addEventListener("focusout", (e) => {
    if (!isEditMode) return;
    const label = e.target?.closest?.(".explanation-label");
    if (label) {
      const cleaned = (label.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
      const nextText = cleaned || "Explanation";
      if (label.textContent !== nextText) {
        label.textContent = nextText;
        markDirty();
      }
      return;
    }
    pruneOrphanFormatAnchors(bodyEl);
  });

  bodyEl.addEventListener("keydown", (e) => {
    if (!isEditMode) return;

    const sel = window.getSelection();
    const anchor = sel?.rangeCount ? sel.anchorNode : null;
    const activeLabel = (anchor?.nodeType === 3 ? anchor.parentElement : anchor)?.closest?.(
      ".explanation-label"
    );

    if (activeLabel) {
      if (e.key === "Enter") {
        setKeydownGuard("enter");
        handleEnterAction(e, bodyEl, { isEditMode, ...mutationCallbacks });
        return;
      }
      if (e.key === "Tab") {
        handleTabAction(e, bodyEl, isEditMode);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        activeLabel.blur();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === "a") {
          e.preventDefault();
          const r = document.createRange();
          r.selectNodeContents(activeLabel);
          sel.removeAllRanges();
          sel.addRange(r);
          return;
        }
        if (k === "b" || k === "i" || k === "u") {
          e.preventDefault();
          return;
        }
      }
      return;
    }

    if (e.key === "Tab") {
      history.push();
      const changed = handleTabAction(e, bodyEl, isEditMode);
      if (changed) finalizeMutation(bodyEl);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b" || k === "i" || k === "u") {
        e.preventDefault();
        const cmdMap = { b: "bold", i: "italic", u: "underline" };
        handleToggleInline(cmdMap[k]);
        return;
      }
    }

    if (e.key === "Enter") {
      setKeydownGuard("enter");
      handleEnterAction(e, bodyEl, { isShift: e.shiftKey, isEditMode, ...mutationCallbacks });
      return;
    }

    if (e.key === "Backspace") {
      setKeydownGuard("backspace");
      handleBackspaceAction(e, bodyEl, { isEditMode, ...mutationCallbacks });
      return;
    }

    if (e.key === "Delete") {
      setKeydownGuard("delete");
      handleDeleteAction(e, bodyEl, { isEditMode, ...mutationCallbacks });
      return;
    }

    if (
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key.length === 1 &&
      sel &&
      sel.rangeCount > 0 &&
      sel.isCollapsed
    ) {
      ensureCaretMatchesActiveFormat(bodyEl);
    }
  });

  bodyEl.addEventListener("paste", (e) => {
    if (!isEditMode) return;
    e.preventDefault();
    history.push();

    const html = e.clipboardData?.getData("text/html") || "";
    const plainText = e.clipboardData?.getData("text/plain") || "";
    const ok = insertSanitizedClipboard(bodyEl, { html, plainText, isEditMode });
    if (ok) {
      finalizeMutation(bodyEl);
    }
  });

  bodyEl.addEventListener("drop", (e) => {
    if (!isEditMode) {
      e.preventDefault();
      return;
    }
    const html = e.dataTransfer?.getData("text/html") || "";
    const plainText = e.dataTransfer?.getData("text/plain") || "";
    if (!html && !plainText) return;

    e.preventDefault();

    let dropRange = null;
    if (document.caretRangeFromPoint) {
      dropRange = document.caretRangeFromPoint(e.clientX, e.clientY);
    } else if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(e.clientX, e.clientY);
      if (pos) {
        dropRange = document.createRange();
        dropRange.setStart(pos.offsetNode, pos.offset);
        dropRange.collapse(true);
      }
    }
    if (dropRange && bodyEl.contains(dropRange.startContainer)) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(dropRange);
    } else {
      restoreSelection();
    }

    history.push();
    const ok = insertSanitizedClipboard(bodyEl, { html, plainText, isEditMode });
    if (ok) {
      finalizeMutation(bodyEl);
    }
  });

  toolbar.addEventListener("click", (e) => {
    if (!isEditMode) return;

    if (e.target.closest("#editor-undo-btn")) {
      closePopovers();
      if (history.undo()) {
        saveSelection();
        syncActiveFormatFromSelection(bodyEl);
        updateToolbarIndicators();
        updateNoteStats();
        syncDraftAndDirtyNow();
      }
      return;
    }

    if (e.target.closest("#editor-redo-btn")) {
      closePopovers();
      if (history.redo()) {
        saveSelection();
        syncActiveFormatFromSelection(bodyEl);
        updateToolbarIndicators();
        updateNoteStats();
        syncDraftAndDirtyNow();
      }
      return;
    }

    if (e.target.closest("#font-size-dec-btn")) {
      closePopovers();
      adjustTextSize(-FONT_SIZE_STEP);
      return;
    }

    if (e.target.closest("#font-size-inc-btn")) {
      closePopovers();
      adjustTextSize(FONT_SIZE_STEP);
      return;
    }

    if (e.target.closest("#font-size-reset-btn")) {
      closePopovers();
      adjustTextSize(0);
      return;
    }

    const cmdBtn = e.target.closest("[data-cmd]");
    if (cmdBtn) {
      closePopovers();
      const cmd = cmdBtn.dataset.cmd;
      const val = cmdBtn.dataset.val || null;

      if (cmd === "bold" || cmd === "italic" || cmd === "underline" || cmd === "strikeThrough") {
        handleToggleInline(cmd);
        return;
      }

      if (!bodyEl.contains(document.activeElement)) {
        restoreSelection();
      }
      if (isSelectionTouchingExplanationHeader(bodyEl)) return;

      history.push();

      let changed = false;
      if (cmd === "removeFormat") {
        changed = clearAllInlineFormatting(bodyEl);
      } else if (cmd === "formatBlock") {
        changed = setHeadingAtSelection(bodyEl, val, isEditMode);
      } else if (cmd === "insertUnorderedList") {
        changed = toggleListAtSelection(bodyEl, "UL", isEditMode);
      } else if (cmd === "insertOrderedList") {
        changed = toggleListAtSelection(bodyEl, "OL", isEditMode);
      }

      if (changed) {
        finalizeMutation(bodyEl);
      }
      return;
    }

    if (e.target.closest("#open-text-color-btn")) {
      saveSelection();
      const willOpen = activePopover !== "text";
      closePopovers();
      if (willOpen) {
        activePopover = "text";
        openPopoverAlignedTo("text-color-popover", "open-text-color-btn");
      }
      return;
    }

    if (e.target.closest("#open-highlight-btn")) {
      saveSelection();
      const willOpen = activePopover !== "highlight";
      closePopovers();
      if (willOpen) {
        activePopover = "highlight";
        openPopoverAlignedTo("highlight-color-popover", "open-highlight-btn");
      }
      return;
    }

    const textSwatch = e.target.closest("[data-text-color]");
    if (textSwatch) {
      if (suppressNextSwatchClick) {
        suppressNextSwatchClick = false;
        return;
      }
      applyTextColor(textSwatch.dataset.textColor);
      return;
    }

    const hlSwatch = e.target.closest("[data-highlight-color]");
    if (hlSwatch) {
      if (suppressNextSwatchClick) {
        suppressNextSwatchClick = false;
        return;
      }
      applyHighlightColor(hlSwatch.dataset.highlightColor);
      return;
    }

    if (e.target.closest("#insert-checklist-btn")) {
      closePopovers();
      restoreSelection();
      history.push();
      if (toggleChecklistAtSelection(bodyEl, isEditMode)) {
        finalizeMutation(bodyEl);
      }
      return;
    }

    if (e.target.closest("#insert-divider-btn")) {
      closePopovers();
      restoreSelection();
      history.push();
      if (insertDividerAtCursor(bodyEl, isEditMode)) {
        finalizeMutation(bodyEl);
      }
      return;
    }

    if (e.target.closest("#insert-explanation-btn")) {
      closePopovers();
      restoreSelection();
      history.push();
      if (insertExplanationAtCursor(bodyEl, isEditMode)) {
        finalizeMutation(bodyEl);
      }
    }
  });

  bodyEl.addEventListener("click", (e) => {
    closePopovers();

    if (isEditMode && e.target === bodyEl && bodyEl.firstElementChild) {
      const first = bodyEl.firstElementChild;
      if (first.tagName === "HR" || first.classList.contains("explanation-block")) {
        const firstRect = first.getBoundingClientRect();
        if (e.clientY < firstRect.top) {
          history.push();
          const topLine = document.createElement("div");
          topLine.innerHTML = "<br>";
          first.before(topLine);
          placeCaretInside(topLine, false);
          normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
          finalizeMutation(bodyEl);
          return;
        }
      }
    }

    if (isEditMode) {
      pruneOrphanFormatAnchors(bodyEl);
      syncActiveFormatFromSelection(bodyEl);
      updateToolbarIndicators();
    }

    const removeBtn = e.target.closest(".explanation-remove-btn");
    if (removeBtn && isEditMode) {
      e.preventDefault();
      e.stopPropagation();
      history.push();
      removeBtn.closest(".explanation-block")?.remove();
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
      finalizeMutation(bodyEl);
      return;
    }

    const expHeader = e.target.closest(".explanation-header");
    if (expHeader) {
      if (isEditMode && e.target.closest(".explanation-label")) {
        return;
      }
      e.preventDefault();
      toggleExplanationBlock(expHeader.closest(".explanation-block"));
      return;
    }

    if (!isEditMode && !e.target.closest("input, button, a, .explanation-block")) {
      const selectedText = window.getSelection()?.toString() || "";
      if (!selectedText) {
        let clickedBlock = e.target;
        while (clickedBlock && clickedBlock.parentNode !== bodyEl) {
          clickedBlock = clickedBlock.parentNode;
        }
        if (
          clickedBlock &&
          clickedBlock.parentNode === bodyEl &&
          clickedBlock.nextElementSibling?.classList.contains("explanation-block")
        ) {
          if (clickedBlock.tagName === "UL" || clickedBlock.tagName === "OL") {
            const clickedLi = e.target.closest("li");
            const items = clickedBlock.querySelectorAll(":scope > li");
            const lastLi = items[items.length - 1];
            if (!clickedLi || (clickedLi !== lastLi && !lastLi?.contains(clickedLi))) {
              return;
            }
          }
          toggleExplanationBlock(clickedBlock.nextElementSibling);
        }
      }
    }
  });

  // Checkpoint Save: saves changes to note and STAYS in Edit Mode
  document.getElementById("editor-save-btn").addEventListener("click", () => {
    if (!isEditMode) return;
    if (hasUnsavedEditorChanges()) {
      persistNoteNow();
    } else {
      setSaveStatus("Saved");
      updateSaveButtonUI();
    }
    restoreSelection();
  });

  // Done (save & switch to Read Mode) / Edit (enter Edit Mode)
  document.getElementById("editor-mode-btn").addEventListener("click", () => {
    if (isEditMode) {
      if (hasUnsavedEditorChanges()) {
        persistNoteNow();
      } else {
        clearLocalDraft(store.user?.uid, currentNoteId);
      }
      isEditMode = false;
      applyEditModeUI(false);
    } else {
      isEditMode = true;
      applyEditModeUI(true);
    }
  });

  // Back button: prompt if unsaved edits exist; never auto-save to Firestore silently
  document.getElementById("editor-back-btn").addEventListener("click", async () => {
    if (hasUnsavedEditorChanges()) {
      promptUnsavedChanges({
        onDiscard: () => closeEditor({ notify: true, save: false }),
        onSaveAndLeave: () => closeEditor({ notify: true, save: true })
      });
      return;
    }
    await closeEditor({ notify: true, save: false });
  });

  document.getElementById("editor-pin-btn").addEventListener("click", () => {
    const note = getCurrentNote();
    if (!note) return;
    togglePinNote(store.user.uid, note.id, note.isPinned).catch((err) =>
      console.error("Pin sync error:", err)
    );
  });

  document.getElementById("editor-lock-btn").addEventListener("click", () => {
    const note = getCurrentNote();
    if (!note) return;
    openManageLockModal({ item: note, type: "note" });
  });

  document.getElementById("editor-trash-btn").addEventListener("click", () => {
    const note = getCurrentNote();
    if (!note) return;
    const uid = store.user.uid;
    const noteId = note.id;
    clearLocalDraft(uid, noteId);
    teardownEditorState();
    trashNote(uid, noteId).catch((err) => console.error("Trash sync error:", err));
    if (onCloseCallback) onCloseCallback();
  });
}

export function initEditorView({ onClose }) {
  onCloseCallback = onClose;

  subscribe(() => {
    if (currentNoteId) {
      syncRemoteNoteIfSafe();
    }
  });

  document.addEventListener("click", (e) => {
    if (
      activePopover &&
      !e.target.closest(".color-popover") &&
      !e.target.closest("#open-text-color-btn") &&
      !e.target.closest("#open-highlight-btn")
    ) {
      closePopovers();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (!isEditMode || !currentNoteId) return;

    if (e.key === "Escape" && activePopover) {
      closePopovers();
      return;
    }

    const modalRoot = document.getElementById("modal-root");
    if (modalRoot && modalRoot.innerHTML.trim() !== "") return;

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      const bodyEl = document.getElementById("editor-body");

      if (k === "s") {
        e.preventDefault();
        if (hasUnsavedEditorChanges()) {
          persistNoteNow();
        } else {
          setSaveStatus("Saved");
          updateSaveButtonUI();
        }
        return;
      }

      if (k === "z" && !e.shiftKey) {
        e.preventDefault();
        if (history.undo() && bodyEl) {
          saveSelection();
          syncActiveFormatFromSelection(bodyEl);
          updateToolbarIndicators();
          updateNoteStats();
          syncDraftAndDirtyNow();
        }
      } else if ((k === "z" && e.shiftKey) || k === "y") {
        e.preventDefault();
        if (history.redo() && bodyEl) {
          saveSelection();
          syncActiveFormatFromSelection(bodyEl);
          updateToolbarIndicators();
          updateNoteStats();
          syncDraftAndDirtyNow();
        }
      }
    }
  });

  document.addEventListener("selectionchange", () => {
    if (!isEditMode || !currentNoteId || preserveFormatOnNextLine || history.isApplying()) return;
    const bodyEl = document.getElementById("editor-body");
    if (!bodyEl) return;
    pruneOrphanFormatAnchors(bodyEl);
    saveSelection();
    syncActiveFormatFromSelection(bodyEl);
    updateToolbarIndicators();
  });

  // Immediately flush local draft when switching apps/tabs on mobile so OS reloads never wipe edits
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && currentNoteId && isEditMode && isDirty) {
      syncDraftAndDirtyNow();
    }
  });

  window.addEventListener("pagehide", () => {
    if (currentNoteId && isEditMode && isDirty) {
      syncDraftAndDirtyNow();
    }
  });

  // Warn before closing/reloading desktop browser tab with unsaved changes
  window.addEventListener("beforeunload", (e) => {
    if (currentNoteId && isEditMode && isDirty) {
      syncDraftAndDirtyNow();
      e.preventDefault();
      e.returnValue = "";
    }
  });
}

export function openNoteInEditor(noteOrStub) {
  const liveNote = store.notes.find((n) => n.id === noteOrStub.id) || {
    id: noteOrStub.id,
    title: noteOrStub.title || "Untitled note",
    contentHtml: "",
    plainText: "",
    isPinned: false,
    lockHash: null,
    updatedAtMs: 0
  };

  const baselineSig = buildSignatureFromRawNote(liveNote);
  const draft = loadLocalDraft(store.user?.uid, liveNote.id);

  let restoredDraft = null;
  if (draft) {
    const draftSig = buildContentSignature(draft.title, draft.fontSize, draft.contentHtml);
    if (draftSig !== baselineSig) {
      restoredDraft = draft;
    } else {
      clearLocalDraft(store.user?.uid, liveNote.id);
    }
  }

  const isEmpty =
    !(liveNote.contentHtml || "").trim() && !(liveNote.plainText || "").trim();

  currentNoteId = liveNote.id;
  currentNoteFontSize = clampFontSize(
    restoredDraft ? restoredDraft.fontSize : liveNote.fontSize
  );
  lastSyncedUpdatedAtMs = liveNote.updatedAtMs || 0;
  lastLocalSaveSignature = buildContentSignature(
    liveNote.title,
    liveNote.fontSize,
    liveNote.contentHtml || ""
  );
  savedContentSignature = baselineSig;
  isEditMode = Boolean(restoredDraft) || isEmpty;
  isDirty = Boolean(restoredDraft);
  savedRange = null;
  activePopover = null;
  preserveFormatOnNextLine = false;
  resetActiveFormat();
  renderEditorShell(liveNote, restoredDraft);
}

export async function closeEditor({ notify = true, save = false } = {}) {
  const uid = store.user?.uid;
  const noteId = currentNoteId;
  const hadUnsaved = Boolean(noteId && isEditMode && hasUnsavedEditorChanges());

  if (save && noteId) {
    persistNoteNow();
  } else {
    clearLocalDraft(uid, noteId);
    if (hadUnsaved) {
      showToast("Unsaved changes discarded");
    }
  }

  teardownEditorState();
  if (notify && onCloseCallback) onCloseCallback();
}
