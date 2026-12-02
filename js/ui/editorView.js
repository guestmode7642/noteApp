import { store } from "../state/store.js";
import { updateNoteContent, togglePinNote, trashNote } from "../services/noteService.js";
import { openManageLockModal } from "./lockModal.js";

const TEXT_COLORS = [
  { label: "Default", value: "#1c2430" },
  { label: "Red", value: "#dc2626" },
  { label: "Orange", value: "#ea580c" },
  { label: "Green", value: "#15803d" },
  { label: "Blue", value: "#2563eb" },
  { label: "Purple", value: "#7c3aed" },
  { label: "Pink", value: "#db2777" },
  { label: "Grey", value: "#64748b" }
];

const HIGHLIGHT_COLORS = [
  { label: "None", value: "transparent" },
  { label: "Yellow", value: "#fef08a" },
  { label: "Green", value: "#bbf7d0" },
  { label: "Blue", value: "#bfdbfe" },
  { label: "Pink", value: "#fbcfe8" },
  { label: "Orange", value: "#fed7aa" },
  { label: "Purple", value: "#e9d5ff" },
  { label: "Grey", value: "#e2e8f0" }
];

let currentNoteId = null;
let isEditMode = false;
let saveTimer = null;
let isDirty = false;
let savedRange = null;
let activePopover = null; // "text" | "highlight" | null
let onCloseCallback = null;

function escapeHtml(str = "") {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getCurrentNote() {
  return store.notes.find((n) => n.id === currentNoteId) || null;
}

function setSaveStatus(text) {
  const el = document.getElementById("editor-save-status");
  if (el) el.textContent = text;
}

function saveSelection() {
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    savedRange = sel.getRangeAt(0).cloneRange();
  }
}

function restoreSelection() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;
  body.focus();
  if (savedRange) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
}

function sanitizeHtml(html) {
  const temp = document.createElement("div");
  temp.innerHTML = html;
  temp.querySelectorAll("script, style, iframe, object, embed").forEach((el) => el.remove());
  temp.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.toLowerCase().startsWith("on")) {
        el.removeAttribute(attr.name);
      }
    }
  });
  return temp.innerHTML;
}

function extractPlainText(bodyEl) {
  const clone = bodyEl.cloneNode(true);
  clone.querySelectorAll(".checklist-item").forEach((item) => {
    const box = item.querySelector(".checklist-box");
    const mark = box?.hasAttribute("checked") ? "☑ " : "☐ ";
    const text = item.querySelector(".checklist-text")?.textContent?.trim() || "";
    const replacement = document.createElement("div");
    replacement.textContent = `${mark}${text}`;
    item.replaceWith(replacement);
  });

  return (clone.innerText || clone.textContent || "")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function createChecklistNode(text = "", checked = false) {
  const row = document.createElement("div");
  row.className = `checklist-item${checked ? " checked" : ""}`;

  const box = document.createElement("input");
  box.type = "checkbox";
  box.className = "checklist-box";
  box.setAttribute("contenteditable", "false");
  if (checked) {
    box.checked = true;
    box.setAttribute("checked", "");
  }

  const textDiv = document.createElement("div");
  textDiv.className = "checklist-text";
  if (text) {
    textDiv.textContent = text;
  } else {
    textDiv.innerHTML = "<br>";
  }

  row.appendChild(box);
  row.appendChild(textDiv);
  return row;
}

function placeCaretInside(el, atEnd = false) {
  const range = document.createRange();
  const sel = window.getSelection();
  range.selectNodeContents(el);
  range.collapse(!atEnd);
  sel.removeAllRanges();
  sel.addRange(range);
}

function insertChecklistAtCursor() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;

  restoreSelection();
  const sel = window.getSelection();
  const row = createChecklistNode("", false);

  if (sel && sel.rangeCount > 0 && body.contains(sel.anchorNode)) {
    let anchorBlock = sel.anchorNode;
    while (anchorBlock && anchorBlock.parentNode !== body) {
      anchorBlock = anchorBlock.parentNode;
    }

    if (anchorBlock && anchorBlock.parentNode === body) {
      anchorBlock.after(row);
    } else {
      body.appendChild(row);
    }
  } else {
    body.appendChild(row);
  }

placeCaretInside(row.querySelector(".checklist-text"), false);
  scheduleSave();
}

function insertDividerAtCursor() {
  const body = document.getElementById("editor-body");
  if (!body) return;

  restoreSelection();
  const sel = window.getSelection();
  const hr = document.createElement("hr");
  const nextLine = document.createElement("div");
  nextLine.innerHTML = "<br>";

  if (sel && sel.rangeCount > 0 && body.contains(sel.anchorNode)) {
    let anchorBlock = sel.anchorNode;
    while (anchorBlock && anchorBlock.parentNode !== body) {
      anchorBlock = anchorBlock.parentNode;
    }

    if (anchorBlock && anchorBlock.parentNode === body) {
      anchorBlock.after(hr, nextLine);
    } else {
      body.append(hr, nextLine);
    }
  } else {
    body.append(hr, nextLine);
  }

  placeCaretInside(nextLine, false);
  scheduleSave();
}

