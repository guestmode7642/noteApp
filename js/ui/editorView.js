import { store } from "../state/store.js";
import { updateNoteContent, togglePinNote, trashNote } from "../services/noteService.js";
import { openManageLockModal } from "./lockModal.js";

const TEXT_COLORS = [
  { label: "Default", value: "default" },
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

const BLOCK_TAGS = new Set(["DIV", "P", "H1", "H2", "H3", "LI", "BLOCKQUOTE"]);

let currentNoteId = null;
let isEditMode = false;
let saveTimer = null;
let isDirty = false;
let savedRange = null;
let activePopover = null; // "text" | "highlight" | null
let onCloseCallback = null;

// Sticky inline formatting for the currently open note
let activeFormat = {
  bold: false,
  italic: false,
  underline: false,
  strikeThrough: false,
  foreColor: null,
  hiliteColor: null
};

function resetActiveFormat() {
  activeFormat = {
    bold: false,
    italic: false,
    underline: false,
    strikeThrough: false,
    foreColor: null,
    hiliteColor: null
  };
}

function hasAnyActiveFormat() {
  return Boolean(
    activeFormat.bold ||
      activeFormat.italic ||
      activeFormat.underline ||
      activeFormat.strikeThrough ||
      activeFormat.foreColor ||
      activeFormat.hiliteColor
  );
}

function normalizeColor(val) {
  if (!val || val === "default" || val === "transparent" || val === "var(--text)") {
    return null;
  }
  const probe = document.createElement("span");
  probe.style.color = val;
  const parsed = probe.style.color;
  if (!parsed || parsed === "rgba(0, 0, 0, 0)" || parsed === "transparent") {
    return null;
  }
  return parsed.toLowerCase();
}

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
  if (!body.contains(document.activeElement)) {
    body.focus();
  }
  if (savedRange) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
}

function stripZeroWidthNodes(root) {
  root.querySelectorAll(".nv-fmt").forEach((span) => {
    const cleaned = (span.textContent || "").replace(/\u200B/g, "");
    if (!cleaned && !span.querySelector("br, img, input")) {
      span.remove();
    }
  });

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue.includes("\u200B")) {
      node.nodeValue = node.nodeValue.replace(/\u200B/g, "");
    }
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
  stripZeroWidthNodes(temp);
  return temp.innerHTML;
}