function syncCheckboxesFromAttributes(bodyEl) {
  bodyEl.querySelectorAll(".checklist-item").forEach((item) => {
    const box = item.querySelector(".checklist-box");
    if (!box) return;
    const isChecked = box.hasAttribute("checked");
    box.checked = isChecked;
    item.classList.toggle("checked", isChecked);
  });
}

async function persistNoteNow() {
  if (!currentNoteId || !store.user) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }

  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  if (!titleEl || !bodyEl) return;

  const title = titleEl.value.trim() || "Untitled note";
  const contentHtml = sanitizeHtml(bodyEl.innerHTML);
  const plainText = extractPlainText(bodyEl);

  isDirty = false;

  const writePromise = updateNoteContent(store.user.uid, currentNoteId, {
    title,
    contentHtml,
    plainText
  });

  if (!navigator.onLine) {
    setSaveStatus("Saved offline");
    writePromise.catch((err) => console.error("Offline sync error:", err));
    return;
  }

  setSaveStatus("Saving...");
  try {
    await writePromise;
    setSaveStatus("Saved");
  } catch (err) {
    console.error("Save error:", err);
    setSaveStatus("Saved offline");
  }
}

function scheduleSave() {
  isDirty = true;
  setSaveStatus("Unsaved...");
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    persistNoteNow();
  }, 600);
}

function closePopovers() {
  activePopover = null;
  document.getElementById("text-color-popover")?.classList.add("hidden");
  document.getElementById("highlight-color-popover")?.classList.add("hidden");
}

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

  if (isEditMode) {
    modeBtn.textContent = "✓ Done";
    modeBtn.className = "btn btn-primary btn-pill";
    if (focusBody) {
      bodyEl.focus();
      placeCaretInside(bodyEl, true);
    }
  } else {
    modeBtn.textContent = "✏️ Edit";
    modeBtn.className = "btn btn-ghost btn-pill";
    titleEl.blur();
    bodyEl.blur();
  }
}

function updateHeaderActionButtons() {
  const note = getCurrentNote();
  const pinBtn = document.getElementById("editor-pin-btn");
  const lockBtn = document.getElementById("editor-lock-btn");
  if (!note) return;

  if (pinBtn) {
    pinBtn.textContent = note.isPinned ? "📌 Pinned" : "📌 Pin";
    pinBtn.classList.toggle("active", Boolean(note.isPinned));
  }
  if (lockBtn) {
    lockBtn.textContent = note.lockHash ? "🔒 Locked" : "🔓 Lock";
    lockBtn.classList.toggle("active", Boolean(note.lockHash));
  }
}