function extractPlainText(bodyEl) {
  const clone = bodyEl.cloneNode(true);
  clone.querySelectorAll(".explanation-header").forEach((el) => el.remove());
  clone.querySelectorAll(".checklist-item").forEach((item) => {
    const box = item.querySelector(".checklist-box");
    const mark = box?.hasAttribute("checked") ? "☑ " : "☐ ";
    const text = item.querySelector(".checklist-text")?.textContent?.trim() || "";
    const replacement = document.createElement("div");
    replacement.textContent = `${mark}${text}`;
    item.replaceWith(replacement);
  });

  return (clone.innerText || clone.textContent || "")
    .replace(/\u200B/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function isBlockBoundary(el, bodyEl) {
  return (
    !el ||
    el === bodyEl ||
    BLOCK_TAGS.has(el.tagName) ||
    el.classList?.contains("explanation-body") ||
    el.classList?.contains("checklist-text")
  );
}

function getCaretEffectiveStyle(startEl, bodyEl) {
  const state = {
    bold: null,
    italic: null,
    underline: null,
    strikeThrough: null,
    foreColor: undefined,
    hiliteColor: undefined
  };

  let cur = startEl;
  while (cur && !isBlockBoundary(cur, bodyEl)) {
    const tag = cur.tagName;

    if (state.bold === null) {
      if (tag === "B" || tag === "STRONG") {
        state.bold = true;
      } else if (cur.style.fontWeight) {
        const fw = cur.style.fontWeight;
        state.bold = fw === "bold" || Number(fw) >= 600;
      }
    }

    if (state.italic === null) {
      if (tag === "I" || tag === "EM") {
        state.italic = true;
      } else if (cur.style.fontStyle) {
        state.italic = cur.style.fontStyle === "italic";
      }
    }

    const dec = cur.style.textDecorationLine || cur.style.textDecoration || "";
    if (state.underline === null) {
      if (tag === "U" || dec.includes("underline")) {
        state.underline = true;
      } else if (dec === "none") {
        state.underline = false;
      }
    }
    if (state.strikeThrough === null) {
      if (tag === "S" || tag === "STRIKE" || tag === "DEL" || dec.includes("line-through")) {
        state.strikeThrough = true;
      } else if (dec === "none") {
        state.strikeThrough = false;
      }
    }

    if (state.foreColor === undefined) {
      const rawColor = cur.style.color || cur.getAttribute("color");
      if (rawColor) {
        state.foreColor = normalizeColor(rawColor);
      }
    }

    if (state.hiliteColor === undefined) {
      const rawBg = cur.style.backgroundColor;
      if (rawBg) {
        state.hiliteColor = normalizeColor(rawBg);
      }
    }

    cur = cur.parentElement;
  }

  return {
    bold: Boolean(state.bold),
    italic: Boolean(state.italic),
    underline: Boolean(state.underline),
    strikeThrough: Boolean(state.strikeThrough),
    foreColor: state.foreColor === undefined ? null : state.foreColor,
    hiliteColor: state.hiliteColor === undefined ? null : state.hiliteColor
  };
}

function applyActiveFormatStylesToSpan(span) {
  span.style.fontWeight = activeFormat.bold ? "700" : "";
  span.style.fontStyle = activeFormat.italic ? "italic" : "";

  const decs = [];
  if (activeFormat.underline) decs.push("underline");
  if (activeFormat.strikeThrough) decs.push("line-through");
  span.style.textDecoration = decs.length ? decs.join(" ") : "";

  span.style.color = activeFormat.foreColor || "";
  span.style.backgroundColor = activeFormat.hiliteColor || "";
}

function splitOutOfInlineAncestors(range, bodyEl) {
  const node = range.startContainer;
  let topInline = null;
  let cur = node.nodeType === 3 ? node.parentElement : node;

  while (cur && !isBlockBoundary(cur, bodyEl)) {
    topInline = cur;
    cur = cur.parentElement;
  }

  if (!topInline || !topInline.parentNode) return range;

  const afterRange = document.createRange();
  afterRange.setStart(range.startContainer, range.startOffset);
  afterRange.setEndAfter(topInline);
  const trailingFragment = afterRange.extractContents();

  const hasTrailing =
    (trailingFragment.textContent || "").replace(/\u200B/g, "").length > 0;
  if (hasTrailing) {
    topInline.after(trailingFragment);
  }

  const newRange = document.createRange();
  const topRemaining = (topInline.textContent || "").replace(/\u200B/g, "").length;
  if (topRemaining === 0 && !topInline.querySelector("br, img, input")) {
    newRange.setStartBefore(topInline);
    newRange.collapse(true);
    topInline.remove();
  } else {
    newRange.setStartAfter(topInline);
    newRange.collapse(true);
  }

  return newRange;
}

function ensureCaretMatchesActiveFormat(bodyEl) {
  if (!bodyEl || !isEditMode) return;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return;
  if (!bodyEl.contains(sel.anchorNode)) return;

  const anchorEl =
    sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode;
  if (!anchorEl || anchorEl.closest(".explanation-header")) return;

  // Reuse an empty formatting anchor span if the caret is already inside one
  const emptyAnchor = anchorEl.closest(".nv-fmt");
  if (
    emptyAnchor &&
    emptyAnchor.textContent === "\u200B" &&
    isBlockBoundary(emptyAnchor.parentElement, bodyEl)
  ) {
    if (hasAnyActiveFormat()) {
      applyActiveFormatStylesToSpan(emptyAnchor);
      const txt = emptyAnchor.firstChild;
      if (txt && txt.nodeType === 3) {
        const r = document.createRange();
        r.setStart(txt, txt.nodeValue.length);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    } else {
      const plainTxt = document.createTextNode("\u200B");
      emptyAnchor.replaceWith(plainTxt);
      const r = document.createRange();
      r.setStart(plainTxt, 1);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    return;
  }

  const effective = getCaretEffectiveStyle(anchorEl, bodyEl);
  const desiredColor = normalizeColor(activeFormat.foreColor);
  const desiredBg = normalizeColor(activeFormat.hiliteColor);

  const alreadyMatches =
    effective.bold === activeFormat.bold &&
    effective.italic === activeFormat.italic &&
    effective.underline === activeFormat.underline &&
    effective.strikeThrough === activeFormat.strikeThrough &&
    effective.foreColor === desiredColor &&
    effective.hiliteColor === desiredBg;

  if (alreadyMatches) return;

  let range = sel.getRangeAt(0).cloneRange();
  range = splitOutOfInlineAncestors(range, bodyEl);

  if (hasAnyActiveFormat()) {
    const span = document.createElement("span");
    span.className = "nv-fmt";
    applyActiveFormatStylesToSpan(span);
    const txt = document.createTextNode("\u200B");
    span.appendChild(txt);
    range.insertNode(span);

    const caretRange = document.createRange();
    caretRange.setStart(txt, 1);
    caretRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(caretRange);
  } else {
    const plainTxt = document.createTextNode("\u200B");
    range.insertNode(plainTxt);
    const caretRange = document.createRange();
    caretRange.setStart(plainTxt, 1);
    caretRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(caretRange);
  }
}

function clearSelectionTextColor(bodyEl) {
  document.execCommand("styleWithCSS", false, true);
  document.execCommand("foreColor", false, "#010203");
  bodyEl.querySelectorAll('[style*="rgb(1, 2, 3)"], font[color="#010203"]').forEach((el) => {
    if (el.tagName === "FONT") {
      el.removeAttribute("color");
    }
    el.style.color = "";
    const parentStyle = getCaretEffectiveStyle(el.parentElement, bodyEl);
    if (parentStyle.foreColor) {
      el.style.color = "var(--text)";
    }
  });
}

function updateToolbarIndicators() {
  const toolbar = document.getElementById("editor-toolbar");
  const bodyEl = document.getElementById("editor-body");
  if (!toolbar || !bodyEl) return;

  // Inline toggle indicators (sticky per note)
  ["bold", "italic", "underline", "strikeThrough"].forEach((cmd) => {
    const btn = toolbar.querySelector(`[data-cmd="${cmd}"]`);
    if (btn) btn.classList.toggle("active", Boolean(activeFormat[cmd]));
  });

  // Text colour button & bar indicator
  const textBtn = document.getElementById("open-text-color-btn");
  const textInd = document.getElementById("text-color-indicator");
  const hasTextColor = Boolean(activeFormat.foreColor);
  if (textBtn) textBtn.classList.toggle("active", hasTextColor);
  if (textInd) {
    textInd.style.background = activeFormat.foreColor || "var(--text-muted)";
  }
  toolbar.querySelectorAll("[data-text-color]").forEach((swatch) => {
    const val = swatch.dataset.textColor;
    const selected = hasTextColor ? val === activeFormat.foreColor : val === "default";
    swatch.classList.toggle("selected", selected);
  });

  // Highlight button & badge indicator
  const hlBtn = document.getElementById("open-highlight-btn");
  const hlInd = document.getElementById("highlight-indicator");
  const hasHl = Boolean(activeFormat.hiliteColor);
  if (hlBtn) hlBtn.classList.toggle("active", hasHl);
  if (hlInd) {
    hlInd.style.background = activeFormat.hiliteColor || "transparent";
    hlInd.style.color = hasHl ? "#1c2430" : "var(--text)";
    hlInd.classList.toggle("is-none", !hasHl);
  }
  toolbar.querySelectorAll("[data-highlight-color]").forEach((swatch) => {
    const val = swatch.dataset.highlightColor;
    const selected = hasHl ? val === activeFormat.hiliteColor : val === "transparent";
    swatch.classList.toggle("selected", selected);
  });

  // Block format (H1 / H2 / P) & List indicators based on cursor position
  const sel = window.getSelection();
  let blockTag = "P";
  let inUl = false;
  let inOl = false;

  if (sel && sel.rangeCount > 0 && bodyEl.contains(sel.anchorNode)) {
    const el = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode;
    if (el?.closest("h1")) blockTag = "H1";
    else if (el?.closest("h2")) blockTag = "H2";
    inUl = Boolean(el?.closest("ul"));
    inOl = Boolean(el?.closest("ol"));
  }

  toolbar.querySelectorAll('[data-cmd="formatBlock"]').forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.val === blockTag);
  });
  toolbar.querySelector('[data-cmd="insertUnorderedList"]')?.classList.toggle("active", inUl);
  toolbar.querySelector('[data-cmd="insertOrderedList"]')?.classList.toggle("active", inOl);
}

function toggleInlineFormat(cmd) {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode) return;

  if (!bodyEl.contains(document.activeElement)) {
    bodyEl.focus();
  }

  const sel = window.getSelection();
  const hasSelection =
    sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

  if (hasSelection) {
    const nextState = !document.queryCommandState(cmd);
    activeFormat[cmd] = nextState;
    document.execCommand("styleWithCSS", false, true);
    document.execCommand(cmd, false, null);
  } else {
    activeFormat[cmd] = !activeFormat[cmd];
    ensureCaretMatchesActiveFormat(bodyEl);
  }

  updateToolbarIndicators();
  scheduleSave();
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

function createExplanationNode(html = "", collapsed = false) {
  const block = document.createElement("div");
  block.className = `explanation-block${collapsed ? " is-collapsed" : ""}`;
  block.setAttribute("data-collapsed", String(collapsed));

  const header = document.createElement("div");
  header.className = "explanation-header";
  header.setAttribute("contenteditable", "false");
  header.innerHTML = `
    <span class="explanation-toggle-icon">${collapsed ? "▸" : "▾"}</span>
    <span class="explanation-label">ⓘ Explanation</span>
    <button type="button" class="explanation-remove-btn" title="Remove explanation" aria-label="Remove explanation">✕</button>
  `;

  const body = document.createElement("div");
  body.className = "explanation-body";
  body.setAttribute("contenteditable", String(isEditMode));
  body.setAttribute("data-placeholder", "Write detailed explanation here...");
  if (html) {
    body.innerHTML = html;
  } else {
    body.innerHTML = "<br>";
  }

  block.appendChild(header);
  block.appendChild(body);
  return block;
}

function toggleExplanationBlock(block, forceState) {
  if (!block) return;
  const currentlyCollapsed = block.classList.contains("is-collapsed");
  const nextCollapsed = typeof forceState === "boolean" ? forceState : !currentlyCollapsed;
  block.classList.toggle("is-collapsed", nextCollapsed);
  block.setAttribute("data-collapsed", String(nextCollapsed));
  const icon = block.querySelector(".explanation-toggle-icon");
  if (icon) {
    icon.textContent = nextCollapsed ? "▸" : "▾";
  }
}

function syncExplanationBlocks(bodyEl, collapsedState) {
  bodyEl.querySelectorAll(".explanation-block").forEach((block) => {
    toggleExplanationBlock(block, collapsedState);
    const expBody = block.querySelector(".explanation-body");
    if (expBody) {
      expBody.setAttribute("contenteditable", String(isEditMode));
    }
  });
}

function insertExplanationAtCursor() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;

  restoreSelection();
  const sel = window.getSelection();
  const block = createExplanationNode("", false);
  const nextLine = document.createElement("div");
  nextLine.innerHTML = "<br>";

  if (sel && sel.rangeCount > 0 && body.contains(sel.anchorNode)) {
    const rawNode = sel.anchorNode;
    const el = rawNode.nodeType === 3 ? rawNode.parentElement : rawNode;

    const existingExp = el?.closest(".explanation-block");
    if (existingExp && existingExp.parentNode === body) {
      existingExp.after(block, nextLine);
      placeCaretInside(block.querySelector(".explanation-body"), false);
      scheduleSave();
      return;
    }

    const li = el?.closest("li");
    const list = li?.parentElement;
    if (li && list && (list.tagName === "UL" || list.tagName === "OL") && list.parentNode === body) {
      const trailingItems = [];
      let sibling = li.nextElementSibling;
      while (sibling) {
        const next = sibling.nextElementSibling;
        trailingItems.push(sibling);
        sibling = next;
      }

      if (trailingItems.length > 0) {
        const splitList = document.createElement(list.tagName.toLowerCase());
        trailingItems.forEach((item) => splitList.appendChild(item));
        list.after(block, splitList);
      } else {
        list.after(block, nextLine);
      }

      placeCaretInside(block.querySelector(".explanation-body"), false);
      scheduleSave();
      return;
    }

    let anchorBlock = rawNode;
    while (anchorBlock && anchorBlock.parentNode !== body) {
      anchorBlock = anchorBlock.parentNode;
    }

    if (anchorBlock && anchorBlock.parentNode === body) {
      if (anchorBlock.nodeType === 3) {
        const wrapper = document.createElement("div");
        anchorBlock.replaceWith(wrapper);
        wrapper.appendChild(anchorBlock);
        anchorBlock = wrapper;
      }
      if (anchorBlock.nextElementSibling && anchorBlock.nextElementSibling.innerHTML === "<br>") {
        anchorBlock.after(block);
      } else {
        anchorBlock.after(block, nextLine);
      }
    } else {
      body.append(block, nextLine);
    }
  } else {
    body.append(block, nextLine);
  }

  placeCaretInside(block.querySelector(".explanation-body"), false);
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
  const saveClone = bodyEl.cloneNode(true);
  saveClone.querySelectorAll(".explanation-block").forEach((block) => {
    block.classList.add("is-collapsed");
    block.setAttribute("data-collapsed", "true");
    const icon = block.querySelector(".explanation-toggle-icon");
    if (icon) icon.textContent = "▸";
    const expBody = block.querySelector(".explanation-body");
    if (expBody) expBody.setAttribute("contenteditable", "false");
  });
  const contentHtml = sanitizeHtml(saveClone.innerHTML);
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

  if (!isEditMode) {
    syncExplanationBlocks(bodyEl, true);
  } else {
    bodyEl.querySelectorAll(".explanation-body").forEach((expBody) => {
      expBody.setAttribute("contenteditable", "true");
    });
  }

  if (isEditMode) {
    modeBtn.textContent = "✓ Done";
    modeBtn.className = "btn btn-primary btn-pill";
    if (focusBody) {
      bodyEl.focus();
      placeCaretInside(bodyEl, true);
    }
    updateToolbarIndicators();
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
                <span id="text-color-indicator" class="color-indicator"></span>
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
                  style="${c.value === "default" ? "" : `background:${c.value};`}"
                >${c.value === "default" ? "✕" : ""}</button>
              `
              ).join("")}
            </div>
          </div>

          <div class="picker-wrap">
            <button type="button" class="tool-btn" id="open-highlight-btn" title="Highlight colour">
              <span id="highlight-indicator" class="highlight-indicator is-none">H</span>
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
          <button type="button" class="tool-btn" id="insert-explanation-btn" title="Add collapsible explanation">> Explain</button>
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
  updateToolbarIndicators();
}

function attachEditorEvents() {
  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  const toolbar = document.getElementById("editor-toolbar");

  titleEl.addEventListener("input", () => {
    if (isEditMode) scheduleSave();
  });

  bodyEl.addEventListener("input", (e) => {
    if (!isEditMode) return;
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
    }
    scheduleSave();
  });

  // Apply sticky formatting right before mobile IME typing begins
  bodyEl.addEventListener("compositionstart", () => {
    if (isEditMode && hasAnyActiveFormat()) {
      ensureCaretMatchesActiveFormat(bodyEl);
    }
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

    // Keep Ctrl/Cmd + B / I / U synced with toolbar indicators & sticky state
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b" || k === "i" || k === "u") {
        e.preventDefault();
        const cmdMap = { b: "bold", i: "italic", u: "underline" };
        toggleInlineFormat(cmdMap[k]);
        return;
      }
    }

    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;

    // Prevent a "dead Backspace" on an empty formatting anchor
    if (e.key === "Backspace" && sel.isCollapsed) {
      const n = sel.anchorNode;
      if (n && n.nodeType === 3 && n.nodeValue === "\u200B") {
        const parentSpan = n.parentElement?.classList.contains("nv-fmt")
          ? n.parentElement
          : null;
        const targetToRemove = parentSpan || n;
        const r = document.createRange();
        r.setStartBefore(targetToRemove);
        r.collapse(true);
        targetToRemove.remove();
        sel.removeAllRanges();
        sel.addRange(r);
      }
    }

    // Apply sticky formatting right before inserting printable characters
    if (
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      (e.key.length === 1 || e.key === "Unidentified") &&
      sel.isCollapsed
    ) {
      ensureCaretMatchesActiveFormat(bodyEl);
    }

    const node = sel.anchorNode;
    const el = node?.nodeType === 3 ? node.parentElement : node;

    const expBody = el?.closest(".explanation-body");
    if (expBody) {
      const expBlock = expBody.closest(".explanation-block");
      if (e.key === "Backspace" && expBody.textContent.replace(/\u200B/g, "").trim() === "") {
        e.preventDefault();
        const prev = expBlock?.previousElementSibling;
        expBlock?.remove();
        if (prev) {
          placeCaretInside(prev, true);
        } else {
          placeCaretInside(bodyEl, false);
        }
        scheduleSave();
        return;
      }

      if (e.key === "Enter") {
        let line = el;
        while (line && line.parentElement !== expBody) {
          line = line.parentElement;
        }
        if (
          line &&
          line.parentElement === expBody &&
          line === expBody.lastElementChild &&
          line.textContent.replace(/\u200B/g, "").trim() === "" &&
          expBody.children.length > 1
        ) {
          e.preventDefault();
          line.remove();
          let afterLine = expBlock?.nextElementSibling;
          if (!afterLine || afterLine.textContent.replace(/\u200B/g, "").trim() !== "") {
            afterLine = document.createElement("div");
            afterLine.innerHTML = "<br>";
            expBlock?.after(afterLine);
          }
          placeCaretInside(afterLine, false);
          if (hasAnyActiveFormat()) {
            requestAnimationFrame(() => ensureCaretMatchesActiveFormat(bodyEl));
          }
          scheduleSave();
          return;
        }
        if (hasAnyActiveFormat()) {
          requestAnimationFrame(() => ensureCaretMatchesActiveFormat(bodyEl));
        }
      }
      return;
    }

    const checklistRow = el?.closest(".checklist-item");
    if (checklistRow) {
      const textEl = checklistRow.querySelector(".checklist-text");

      if (e.key === "Enter") {
        e.preventDefault();
        if (!textEl || textEl.textContent.replace(/\u200B/g, "").trim() === "") {
          const normalLine = document.createElement("div");
          normalLine.innerHTML = "<br>";
          checklistRow.replaceWith(normalLine);
          placeCaretInside(normalLine, false);
        } else {
          const nextRow = createChecklistNode("", false);
          checklistRow.after(nextRow);
          placeCaretInside(nextRow.querySelector(".checklist-text"), false);
        }
        if (hasAnyActiveFormat()) {
          requestAnimationFrame(() => ensureCaretMatchesActiveFormat(bodyEl));
        }
        scheduleSave();
      } else if (
        e.key === "Backspace" &&
        textEl &&
        textEl.textContent.replace(/\u200B/g, "").trim() === ""
      ) {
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
      return;
    }

    // Carry sticky formatting across Enter onto new lines
    if (e.key === "Enter" && hasAnyActiveFormat()) {
      requestAnimationFrame(() => {
        ensureCaretMatchesActiveFormat(bodyEl);
        updateToolbarIndicators();
      });
    }
  });

  bodyEl.addEventListener("paste", (e) => {
    if (!isEditMode) return;
    e.preventDefault();
    if (hasAnyActiveFormat()) {
      ensureCaretMatchesActiveFormat(bodyEl);
    }
    const text = e.clipboardData?.getData("text/plain") || "";
    document.execCommand("insertText", false, text);
  });

  toolbar.addEventListener("click", (e) => {
    if (!isEditMode) return;

    const cmdBtn = e.target.closest("[data-cmd]");
    if (cmdBtn) {
      closePopovers();
      const cmd = cmdBtn.dataset.cmd;
      const val = cmdBtn.dataset.val || null;

      if (cmd === "bold" || cmd === "italic" || cmd === "underline" || cmd === "strikeThrough") {
        toggleInlineFormat(cmd);
        return;
      }

      if (!bodyEl.contains(document.activeElement)) {
        bodyEl.focus();
      }

      if (cmd === "removeFormat") {
        resetActiveFormat();
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode)) {
          document.execCommand("removeFormat", false, null);
          document.execCommand("styleWithCSS", false, true);
          document.execCommand("hiliteColor", false, "transparent");
          clearSelectionTextColor(bodyEl);
        } else {
          ensureCaretMatchesActiveFormat(bodyEl);
        }
        updateToolbarIndicators();
        scheduleSave();
        return;
      }

      document.execCommand(cmd, false, val);
      updateToolbarIndicators();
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
      const val = textSwatch.dataset.textColor;
      activeFormat.foreColor = val === "default" ? null : val;
      closePopovers();

      const sel = window.getSelection();
      const hasSelection =
        sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

      if (hasSelection) {
        if (val === "default") {
          clearSelectionTextColor(bodyEl);
        } else {
          document.execCommand("styleWithCSS", false, true);
          document.execCommand("foreColor", false, val);
        }
      } else {
        ensureCaretMatchesActiveFormat(bodyEl);
      }

      updateToolbarIndicators();
      scheduleSave();
      return;
    }

    const hlSwatch = e.target.closest("[data-highlight-color]");
    if (hlSwatch) {
      restoreSelection();
      const val = hlSwatch.dataset.highlightColor;
      activeFormat.hiliteColor = val === "transparent" ? null : val;
      closePopovers();

      const sel = window.getSelection();
      const hasSelection =
        sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

      if (hasSelection) {
        document.execCommand("styleWithCSS", false, true);
        document.execCommand("hiliteColor", false, val);
      } else {
        ensureCaretMatchesActiveFormat(bodyEl);
      }

      updateToolbarIndicators();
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
      return;
    }

    if (e.target.closest("#insert-explanation-btn")) {
      closePopovers();
      saveSelection();
      insertExplanationAtCursor();
    }
  });

  bodyEl.addEventListener("click", (e) => {
    closePopovers();
    if (isEditMode) {
      updateToolbarIndicators();
    }

    const removeBtn = e.target.closest(".explanation-remove-btn");
    if (removeBtn && isEditMode) {
      e.preventDefault();
      e.stopPropagation();
      removeBtn.closest(".explanation-block")?.remove();
      scheduleSave();
      return;
    }

    const expHeader = e.target.closest(".explanation-header");
    if (expHeader) {
      e.preventDefault();
      toggleExplanationBlock(expHeader.closest(".explanation-block"));
      return;
    }

    // In Read Mode, tapping anywhere on the point directly above an explanation toggles it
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
          toggleExplanationBlock(clickedBlock.nextElementSibling);
        }
      }
    }
  });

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
    resetActiveFormat();
    if (onCloseCallback) onCloseCallback();
  });
}

export function initEditorView({ onClose }) {
  onCloseCallback = onClose;

  document.addEventListener("selectionchange", () => {
    if (isEditMode && currentNoteId) {
      updateToolbarIndicators();
    }
  });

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
  isEditMode = isEmpty;
  isDirty = false;
  savedRange = null;
  activePopover = null;
  resetActiveFormat();
  renderEditorShell(liveNote);
}

export async function closeEditor({ notify = true } = {}) {
  if (isDirty && currentNoteId) {
    await persistNoteNow();
  }
  currentNoteId = null;
  isEditMode = false;
  resetActiveFormat();
  const container = document.getElementById("editor-view");
  if (container) container.innerHTML = "";
  if (notify && onCloseCallback) onCloseCallback();
}