function renderEditorShell(note) {
  const container = document.getElementById("editor-view");

  container.innerHTML = `
    <div id="editor-shell" class="editor-shell ${isEditMode ? "" : "is-read-mode"}">
      <div class="editor-header">
        <div class="editor-header-left">
          <button type="button" class="btn btn-ghost btn-pill" id="editor-back-btn">← Back</button>
          <span id="editor-save-status" class="save-status">Saved</span>
        </div>
        <div class="editor-header-right">
          <button type="button" class="btn ${isEditMode ? "btn-primary" : "btn-ghost"} btn-pill" id="editor-mode-btn">
            ${isEditMode ? "✓ Done" : "✏️ Edit"}
          </button>
          <button type="button" class="btn btn-ghost btn-pill ${note.isPinned ? "active" : ""}" id="editor-pin-btn">
            ${note.isPinned ? "📌 Pinned" : "📌 Pin"}
          </button>
          <button type="button" class="btn btn-ghost btn-pill ${note.lockHash ? "active" : ""}" id="editor-lock-btn">
            ${note.lockHash ? "🔒 Locked" : "🔓 Lock"}
          </button>
          <button type="button" class="btn btn-ghost btn-pill" id="editor-trash-btn" style="color: var(--danger-text);">
            🗑️
          </button>
        </div>
      </div>

      <input
        id="editor-title"
        type="text"
        class="editor-title-input"
        placeholder="Note title..."
        value="${escapeHtml(note.title || "")}"
      />

      <div class="editor-toolbar ${isEditMode ? "" : "hidden"}" id="editor-toolbar">
        <div class="toolbar-group">
          <button type="button" class="tool-btn" data-cmd="formatBlock" data-val="H1" title="Heading 1">H1</button>
          <button type="button" class="tool-btn" data-cmd="formatBlock" data-val="H2" title="Heading 2">H2</button>
          <button type="button" class="tool-btn" data-cmd="formatBlock" data-val="P" title="Normal text">P</button>
        </div>

        <div class="toolbar-group">
          <button type="button" class="tool-btn" data-cmd="bold" title="Bold"><strong>B</strong></button>
          <button type="button" class="tool-btn" data-cmd="italic" title="Italic"><em>I</em></button>
          <button type="button" class="tool-btn" data-cmd="underline" title="Underline"><u>U</u></button>
          <button type="button" class="tool-btn" data-cmd="strikeThrough" title="Strikethrough"><s>S</s></button>
        </div>

        <div class="toolbar-group">
          <div class="picker-wrap">
            <button type="button" class="tool-btn" id="open-text-color-btn" title="Text colour">
              <span style="display:flex;flex-direction:column;align-items:center;line-height:1;">
                <span>A</span>
                <span class="color-indicator" style="background:#dc2626;"></span>
              </span>
            </button>
            <div id="text-color-popover" class="color-popover hidden">
              ${TEXT_COLORS.map(
                (c) => `
                <button
                  type="button"
                  class="swatch-btn"
                  data-text-color="${c.value}"
                  title="${c.label}"
                  style="background:${c.value};"
                ></button>
              `
              ).join("")}
            </div>
          </div>

          <div class="picker-wrap">
            <button type="button" class="tool-btn" id="open-highlight-btn" title="Highlight colour">
              <span style="background:#fef08a;padding:0 4px;border-radius:3px;">H</span>
            </button>
            <div id="highlight-color-popover" class="color-popover hidden">
              ${HIGHLIGHT_COLORS.map(
                (c) => `
                <button
                  type="button"
                  class="swatch-btn"
                  data-highlight-color="${c.value}"
                  title="${c.label}"
                  style="background:${c.value === "transparent" ? "#ffffff" : c.value};"
                >${c.value === "transparent" ? "✕" : ""}</button>
              `
              ).join("")}
            </div>
          </div>
        </div>

        <div class="toolbar-group">
          <button type="button" class="tool-btn" data-cmd="insertUnorderedList" title="Bullet list">• List</button>
          <button type="button" class="tool-btn" data-cmd="insertOrderedList" title="Numbered list">1. List</button>
          <button type="button" class="tool-btn" id="insert-checklist-btn" title="Add checklist item">☑ Checklist</button>
          <button type="button" class="tool-btn" id="insert-divider-btn" title="Insert divider line">— Divider</button>
        </div>

        <div class="toolbar-group">
          <button type="button" class="tool-btn" data-cmd="removeFormat" title="Clear formatting">Tx</button>
        </div>
      </div>

      <div
        id="editor-body"
        class="editor-body"
        contenteditable="${isEditMode}"
        data-placeholder="Start writing your thoughts, notes, or checklists..."
      ></div>
    </div>
  `;

  const bodyEl = document.getElementById("editor-body");
  bodyEl.innerHTML = note.contentHtml || "";
  syncCheckboxesFromAttributes(bodyEl);
  attachEditorEvents();
  applyEditModeUI(isEditMode);
}

function attachEditorEvents() {
  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  const toolbar = document.getElementById("editor-toolbar");

  titleEl.addEventListener("input", () => {
    if (isEditMode) scheduleSave();
  });

  bodyEl.addEventListener("input", () => {
    if (isEditMode) scheduleSave();
  });

  toolbar.addEventListener("mousedown", (e) => {
    e.preventDefault();
  });

  // Checkboxes stay interactive in both Read Mode and Edit Mode
  bodyEl.addEventListener("change", (e) => {
    if (!e.target.classList.contains("checklist-box")) return;
    const box = e.target;
    if (box.checked) {
      box.setAttribute("checked", "");
    } else {
      box.removeAttribute("checked");
    }
    box.closest(".checklist-item")?.classList.toggle("checked", box.checked);
    persistNoteNow();
  });

  bodyEl.addEventListener("keydown", (e) => {
    if (!isEditMode) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;

    const node = sel.anchorNode;
    const el = node?.nodeType === 3 ? node.parentElement : node;
    const checklistRow = el?.closest(".checklist-item");
    if (!checklistRow) return;

    const textEl = checklistRow.querySelector(".checklist-text");

    if (e.key === "Enter") {
      e.preventDefault();
      if (!textEl || textEl.textContent.trim() === "") {
        const normalLine = document.createElement("div");
        normalLine.innerHTML = "<br>";
        checklistRow.replaceWith(normalLine);
        placeCaretInside(normalLine, false);
      } else {
        const nextRow = createChecklistNode("", false);
        checklistRow.after(nextRow);
        placeCaretInside(nextRow.querySelector(".checklist-text"), false);
      }
      scheduleSave();
    } else if (e.key === "Backspace" && textEl && textEl.textContent.trim() === "") {
      e.preventDefault();
      const prev = checklistRow.previousElementSibling;
      const normalLine = document.createElement("div");
      normalLine.innerHTML = "<br>";
      checklistRow.replaceWith(normalLine);
      if (prev?.classList.contains("checklist-item")) {
        placeCaretInside(prev.querySelector(".checklist-text"), true);
        normalLine.remove();
      } else {
        placeCaretInside(normalLine, false);
      }
      scheduleSave();
    }
  });

  bodyEl.addEventListener("paste", (e) => {
    if (!isEditMode) return;
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain") || "";
    document.execCommand("insertText", false, text);
  });

  toolbar.addEventListener("click", (e) => {
    if (!isEditMode) return;

    const cmdBtn = e.target.closest("[data-cmd]");
    if (cmdBtn) {
      closePopovers();
      bodyEl.focus();
      const cmd = cmdBtn.dataset.cmd;
      const val = cmdBtn.dataset.val || null;
      document.execCommand(cmd, false, val);
      scheduleSave();
      return;
    }

    if (e.target.closest("#open-text-color-btn")) {
      saveSelection();
      const willOpen = activePopover !== "text";
      closePopovers();
      if (willOpen) {
        activePopover = "text";
        document.getElementById("text-color-popover").classList.remove("hidden");
      }
      return;
    }

    if (e.target.closest("#open-highlight-btn")) {
      saveSelection();
      const willOpen = activePopover !== "highlight";
      closePopovers();
      if (willOpen) {
        activePopover = "highlight";
        document.getElementById("highlight-color-popover").classList.remove("hidden");
      }
      return;
    }

    const textSwatch = e.target.closest("[data-text-color]");
    if (textSwatch) {
      restoreSelection();
      document.execCommand("foreColor", false, textSwatch.dataset.textColor);
      closePopovers();
      scheduleSave();
      return;
    }

    const hlSwatch = e.target.closest("[data-highlight-color]");
    if (hlSwatch) {
      restoreSelection();
      document.execCommand("hiliteColor", false, hlSwatch.dataset.highlightColor);
      closePopovers();
      scheduleSave();
      return;
    }

    if (e.target.closest("#insert-checklist-btn")) {
      closePopovers();
      saveSelection();
      insertChecklistAtCursor();
      return;
    }

    if (e.target.closest("#insert-divider-btn")) {
      closePopovers();
      saveSelection();
      insertDividerAtCursor();
    }
  });

  bodyEl.addEventListener("click", closePopovers);

  // Toggle Read Mode <-> Edit Mode
  document.getElementById("editor-mode-btn").addEventListener("click", async () => {
    if (isEditMode) {
      if (isDirty) {
        await persistNoteNow();
      }
      isEditMode = false;
      applyEditModeUI(false);
    } else {
      isEditMode = true;
      applyEditModeUI(true);
    }
  });

  document.getElementById("editor-back-btn").addEventListener("click", async () => {
    await closeEditor();
  });

  document.getElementById("editor-pin-btn").addEventListener("click", async () => {
    const note = getCurrentNote();
    if (!note) return;
    await togglePinNote(store.user.uid, note.id, note.isPinned);
    setTimeout(updateHeaderActionButtons, 80);
  });

  document.getElementById("editor-lock-btn").addEventListener("click", () => {
    const note = getCurrentNote();
    if (!note) return;
    openManageLockModal({
      item: note,
      type: "note",
      onChanged: () => setTimeout(updateHeaderActionButtons, 80)
    });
  });

  document.getElementById("editor-trash-btn").addEventListener("click", async () => {
    const note = getCurrentNote();
    if (!note) return;
    if (saveTimer) clearTimeout(saveTimer);
    isDirty = false;
    await trashNote(store.user.uid, note.id);
    currentNoteId = null;
    isEditMode = false;
    if (onCloseCallback) onCloseCallback();
  });
}

export function initEditorView({ onClose }) {
  onCloseCallback = onClose;

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && isDirty && currentNoteId) {
      persistNoteNow();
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
    lockHash: null
  };

  const isEmpty =
    !(liveNote.contentHtml || "").trim() && !(liveNote.plainText || "").trim();

  currentNoteId = liveNote.id;
  isEditMode = isEmpty; // New/empty notes start ready to type; filled notes open cleanly in Read Mode
  isDirty = false;
  savedRange = null;
  activePopover = null;
  renderEditorShell(liveNote);
}

export async function closeEditor({ notify = true } = {}) {
  if (isDirty && currentNoteId) {
    await persistNoteNow();
  }
  currentNoteId = null;
  isEditMode = false;
  const container = document.getElementById("editor-view");
  if (container) container.innerHTML = "";
  if (notify && onCloseCallback) onCloseCallback();
}
