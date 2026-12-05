import { store, subscribe } from "../state/store.js";
import { updateNoteContent, togglePinNote, trashNote } from "../services/noteService.js";
import { openManageLockModal } from "./lockModal.js";

const CUSTOM_TEXT_COLORS_KEY = "nv_custom_text_colors";
const CUSTOM_HIGHLIGHT_COLORS_KEY = "nv_custom_highlight_colors";
const MAX_CUSTOM_COLORS = 20;

const BLOCK_TAGS = new Set(["DIV", "P", "H1", "H2", "H3", "LI", "BLOCKQUOTE"]);
const MAX_HISTORY = 100;
const DEFAULT_FONT_SIZE = 16;
const MIN_FONT_SIZE = 12;
const MAX_FONT_SIZE = 40;
const FONT_SIZE_STEP = 2;

const colorProbeEl = document.createElement("span");

let currentNoteId = null;
let currentNoteFontSize = DEFAULT_FONT_SIZE;
let isEditMode = false;
let saveTimer = null;
let isDirty = false;
let savedRange = null;
let activePopover = null; // "text" | "highlight" | null
let onCloseCallback = null;
let editorHeaderObserver = null;
let preserveFormatOnNextLine = false;

// Custom Undo / Redo history per open note
let undoStack = [];
let redoStack = [];
let historyTimer = null;
let isApplyingHistory = false;
let hasUnsnapshottedEdit = false;

// Sticky inline formatting for the currently open note
let activeFormat = {
  bold: false,
  italic: false,
  underline: false,
  strikeThrough: false,
  foreColor: null,
  hiliteColor: null
};

function loadCustomColors(storageKey) {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || "[]");
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const clean = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const hex = item.trim().toLowerCase();
      if (/^#[0-9a-f]{6}$/.test(hex) && !seen.has(hex)) {
        seen.add(hex);
        clean.push(hex);
        if (clean.length >= MAX_CUSTOM_COLORS) break;
      }
    }
    return clean;
  } catch {
    return [];
  }
}

function saveCustomColor(storageKey, hexColor) {
  const hex = (hexColor || "").trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(hex)) return;
  const existing = loadCustomColors(storageKey).filter((c) => c !== hex);
  existing.unshift(hex);
  localStorage.setItem(storageKey, JSON.stringify(existing.slice(0, MAX_CUSTOM_COLORS)));
}

function renderCustomSwatches(containerId, dividerId, storageKey, attrName) {
  const container = document.getElementById(containerId);
  const divider = document.getElementById(dividerId);
  if (!container) return;
  const colors = loadCustomColors(storageKey);
  const isEmpty = colors.length === 0;
  container.classList.toggle("hidden", isEmpty);
  if (divider) divider.classList.toggle("hidden", isEmpty);
  container.innerHTML = colors
    .map(
      (hex) => `
      <button
        type="button"
        class="swatch-btn"
        ${attrName}="${hex}"
        title="${hex}"
        style="background:${hex};"
      ></button>
    `
    )
    .join("");
  container.scrollLeft = 0;
}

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
  colorProbeEl.style.color = "";
  colorProbeEl.style.color = val;
  const parsed = colorProbeEl.style.color;
  if (!parsed || parsed === "rgba(0, 0, 0, 0)" || parsed === "transparent") {
    return null;
  }
  return parsed.toLowerCase();
}

function parseRgbColor(colorStr) {
  const normalized = normalizeColor(colorStr);
  if (!normalized) return null;
  const match = normalized.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/);
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] !== undefined ? Number(match[4]) : 1,
    css: normalized
  };
}

function getContrastTextColor(colorStr) {
  const rgb = parseRgbColor(colorStr);
  if (!rgb) return "#1c2430";
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
  return luminance > 0.55 ? "#1c2430" : "#ffffff";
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
  const body = document.getElementById("editor-body");
  const sel = window.getSelection();
  if (body && sel && sel.rangeCount > 0 && body.contains(sel.anchorNode)) {
    savedRange = sel.getRangeAt(0).cloneRange();
  }
}

function restoreSelection() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;
  if (!body.contains(document.activeElement)) {
    body.focus();
  }
  if (savedRange && savedRange.startContainer.isConnected && body.contains(savedRange.startContainer)) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
}

function isSelectionInsideExplanationLabel(bodyEl) {
  const sel = window.getSelection();
  if (!bodyEl || !sel || sel.rangeCount === 0 || !bodyEl.contains(sel.anchorNode)) {
    return false;
  }
  const el = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode;
  return Boolean(el?.closest(".explanation-label"));
}

function getFirstSelectedElement(range, bodyEl) {
  if (!range || !bodyEl) return null;
  if (!range.collapsed) {
    const root =
      range.commonAncestorContainer.nodeType === 3
        ? range.commonAncestorContainer.parentElement || bodyEl
        : range.commonAncestorContainer;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!bodyEl.contains(node)) continue;
      if (!range.intersectsNode(node)) continue;
      if (range.endContainer === node && range.endOffset === 0) continue;
      if (range.startContainer === node && range.startOffset >= node.nodeValue.length) continue;
      if (node.nodeValue.replace(/\u200B/g, "").length === 0) continue;
      return node.parentElement;
    }
  }
  const start = range.startContainer;
  if (start.nodeType === 3) return start.parentElement;
  const child = start.childNodes[range.startOffset];
  if (child) {
    return child.nodeType === 3 ? child.parentElement : child;
  }
  return start;
}

function flattenNestedHeadings(root) {
  let nested;
  while ((nested = root.querySelector("h1 h1, h1 h2, h2 h1, h2 h2"))) {
    const frag = document.createDocumentFragment();
    while (nested.firstChild) frag.appendChild(nested.firstChild);
    nested.replaceWith(frag);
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
  flattenNestedHeadings(temp);
  stripZeroWidthNodes(temp);
  return temp.innerHTML;
}

function shouldKeepPastedTextColor(rawColor) {
  const rgb = parseRgbColor(rawColor);
  if (!rgb || rgb.a < 0.1) return null;
  if (loadCustomColors(CUSTOM_TEXT_COLORS_KEY).some((hex) => normalizeColor(hex) === rgb.css)) {
    return rgb.css;
  }
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  // Strip neutral black/grey/white webpage body text so Light & Dark Mode stay readable
  if (max - min < 32 || max < 65 || min > 215) return null;
  return rgb.css;
}

function shouldKeepPastedBgColor(rawBg) {
  const rgb = parseRgbColor(rawBg);
  if (!rgb || rgb.a < 0.1) return null;
  if (loadCustomColors(CUSTOM_HIGHLIGHT_COLORS_KEY).some((hex) => normalizeColor(hex) === rgb.css)) {
    return rgb.css;
  }
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  // Strip white/grey/dark webpage containers; keep actual highlight colours
  if (max - min < 28 || max < 85) return null;
  return rgb.css;
}

function sanitizePastedHtml(rawHtml, { insideHeading = false } = {}) {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  const DROP_TAGS = new Set([
    "SCRIPT", "STYLE", "META", "LINK", "TITLE", "NOSCRIPT",
    "IFRAME", "OBJECT", "EMBED", "SVG", "CANVAS", "HEAD", "IMG", "INPUT", "BUTTON"
  ]);
  const WRAPPER_BLOCKS = new Set([
    "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "NAV", "TABLE", "TBODY", "THEAD", "TFOOT"
  ]);
  const BLOCK_RESULT_TAGS = new Set(["DIV", "P", "H1", "H2", "UL", "OL", "LI", "HR"]);

  function extractInlineStyles(el, isMark = false) {
    const style = {};
    const fw = el.style?.fontWeight || "";
    if (fw === "bold" || fw === "bolder" || Number(fw) >= 600) {
      style.fontWeight = "700";
    }
    if (el.style?.fontStyle === "italic") {
      style.fontStyle = "italic";
    }
    const dec = el.style?.textDecorationLine || el.style?.textDecoration || "";
    const decParts = [];
    if (dec.includes("underline")) decParts.push("underline");
    if (dec.includes("line-through")) decParts.push("line-through");
    if (decParts.length) style.textDecoration = decParts.join(" ");

    const keptColor = shouldKeepPastedTextColor(el.style?.color || el.getAttribute("color"));
    if (keptColor) style.color = keptColor;

    const keptBg =
      shouldKeepPastedBgColor(el.style?.backgroundColor) || (isMark ? "#fef08a" : null);
    if (keptBg) style.backgroundColor = keptBg;

    return style;
  }

  function applyStyles(target, styles) {
    Object.entries(styles).forEach(([k, v]) => {
      target.style[k] = v;
    });
  }

  function cleanChildren(parent) {
    const frag = document.createDocumentFragment();
    Array.from(parent.childNodes).forEach((child) => {
      const cleaned = cleanNode(child);
      if (cleaned) frag.appendChild(cleaned);
    });
    return frag;
  }

  function cleanNode(node) {
    if (node.nodeType === 3) {
      return document.createTextNode(node.nodeValue.replace(/\u200B/g, ""));
    }
    if (node.nodeType !== 1) return null;

    const tag = node.tagName;

    // Preserve NoteVault's own checklists & explanation blocks when copying between notes
    if (node.classList?.contains("checklist-item")) {
      const box = node.querySelector(".checklist-box");
      const checked = Boolean(box?.checked || box?.hasAttribute("checked"));
      const textEl = node.querySelector(".checklist-text");
      const holder = document.createElement("div");
      if (textEl) holder.appendChild(cleanChildren(textEl));
      return createChecklistNode("", checked, holder.innerHTML);
    }

    if (node.classList?.contains("explanation-block")) {
      const expBody = node.querySelector(".explanation-body");
      const rawLabel = (node.querySelector(".explanation-label")?.textContent || "")
        .replace(/^ⓘ\s*/, "")
        .trim();
      const holder = document.createElement("div");
      if (expBody) holder.appendChild(cleanChildren(expBody));
      return createExplanationNode(holder.innerHTML, false, rawLabel || "Explanation");
    }

    if (DROP_TAGS.has(tag)) return null;
    if (tag === "BR") return document.createElement("br");
    if (tag === "HR") return document.createElement("hr");

    // Unwrap Google Docs' fake outer <b style="font-weight:normal">
    if ((tag === "B" || tag === "STRONG") && node.style?.fontWeight === "normal") {
      return cleanChildren(node);
    }

    const children = cleanChildren(node);

    // Flatten redundant wrapper containers that only hold other blocks
    if (WRAPPER_BLOCKS.has(tag)) {
      const meaningful = Array.from(children.childNodes).filter(
        (n) => !(n.nodeType === 3 && !n.nodeValue.trim())
      );
      if (
        meaningful.length > 0 &&
        meaningful.every((n) => n.nodeType === 1 && BLOCK_RESULT_TAGS.has(n.tagName))
      ) {
        return children;
      }
    }

    if (tag === "H1") {
      const el = document.createElement("h1");
      applyStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "H2" || tag === "H3") {
      const el = document.createElement("h2");
      applyStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "H4" || tag === "H5" || tag === "H6") {
      const div = document.createElement("div");
      const strong = document.createElement("strong");
      applyStyles(strong, extractInlineStyles(node));
      strong.appendChild(children);
      div.appendChild(strong);
      return div;
    }

    if (tag === "UL" || tag === "OL" || tag === "LI") {
      const el = document.createElement(tag.toLowerCase());
      applyStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "P" || tag === "DIV" || tag === "BLOCKQUOTE" || tag === "PRE" || tag === "TR") {
      const div = document.createElement("div");
      applyStyles(div, extractInlineStyles(node));
      div.appendChild(children);
      return div;
    }

    if (tag === "TD" || tag === "TH") {
      const frag = document.createDocumentFragment();
      if (tag === "TH") {
        const strong = document.createElement("strong");
        strong.appendChild(children);
        frag.appendChild(strong);
      } else {
        frag.appendChild(children);
      }
      if (node.nextElementSibling) {
        frag.appendChild(document.createTextNode("  "));
      }
      return frag;
    }

    if (tag === "B" || tag === "STRONG") {
      const el = document.createElement("strong");
      applyStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "I" || tag === "EM") {
      const el = document.createElement("em");
      applyStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "U") {
      const el = document.createElement("u");
      applyStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "S" || tag === "STRIKE" || tag === "DEL") {
      const el = document.createElement("s");
      applyStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "A") {
      const href = node.getAttribute("href") || "";
      if (/^https?:\/\//i.test(href)) {
        const a = document.createElement("a");
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        applyStyles(a, extractInlineStyles(node));
        a.appendChild(children);
        return a;
      }
      return children;
    }

    // Inline elements (SPAN, FONT, MARK, CODE, etc.): keep only real styles, otherwise unwrap
    const styles = extractInlineStyles(node, tag === "MARK");
    if (Object.keys(styles).length > 0) {
      const span = document.createElement("span");
      applyStyles(span, styles);
      span.appendChild(children);
      return span;
    }

    return children;
  }

  const out = document.createElement("div");
  out.appendChild(cleanChildren(doc.body));

  // Unwrap a single plain DIV, or a single H1/H2 when pasting inside an existing heading
  const meaningfulChildren = Array.from(out.childNodes).filter(
    (n) => !(n.nodeType === 3 && !n.nodeValue.trim())
  );
  if (meaningfulChildren.length === 1 && meaningfulChildren[0].nodeType === 1) {
    const onlyEl = meaningfulChildren[0];
    const isPlainDiv =
      onlyEl.tagName === "DIV" &&
      !onlyEl.classList.contains("checklist-item") &&
      !onlyEl.classList.contains("explanation-block") &&
      !onlyEl.getAttribute("style");
    const isHeadingIntoHeading =
      insideHeading && (onlyEl.tagName === "H1" || onlyEl.tagName === "H2");

    if (isPlainDiv || isHeadingIntoHeading) {
      return sanitizeHtml(onlyEl.innerHTML);
    }
  }

  return sanitizeHtml(out.innerHTML);
}

function extractPlainText(bodyEl) {
  const clone = bodyEl.cloneNode(true);
  clone.querySelectorAll(".explanation-header").forEach((el) => {
    const lbl = (el.querySelector(".explanation-label")?.textContent || "")
      .replace(/^ⓘ\s*/, "")
      .trim();
    if (lbl && lbl.toLowerCase() !== "explanation") {
      const div = document.createElement("div");
      div.textContent = lbl;
      el.replaceWith(div);
    } else {
      el.remove();
    }
  });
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

/* ---------- Custom Undo / Redo History ---------- */

function getCleanBodyHtml(bodyEl) {
  const clone = bodyEl.cloneNode(true);
  stripZeroWidthNodes(clone);
  return clone.innerHTML;
}

function isEditableTextNodeForHistory(node) {
  const parent = node.parentElement;
  if (!parent) return true;
  if (
    parent.closest(".explanation-toggle-icon") ||
    parent.closest(".explanation-icon") ||
    parent.closest(".explanation-remove-btn")
  ) {
    return false;
  }
  return true;
}

function getCaretCharacterOffset(bodyEl) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !bodyEl.contains(sel.anchorNode)) {
    return null;
  }

  const range = sel.getRangeAt(0);
  const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return isEditableTextNodeForHistory(node)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    }
  });

  let offset = 0;
  let node;
  while ((node = walker.nextNode())) {
    if (node === range.startContainer) {
      offset += node.nodeValue.slice(0, range.startOffset).replace(/\u200B/g, "").length;
      return offset;
    }
    offset += node.nodeValue.replace(/\u200B/g, "").length;
  }

  const pre = document.createRange();
  pre.selectNodeContents(bodyEl);
  pre.setEnd(range.startContainer, range.startOffset);
  const frag = pre.cloneContents();
  frag
    .querySelectorAll?.(".explanation-toggle-icon, .explanation-icon, .explanation-remove-btn")
    .forEach((el) => el.remove());
  return (frag.textContent || "").replace(/\u200B/g, "").length;
}

function setCaretCharacterOffset(bodyEl, targetOffset) {
  if (targetOffset === null || targetOffset === undefined) {
    placeCaretInside(bodyEl, true);
    return;
  }

  const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return isEditableTextNodeForHistory(node)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    }
  });

  let remaining = targetOffset;
  let node;
  let lastNode = null;
  while ((node = walker.nextNode())) {
    lastNode = node;
    const len = node.nodeValue.length;
    if (remaining <= len) {
      const r = document.createRange();
      const sel = window.getSelection();
      r.setStart(node, Math.max(0, remaining));
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
      return;
    }
    remaining -= len;
  }

  if (lastNode) {
    const r = document.createRange();
    const sel = window.getSelection();
    r.setStart(lastNode, lastNode.nodeValue.length);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  } else {
    placeCaretInside(bodyEl, true);
  }
}

function updateHistoryButtons() {
  const undoBtn = document.getElementById("editor-undo-btn");
  const redoBtn = document.getElementById("editor-redo-btn");
  if (undoBtn) {
    undoBtn.disabled = undoStack.length <= 1 && !hasUnsnapshottedEdit;
  }
  if (redoBtn) {
    redoBtn.disabled = redoStack.length === 0;
  }
}

function clearHistory() {
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
  undoStack = [];
  redoStack = [];
  hasUnsnapshottedEdit = false;
  updateHistoryButtons();
}

function resetHistory(bodyEl) {
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
  undoStack = bodyEl
    ? [{ html: getCleanBodyHtml(bodyEl), caret: getCaretCharacterOffset(bodyEl), fontSize: currentNoteFontSize }]
    : [];
  redoStack = [];
  hasUnsnapshottedEdit = false;
  updateHistoryButtons();
}

function pushHistorySnapshot(bodyEl) {
  if (isApplyingHistory || !bodyEl) return;
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }

  const html = getCleanBodyHtml(bodyEl);
  const caret = getCaretCharacterOffset(bodyEl);
  const top = undoStack[undoStack.length - 1];

  hasUnsnapshottedEdit = false;

  if (top && top.html === html && top.fontSize === currentNoteFontSize) {
    top.caret = caret;
    updateHistoryButtons();
    return;
  }

  undoStack.push({ html, caret, fontSize: currentNoteFontSize });
  if (undoStack.length > MAX_HISTORY) {
    undoStack.shift();
  }
  redoStack = [];
  updateHistoryButtons();
}

function scheduleHistorySnapshot(bodyEl) {
  if (isApplyingHistory || !bodyEl) return;
  hasUnsnapshottedEdit = true;
  if (redoStack.length > 0) {
    redoStack = [];
  }
  updateHistoryButtons();
  if (historyTimer) clearTimeout(historyTimer);
  historyTimer = setTimeout(() => {
    pushHistorySnapshot(bodyEl);
  }, 450);
}

function restoreHistorySnapshot(bodyEl, snap) {
  isApplyingHistory = true;
  try {
    currentNoteFontSize = clampFontSize(Number(snap.fontSize) || DEFAULT_FONT_SIZE);
    applyNoteFontSize(bodyEl, currentNoteFontSize);
    bodyEl.innerHTML = snap.html;
    syncCheckboxesFromAttributes(bodyEl);
    normalizeExplanationHeaders(bodyEl);
    bodyEl.querySelectorAll(".explanation-body").forEach((expBody) => {
      expBody.setAttribute("contenteditable", String(isEditMode));
    });
    bodyEl.focus();
    setCaretCharacterOffset(bodyEl, snap.caret);
  } finally {
    isApplyingHistory = false;
  }

  hasUnsnapshottedEdit = false;
  saveSelection();
  syncActiveFormatFromSelection(bodyEl);
  updateHistoryButtons();
  updateToolbarIndicators();
  scheduleSave();
}

function performUndo() {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode || undoStack.length === 0) return;

  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }

  const currentHtml = getCleanBodyHtml(bodyEl);
  const currentCaret = getCaretCharacterOffset(bodyEl);
  const top = undoStack[undoStack.length - 1];

  if (currentHtml !== top.html || currentNoteFontSize !== top.fontSize) {
    redoStack.push({ html: currentHtml, caret: currentCaret, fontSize: currentNoteFontSize });
    restoreHistorySnapshot(bodyEl, top);
    return;
  }

  if (undoStack.length <= 1) {
    hasUnsnapshottedEdit = false;
    updateHistoryButtons();
    return;
  }

  const popped = undoStack.pop();
  redoStack.push({ html: popped.html, caret: currentCaret ?? popped.caret, fontSize: popped.fontSize });
  const target = undoStack[undoStack.length - 1];
  restoreHistorySnapshot(bodyEl, target);
}

function performRedo() {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode || redoStack.length === 0) return;

  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }

  const next = redoStack.pop();
  undoStack.push(next);
  if (undoStack.length > MAX_HISTORY) {
    undoStack.shift();
  }
  restoreHistorySnapshot(bodyEl, next);
}

/* ---------- Caret & Formatting Helpers ---------- */

function isCaretAtStartOf(range, el) {
  const pre = document.createRange();
  pre.selectNodeContents(el);
  pre.setEnd(range.startContainer, range.startOffset);
  return pre.toString().replace(/\u200B/g, "").length === 0;
}

function isCaretAtEndOf(range, el) {
  const post = document.createRange();
  post.selectNodeContents(el);
  post.setStart(range.endContainer, range.endOffset);
  return post.toString().replace(/\u200B/g, "").length === 0;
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

function syncActiveFormatFromSelection(bodyEl) {
  if (!bodyEl || !isEditMode || preserveFormatOnNextLine || isApplyingHistory) return;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !bodyEl.contains(sel.anchorNode)) return;

  const targetEl = getFirstSelectedElement(sel.getRangeAt(0), bodyEl);
  if (!targetEl || targetEl.closest(".explanation-header")) return;

  const effective = getCaretEffectiveStyle(targetEl, bodyEl);
  activeFormat.bold = effective.bold;
  activeFormat.italic = effective.italic;
  activeFormat.underline = effective.underline;
  activeFormat.strikeThrough = effective.strikeThrough;
  activeFormat.foreColor = effective.foreColor;
  activeFormat.hiliteColor = effective.hiliteColor;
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

  ["bold", "italic", "underline", "strikeThrough"].forEach((cmd) => {
    const btn = toolbar.querySelector(`[data-cmd="${cmd}"]`);
    if (btn) btn.classList.toggle("active", Boolean(activeFormat[cmd]));
  });

  const textBtn = document.getElementById("open-text-color-btn");
  const textInd = document.getElementById("text-color-indicator");
  const hasTextColor = Boolean(activeFormat.foreColor);
  if (textBtn) textBtn.classList.toggle("active", hasTextColor);
  if (textInd) {
    textInd.style.background = activeFormat.foreColor || "var(--text-muted)";
  }
  const activeForeNorm = normalizeColor(activeFormat.foreColor);
  toolbar.querySelectorAll("[data-text-color]").forEach((swatch) => {
    const val = swatch.dataset.textColor;
    const selected = hasTextColor
      ? normalizeColor(val) === activeForeNorm
      : val === "default";
    swatch.classList.toggle("selected", selected);
  });

  const hlBtn = document.getElementById("open-highlight-btn");
  const hlInd = document.getElementById("highlight-indicator");
  const hasHl = Boolean(activeFormat.hiliteColor);
  if (hlBtn) hlBtn.classList.toggle("active", hasHl);
  if (hlInd) {
    hlInd.style.background = activeFormat.hiliteColor || "transparent";
    hlInd.style.color = hasHl ? getContrastTextColor(activeFormat.hiliteColor) : "var(--text)";
    hlInd.classList.toggle("is-none", !hasHl);
  }
  const activeHlNorm = normalizeColor(activeFormat.hiliteColor);
  toolbar.querySelectorAll("[data-highlight-color]").forEach((swatch) => {
    const val = swatch.dataset.highlightColor;
    const selected = hasHl
      ? normalizeColor(val) === activeHlNorm
      : val === "transparent";
    swatch.classList.toggle("selected", selected);
  });

  const sel = window.getSelection();
  let blockTag = "P";
  let inUl = false;
  let inOl = false;

  if (sel && sel.rangeCount > 0 && bodyEl.contains(sel.anchorNode)) {
    const el = getFirstSelectedElement(sel.getRangeAt(0), bodyEl);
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

  const checklistBtn = document.getElementById("insert-checklist-btn");
  if (checklistBtn) {
    const { units } = getSelectedChecklistUnits(bodyEl);
    const allChecklist = units.length > 0 && units.every((u) => u.isChecklist);
    checklistBtn.classList.toggle("active", allChecklist);
  }

  const displaySize = getActiveFontSize(bodyEl);
  const sizeResetBtn = document.getElementById("font-size-reset-btn");
  const sizeDecBtn = document.getElementById("font-size-dec-btn");
  const sizeIncBtn = document.getElementById("font-size-inc-btn");
  if (sizeResetBtn) {
    sizeResetBtn.textContent = `${displaySize}`;
    sizeResetBtn.classList.toggle("active", displaySize !== DEFAULT_FONT_SIZE);
  }
  if (sizeDecBtn) sizeDecBtn.disabled = displaySize <= MIN_FONT_SIZE;
  if (sizeIncBtn) sizeIncBtn.disabled = displaySize >= MAX_FONT_SIZE;
}

function clampFontSize(size) {
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(size)));
}

function applyNoteFontSize(bodyEl, size) {
  if (!bodyEl) return;
  bodyEl.style.fontSize = `${clampFontSize(size)}px`;
}

function getActiveFontSize(bodyEl) {
  const sel = window.getSelection();
  if (
    bodyEl &&
    sel &&
    sel.rangeCount > 0 &&
    !sel.isCollapsed &&
    bodyEl.contains(sel.anchorNode) &&
    bodyEl.contains(sel.focusNode)
  ) {
    const el = getFirstSelectedElement(sel.getRangeAt(0), bodyEl);
    if (el && bodyEl.contains(el)) {
      const computed = parseFloat(window.getComputedStyle(el).fontSize);
      if (!Number.isNaN(computed)) {
        return clampFontSize(computed);
      }
    }
  }
  return currentNoteFontSize;
}

function selectNodesContents(nodes) {
  const valid = nodes.filter((n) => n && n.isConnected);
  if (valid.length === 0) return;

  const first = valid[0];
  const last = valid[valid.length - 1];
  const newRange = document.createRange();

  if (first.nodeType === 3) {
    newRange.setStart(first, 0);
  } else {
    const walker = document.createTreeWalker(first, NodeFilter.SHOW_TEXT);
    const firstText = walker.nextNode();
    if (firstText) {
      newRange.setStart(firstText, 0);
    } else {
      newRange.setStart(first, 0);
    }
  }

  if (last.nodeType === 3) {
    newRange.setEnd(last, last.nodeValue.length);
  } else {
    const walker = document.createTreeWalker(last, NodeFilter.SHOW_TEXT);
    let lastText = null;
    let t;
    while ((t = walker.nextNode())) lastText = t;
    if (lastText) {
      newRange.setEnd(lastText, lastText.nodeValue.length);
    } else {
      newRange.setEnd(last, last.childNodes.length);
    }
  }

  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(newRange);
}

function adjustTextSize(delta) {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode) return;

  restoreSelection();
  if (isSelectionInsideExplanationLabel(bodyEl)) return;

  const sel = window.getSelection();
  const hasSelection =
    sel &&
    sel.rangeCount > 0 &&
    !sel.isCollapsed &&
    bodyEl.contains(sel.anchorNode) &&
    bodyEl.contains(sel.focusNode);

  // Case 1: Text is selected -> resize only the selection
  if (hasSelection) {
    const currentPx = getActiveFontSize(bodyEl);
    const targetPx = delta === 0 ? currentNoteFontSize : clampFontSize(currentPx + delta);
    if (delta !== 0 && targetPx === currentPx) return;

    pushHistorySnapshot(bodyEl);

    document.execCommand("styleWithCSS", false, false);
    document.execCommand("fontSize", false, "7");

    const selectionNodes = [];
    bodyEl.querySelectorAll('font[size="7"]').forEach((fontEl) => {
      fontEl.querySelectorAll("[style]").forEach((child) => {
        if (child.style.fontSize) {
          child.style.fontSize = "";
          if (!child.getAttribute("style")?.trim()) {
            child.removeAttribute("style");
          }
        }
        if (child.classList.contains("nv-fs") && !child.getAttribute("style")) {
          const frag = document.createDocumentFragment();
          while (child.firstChild) frag.appendChild(child.firstChild);
          child.replaceWith(frag);
        }
      });

      if (delta === 0 && !fontEl.parentElement?.closest(".nv-fs")) {
        const frag = document.createDocumentFragment();
        const children = Array.from(fontEl.childNodes);
        children.forEach((n) => frag.appendChild(n));
        fontEl.replaceWith(frag);
        selectionNodes.push(...children);
        return;
      }

      const span = document.createElement("span");
      span.className = "nv-fs";
      span.style.fontSize = `${targetPx}px`;
      while (fontEl.firstChild) {
        span.appendChild(fontEl.firstChild);
      }
      fontEl.replaceWith(span);

      const parent = span.parentElement;
      const parentMeaningful = parent
        ? Array.from(parent.childNodes).filter(
            (n) => !(n.nodeType === 3 && n.nodeValue.replace(/\u200B/g, "") === "")
          )
        : [];
      if (
        parent &&
        parent.classList.contains("nv-fs") &&
        parentMeaningful.length === 1 &&
        parentMeaningful[0] === span
      ) {
        if (delta === 0) {
          const children = Array.from(span.childNodes);
          const frag = document.createDocumentFragment();
          children.forEach((n) => frag.appendChild(n));
          parent.replaceWith(frag);
          selectionNodes.push(...children);
        } else {
          parent.style.fontSize = span.style.fontSize;
          while (span.firstChild) {
            parent.appendChild(span.firstChild);
          }
          span.remove();
          selectionNodes.push(parent);
        }
      } else {
        selectionNodes.push(span);
      }
    });

    selectNodesContents(selectionNodes);
    saveSelection();
    pushHistorySnapshot(bodyEl);
    updateToolbarIndicators();
    scheduleSave();
    return;
  }

  // Case 2: Nothing is selected -> resize the entire note
  const nextNoteSize =
    delta === 0 ? DEFAULT_FONT_SIZE : clampFontSize(currentNoteFontSize + delta);
  const actualDelta = nextNoteSize - currentNoteFontSize;
  if (actualDelta === 0) return;

  pushHistorySnapshot(bodyEl);

  currentNoteFontSize = nextNoteSize;
  applyNoteFontSize(bodyEl, currentNoteFontSize);

  bodyEl.querySelectorAll("[style]").forEach((el) => {
    if (el.style.fontSize && el.style.fontSize.endsWith("px")) {
      const oldPx = parseFloat(el.style.fontSize);
      if (!Number.isNaN(oldPx)) {
        el.style.fontSize = `${clampFontSize(oldPx + actualDelta)}px`;
      }
    }
  });

  pushHistorySnapshot(bodyEl);
  updateToolbarIndicators();
  scheduleSave();
}

function toggleInlineFormat(cmd) {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode) return;

  if (!bodyEl.contains(document.activeElement)) {
    restoreSelection();
  }
  if (isSelectionInsideExplanationLabel(bodyEl)) return;

  const sel = window.getSelection();
  const hasSelection =
    sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

  if (hasSelection) {
    pushHistorySnapshot(bodyEl);
    const nextState = !activeFormat[cmd];
    activeFormat[cmd] = nextState;
    document.execCommand("styleWithCSS", false, true);
    document.execCommand(cmd, false, null);
    saveSelection();
    pushHistorySnapshot(bodyEl);
  } else {
    activeFormat[cmd] = !activeFormat[cmd];
    ensureCaretMatchesActiveFormat(bodyEl);
    saveSelection();
  }

  updateToolbarIndicators();
  scheduleSave();
}

function createChecklistNode(text = "", checked = false, html = null) {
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
  if (html !== null) {
    const cleaned = html.trim();
    textDiv.innerHTML = cleaned || "<br>";
  } else if (text) {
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

function isTopLevelBlockElement(node) {
  if (!node || node.nodeType !== 1) return false;
  return (
    BLOCK_TAGS.has(node.tagName) ||
    node.tagName === "UL" ||
    node.tagName === "OL" ||
    node.tagName === "HR" ||
    node.classList.contains("checklist-item") ||
    node.classList.contains("explanation-block")
  );
}

function hasVisibleContentInRange(r) {
  if (r.toString().replace(/\u200B/g, "").length > 0) return true;
  const frag = r.cloneContents();
  return Boolean(frag.querySelector && frag.querySelector("br, input, img"));
}

function doesRangeOverlapNode(range, node) {
  if (!range.intersectsNode(node)) return false;

  if (node.nodeType === 3) {
    if (range.endContainer === node && range.endOffset === 0) return false;
    if (range.startContainer === node && range.startOffset === node.nodeValue.length) return false;
    return true;
  }

  const startInside = node.contains(range.startContainer);
  const endInside = node.contains(range.endContainer);
  if (startInside && endInside) return true;

  if (endInside && !startInside) {
    const pre = document.createRange();
    pre.selectNodeContents(node);
    pre.setEnd(range.endContainer, range.endOffset);
    return hasVisibleContentInRange(pre);
  }

  if (startInside && !endInside) {
    const post = document.createRange();
    post.selectNodeContents(node);
    post.setStart(range.startContainer, range.startOffset);
    return hasVisibleContentInRange(post);
  }

  return true;
}

function getSelectedChecklistUnits(bodyEl) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !bodyEl.contains(sel.anchorNode)) {
    return { container: bodyEl, units: [], range: null };
  }

  const range = sel.getRangeAt(0);
  const startEl =
    range.startContainer.nodeType === 3
      ? range.startContainer.parentElement
      : range.startContainer;
  const endEl =
    range.endContainer.nodeType === 3
      ? range.endContainer.parentElement
      : range.endContainer;

  if (startEl?.closest(".explanation-header") || endEl?.closest(".explanation-header")) {
    return { container: bodyEl, units: [], range };
  }

  const startExp = startEl?.closest(".explanation-body");
  const endExp = endEl?.closest(".explanation-body");
  const container = startExp && startExp === endExp ? startExp : bodyEl;

  if (range.collapsed) {
    if (range.startContainer === container) {
      const child =
        container.childNodes[range.startOffset] ||
        container.childNodes[range.startOffset - 1];
      if (!child) return { container, units: [], range };
      if (child.nodeType === 1 && child.classList.contains("checklist-item")) {
        return { container, units: [{ type: "block", node: child, isChecklist: true }], range };
      }
      if (child.nodeType === 1 && (child.tagName === "HR" || child.classList.contains("explanation-block"))) {
        return { container, units: [], range };
      }
      if (child.nodeType === 1 && (child.tagName === "UL" || child.tagName === "OL")) {
        const firstLi = child.querySelector(":scope > li");
        return {
          container,
          units: firstLi ? [{ type: "list-item", node: firstLi, list: child, isChecklist: false }] : [],
          range
        };
      }
      if (isTopLevelBlockElement(child)) {
        return { container, units: [{ type: "block", node: child, isChecklist: false }], range };
      }
    }

    const checklistRow = startEl?.closest(".checklist-item");
    if (checklistRow && container.contains(checklistRow)) {
      return { container, units: [{ type: "block", node: checklistRow, isChecklist: true }], range };
    }

    const li = startEl?.closest("li");
    if (
      li &&
      container.contains(li) &&
      (li.parentElement?.tagName === "UL" || li.parentElement?.tagName === "OL")
    ) {
      return {
        container,
        units: [{ type: "list-item", node: li, list: li.parentElement, isChecklist: false }],
        range
      };
    }

    let direct = range.startContainer;
    while (direct && direct.parentNode !== container) {
      direct = direct.parentNode;
    }

    if (!direct || direct.parentNode !== container) {
      return { container, units: [], range };
    }

    if (direct.nodeType === 1 && (direct.tagName === "HR" || direct.classList.contains("explanation-block"))) {
      return { container, units: [], range };
    }

    if (isTopLevelBlockElement(direct)) {
      return { container, units: [{ type: "block", node: direct, isChecklist: false }], range };
    }

    const runNodes = [];
    let cur = direct;
    while (
      cur.previousSibling &&
      !isTopLevelBlockElement(cur.previousSibling) &&
      cur.previousSibling.nodeName !== "BR"
    ) {
      cur = cur.previousSibling;
    }
    while (cur && !isTopLevelBlockElement(cur) && cur.nodeName !== "BR") {
      runNodes.push(cur);
      cur = cur.nextSibling;
    }
    const trailingBr = cur && cur.nodeName === "BR" ? cur : null;
    return {
      container,
      units: [{ type: "inline-run", nodes: runNodes, trailingBr, isChecklist: false }],
      range
    };
  }

  const units = [];
  const children = Array.from(container.childNodes);
  let i = 0;

  while (i < children.length) {
    const child = children[i];

    if (child.nodeType === 1 && (child.tagName === "HR" || child.classList.contains("explanation-block"))) {
      i++;
      continue;
    }

    if (child.nodeType === 1 && (child.tagName === "UL" || child.tagName === "OL")) {
      if (doesRangeOverlapNode(range, child)) {
        Array.from(child.children).forEach((li) => {
          if (li.tagName === "LI" && doesRangeOverlapNode(range, li)) {
            units.push({ type: "list-item", node: li, list: child, isChecklist: false });
          }
        });
      }
      i++;
      continue;
    }

    if (isTopLevelBlockElement(child)) {
      if (doesRangeOverlapNode(range, child)) {
        units.push({
          type: "block",
          node: child,
          isChecklist: child.classList.contains("checklist-item")
        });
      }
      i++;
      continue;
    }

    const runNodes = [];
    while (i < children.length && !isTopLevelBlockElement(children[i]) && children[i].nodeName !== "BR") {
      runNodes.push(children[i]);
      i++;
    }
    let trailingBr = null;
    if (i < children.length && children[i].nodeName === "BR") {
      trailingBr = children[i];
      i++;
    }

    const overlapsRun =
      runNodes.some((n) => doesRangeOverlapNode(range, n)) ||
      (trailingBr && runNodes.length === 0 && doesRangeOverlapNode(range, trailingBr));

    const hasMeaningfulContent = runNodes.some(
      (n) => (n.textContent || "").replace(/\u200B/g, "").trim() !== ""
    );

    if (overlapsRun && (hasMeaningfulContent || trailingBr)) {
      units.push({ type: "inline-run", nodes: runNodes, trailingBr, isChecklist: false });
    }
  }

  return { container, units, range };
}

function toggleChecklistAtSelection() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;

  restoreSelection();
  if (isSelectionInsideExplanationLabel(body)) return;

  pushHistorySnapshot(body);

  const { container, units, range } = getSelectedChecklistUnits(body);

  // Empty editor or caret outside convertible lines -> insert a fresh checklist item
  if (units.length === 0) {
    const row = createChecklistNode("", false);
    container.appendChild(row);
    placeCaretInside(row.querySelector(".checklist-text"), false);
    saveSelection();
    pushHistorySnapshot(body);
    updateToolbarIndicators();
    scheduleSave();
    return;
  }

  const wasCollapsed = !range || range.collapsed;
  const allAreChecklists = units.every((u) => u.isChecklist);
  const resultNodes = [];

  if (allAreChecklists) {
    // Convert all selected checklist items back to normal lines
    units.forEach((unit) => {
      const textEl = unit.node.querySelector(".checklist-text");
      const line = document.createElement("div");
      const html = textEl ? textEl.innerHTML.trim() : "";
      line.innerHTML = html || "<br>";
      unit.node.replaceWith(line);
      resultNodes.push(line);
    });
  } else {
    // Convert selected non-checklist lines into checklists (keep existing checklists intact)
    const processedLists = new Set();
    const selectedLiSet = new Set(
      units.filter((u) => u.type === "list-item").map((u) => u.node)
    );

    units.forEach((unit) => {
      if (unit.type === "list-item") {
        if (processedLists.has(unit.list)) return;
        processedLists.add(unit.list);

        const frag = document.createDocumentFragment();
        let pendingList = null;

        Array.from(unit.list.children).forEach((li) => {
          if (li.tagName === "LI" && selectedLiSet.has(li)) {
            pendingList = null;
            const row = createChecklistNode("", false, li.innerHTML);
            frag.appendChild(row);
            resultNodes.push(row);
          } else {
            if (!pendingList) {
              pendingList = document.createElement(unit.list.tagName.toLowerCase());
              frag.appendChild(pendingList);
            }
            pendingList.appendChild(li);
          }
        });

        unit.list.replaceWith(frag);
      } else if (unit.type === "block") {
        if (unit.isChecklist) {
          resultNodes.push(unit.node);
        } else {
          const row = createChecklistNode("", false, unit.node.innerHTML);
          unit.node.replaceWith(row);
          resultNodes.push(row);
        }
      } else if (unit.type === "inline-run") {
        const temp = document.createElement("div");
        unit.nodes.forEach((n) => temp.appendChild(n.cloneNode(true)));
        const row = createChecklistNode("", false, temp.innerHTML);
        const anchor = unit.nodes[0] || unit.trailingBr;
        if (anchor) {
          anchor.before(row);
        }
        unit.nodes.forEach((n) => n.remove());
        if (unit.trailingBr) unit.trailingBr.remove();
        resultNodes.push(row);
      }
    });
  }

  // Restore caret or re-select converted lines so indicator updates & second click toggles right back
  if (resultNodes.length > 0) {
    const getTextTarget = (node) =>
      node.classList?.contains("checklist-item")
        ? node.querySelector(".checklist-text") || node
        : node;

    if (wasCollapsed) {
      const target = getTextTarget(resultNodes[0]);
      const isEmpty = target.textContent.replace(/\u200B/g, "").trim() === "";
      placeCaretInside(target, !isEmpty);
    } else {
      const firstTarget = getTextTarget(resultNodes[0]);
      const lastTarget = getTextTarget(resultNodes[resultNodes.length - 1]);
      const newRange = document.createRange();
      newRange.setStart(firstTarget, 0);
      newRange.setEnd(lastTarget, lastTarget.childNodes.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(newRange);
    }
  }

  saveSelection();
  pushHistorySnapshot(body);
  updateToolbarIndicators();
  scheduleSave();
}

function nodeHasMeaningfulContent(node) {
  if (!node) return false;
  if (node.nodeType === 3) {
    return node.nodeValue.replace(/\u200B/g, "").length > 0;
  }
  if (node.nodeType === 1) {
    if (node.tagName === "HR" || node.tagName === "IMG" || node.tagName === "INPUT") {
      return true;
    }
    if ((node.textContent || "").replace(/\u200B/g, "").length > 0) {
      return true;
    }
    return Boolean(node.querySelector("img, input, hr"));
  }
  if (node.nodeType === 11) {
    return Array.from(node.childNodes).some((n) => nodeHasMeaningfulContent(n));
  }
  return false;
}

function isEmptyShellNode(node) {
  if (!node) return false;
  if (node.nodeType === 3) {
    return node.nodeValue.replace(/\u200B/g, "").length === 0;
  }
  if (node.nodeType === 1) {
    if (node.tagName === "BR" || node.tagName === "HR" || node.tagName === "IMG" || node.tagName === "INPUT") {
      return false;
    }
    return (
      (node.textContent || "").replace(/\u200B/g, "").length === 0 &&
      !node.querySelector("br, img, input, hr")
    );
  }
  return false;
}

function trimEdgeForDivider(parent, side) {
  const getEdge = () => (side === "start" ? parent.firstChild : parent.lastChild);

  while (getEdge() && isEmptyShellNode(getEdge())) {
    getEdge().remove();
  }

  const edge = getEdge();
  if (edge && edge.nodeType === 1 && edge.tagName === "BR") {
    edge.remove();
    while (getEdge() && isEmptyShellNode(getEdge())) {
      getEdge().remove();
    }
  }
}

function findNextBrAfterCaret(containerEl, collapsedRange) {
  const brs = Array.from(containerEl.querySelectorAll("br"));
  for (const br of brs) {
    const brRange = document.createRange();
    brRange.setStartBefore(br);
    brRange.collapse(true);
    if (collapsedRange.compareBoundaryPoints(Range.START_TO_START, brRange) <= 0) {
      return br;
    }
  }
  return null;
}

function placeCaretAfterDivider(hr) {
  const next = hr.nextSibling;

  if (
    next &&
    next.nodeType === 1 &&
    next.tagName !== "HR" &&
    !next.classList.contains("explanation-block")
  ) {
    if (next.classList.contains("checklist-item")) {
      placeCaretInside(next.querySelector(".checklist-text") || next, false);
      return;
    }
    if (next.tagName === "UL" || next.tagName === "OL") {
      const firstLi = next.querySelector(":scope > li");
      if (firstLi) {
        placeCaretInside(firstLi, false);
        return;
      }
    }
    placeCaretInside(next, false);
    return;
  }

  if (next && next.nodeType === 3 && next.nodeValue.replace(/\u200B/g, "").length > 0) {
    const r = document.createRange();
    const sel = window.getSelection();
    r.setStart(next, 0);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    return;
  }

  const nextLine = document.createElement("div");
  nextLine.innerHTML = "<br>";
  hr.after(nextLine);
  placeCaretInside(nextLine, false);
}

function insertDividerAtCursor() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;

  restoreSelection();
  if (isSelectionInsideExplanationLabel(body)) return;

  pushHistorySnapshot(body);
  const sel = window.getSelection();
  const hr = document.createElement("hr");

  const finish = () => {
    placeCaretAfterDivider(hr);
    pushHistorySnapshot(body);
    saveSelection();
    syncActiveFormatFromSelection(body);
    updateToolbarIndicators();
    scheduleSave();
  };

  if (!sel || sel.rangeCount === 0 || !body.contains(sel.anchorNode)) {
    body.append(hr);
    finish();
    return;
  }

  const range = sel.getRangeAt(0).cloneRange();
  if (!range.collapsed) {
    range.collapse(false);
  }

  const startEl =
    range.startContainer.nodeType === 3
      ? range.startContainer.parentElement
      : range.startContainer;

  const expBody = startEl?.closest(".explanation-body");
  const container = expBody && body.contains(expBody) ? expBody : body;

  // Cursor on explanation header -> insert right after that explanation block
  const expBlock = !expBody ? startEl?.closest(".explanation-block") : null;
  if (expBlock && expBlock.parentNode === body) {
    expBlock.after(hr);
    finish();
    return;
  }

  // Checklist item -> split at exact caret position
  const checklistRow = startEl?.closest(".checklist-item");
  if (checklistRow && checklistRow.parentNode === container) {
    const textEl = checklistRow.querySelector(".checklist-text");
    if (textEl && textEl.contains(range.startContainer)) {
      const afterRange = document.createRange();
      afterRange.setStart(range.startContainer, range.startOffset);
      afterRange.setEnd(textEl, textEl.childNodes.length);
      const afterFrag = afterRange.extractContents();

      trimEdgeForDivider(textEl, "end");
      trimEdgeForDivider(afterFrag, "start");

      const hasBefore = nodeHasMeaningfulContent(textEl);
      const hasAfter = nodeHasMeaningfulContent(afterFrag);

      if (!hasBefore && hasAfter) {
        textEl.appendChild(afterFrag);
        checklistRow.before(hr);
      } else if (hasBefore && hasAfter) {
        const holder = document.createElement("div");
        holder.appendChild(afterFrag);
        const newRow = createChecklistNode("", false, holder.innerHTML);
        checklistRow.after(hr, newRow);
      } else {
        if (!hasBefore) textEl.innerHTML = "<br>";
        checklistRow.after(hr);
      }
    } else {
      checklistRow.after(hr);
    }
    finish();
    return;
  }

  // Bullet / numbered list -> split list right at the caret
  const li = startEl?.closest("li");
  const list = li?.parentElement;
  if (li && list && (list.tagName === "UL" || list.tagName === "OL") && list.parentNode === container) {
    const afterRange = document.createRange();
    afterRange.setStart(range.startContainer, range.startOffset);
    afterRange.setEnd(li, li.childNodes.length);
    const afterFrag = afterRange.extractContents();

    trimEdgeForDivider(li, "end");
    trimEdgeForDivider(afterFrag, "start");

    const hasBefore = nodeHasMeaningfulContent(li);
    const hasAfter = nodeHasMeaningfulContent(afterFrag);

    const trailingItems = [];
    let sibling = li.nextElementSibling;
    while (sibling) {
      const next = sibling.nextElementSibling;
      trailingItems.push(sibling);
      sibling = next;
    }

    if (!hasBefore && hasAfter) {
      li.appendChild(afterFrag);
      if (!li.previousElementSibling) {
        list.before(hr);
      } else {
        const splitList = document.createElement(list.tagName.toLowerCase());
        splitList.appendChild(li);
        trailingItems.forEach((item) => splitList.appendChild(item));
        list.after(hr, splitList);
      }
    } else if (hasBefore && hasAfter) {
      const newLi = document.createElement("li");
      newLi.appendChild(afterFrag);
      const splitList = document.createElement(list.tagName.toLowerCase());
      splitList.appendChild(newLi);
      trailingItems.forEach((item) => splitList.appendChild(item));
      list.after(hr, splitList);
    } else {
      if (!hasBefore) li.innerHTML = "<br>";
      if (trailingItems.length > 0) {
        const splitList = document.createElement(list.tagName.toLowerCase());
        trailingItems.forEach((item) => splitList.appendChild(item));
        list.after(hr, splitList);
      } else {
        list.after(hr);
      }
    }
    finish();
    return;
  }

  // Caret directly on the container between child nodes
  if (range.startContainer === container) {
    const refNode = container.childNodes[range.startOffset] || null;
    if (refNode) {
      container.insertBefore(hr, refNode);
    } else {
      container.appendChild(hr);
    }
    finish();
    return;
  }

  let direct = range.startContainer;
  while (direct && direct.parentNode !== container) {
    direct = direct.parentNode;
  }

  if (!direct || direct.parentNode !== container) {
    container.appendChild(hr);
    finish();
    return;
  }

  // Block element (DIV, P, H1, H2, H3, BLOCKQUOTE) -> split right at caret (handles <br>-separated lines too)
  if (direct.nodeType === 1 && BLOCK_TAGS.has(direct.tagName)) {
    const afterRange = document.createRange();
    afterRange.setStart(range.startContainer, range.startOffset);
    afterRange.setEnd(direct, direct.childNodes.length);
    const afterFrag = afterRange.extractContents();

    trimEdgeForDivider(direct, "end");
    trimEdgeForDivider(afterFrag, "start");

    const hasBefore = nodeHasMeaningfulContent(direct);
    const hasAfter = nodeHasMeaningfulContent(afterFrag);

    if (!hasBefore && !hasAfter) {
      direct.replaceWith(hr);
    } else if (!hasBefore && hasAfter) {
      direct.innerHTML = "";
      direct.appendChild(afterFrag);
      direct.before(hr);
    } else if (hasBefore && hasAfter) {
      const hasNestedBlocks = Array.from(afterFrag.childNodes).some((n) =>
        isTopLevelBlockElement(n)
      );
      if (hasNestedBlocks) {
        direct.after(hr, afterFrag);
      } else {
        const afterBlock = document.createElement(direct.tagName.toLowerCase());
        afterBlock.appendChild(afterFrag);
        direct.after(hr, afterBlock);
      }
    } else {
      direct.after(hr);
    }
    finish();
    return;
  }

  // Bare text node or inline element directly inside container
  if (direct.nodeType === 3) {
    let insertBeforeNode = null;
    if (range.startOffset === 0) {
      insertBeforeNode = direct;
    } else if (range.startOffset >= direct.nodeValue.length) {
      insertBeforeNode = direct.nextSibling;
    } else {
      insertBeforeNode = direct.splitText(range.startOffset);
    }
    if (insertBeforeNode) {
      container.insertBefore(hr, insertBeforeNode);
    } else {
      container.appendChild(hr);
    }
  } else if (direct.nodeType === 1 && direct.tagName === "BR") {
    direct.replaceWith(hr);
  } else if (direct.nodeType === 1 && direct.tagName !== "HR") {
    const afterRange = document.createRange();
    afterRange.setStart(range.startContainer, range.startOffset);
    afterRange.setEnd(direct, direct.childNodes.length);
    const afterFrag = afterRange.extractContents();

    trimEdgeForDivider(direct, "end");
    trimEdgeForDivider(afterFrag, "start");

    const hasBefore = nodeHasMeaningfulContent(direct);
    const hasAfter = nodeHasMeaningfulContent(afterFrag);

    if (!hasBefore && hasAfter) {
      direct.innerHTML = "";
      direct.appendChild(afterFrag);
      direct.before(hr);
    } else if (hasBefore && hasAfter) {
      const afterInline = direct.cloneNode(false);
      afterInline.appendChild(afterFrag);
      direct.after(hr, afterInline);
    } else if (!hasBefore) {
      direct.replaceWith(hr);
    } else {
      direct.after(hr);
    }
  } else {
    direct.after(hr);
  }

  // Clean up a single boundary <br> when splitting bare <br>-separated lines
  if (hr.previousSibling?.nodeType === 1 && hr.previousSibling.tagName === "BR") {
    hr.previousSibling.remove();
  }
  if (
    hr.nextSibling?.nodeType === 1 &&
    hr.nextSibling.tagName === "BR" &&
    hr.nextSibling.nextSibling
  ) {
    hr.nextSibling.remove();
  }

  finish();
}

function createExplanationNode(html = "", collapsed = false, labelText = "Explanation") {
  const safeLabel = (labelText || "").replace(/^ⓘ\s*/, "").trim() || "Explanation";

  const block = document.createElement("div");
  block.className = `explanation-block${collapsed ? " is-collapsed" : ""}`;
  block.setAttribute("data-collapsed", String(collapsed));

  const header = document.createElement("div");
  header.className = "explanation-header";
  header.setAttribute("contenteditable", "false");
  header.innerHTML = `
    <span class="explanation-toggle-icon">${collapsed ? "▸" : "▾"}</span>
    <span class="explanation-icon">ⓘ</span>
    <span class="explanation-label" contenteditable="${isEditMode}" data-placeholder="Explanation">${escapeHtml(safeLabel)}</span>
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

function normalizeExplanationHeaders(bodyEl) {
  bodyEl.querySelectorAll(".explanation-block").forEach((block) => {
    const header = block.querySelector(".explanation-header");
    if (!header) return;
    const label = header.querySelector(".explanation-label");
    if (!label) return;

    // Upgrade older notes where "ⓘ" was inside .explanation-label
    if (!header.querySelector(".explanation-icon")) {
      const iconSpan = document.createElement("span");
      iconSpan.className = "explanation-icon";
      iconSpan.textContent = "ⓘ";
      label.before(iconSpan);
      const cleaned = (label.textContent || "").replace(/^ⓘ\s*/, "").trim();
      label.textContent = cleaned || "Explanation";
    }

    label.setAttribute("data-placeholder", "Explanation");
    label.setAttribute("contenteditable", String(isEditMode));
    if (!(label.textContent || "").replace(/\u200B/g, "").trim()) {
      label.textContent = "Explanation";
    }
  });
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
  normalizeExplanationHeaders(bodyEl);
  bodyEl.querySelectorAll(".explanation-block").forEach((block) => {
    toggleExplanationBlock(block, collapsedState);
    const expBody = block.querySelector(".explanation-body");
    if (expBody) {
      expBody.setAttribute("contenteditable", String(isEditMode));
    }
    const label = block.querySelector(".explanation-label");
    if (label) {
      label.setAttribute("contenteditable", String(isEditMode));
    }
  });
}

function insertExplanationAtCursor() {
  const body = document.getElementById("editor-body");
  if (!body || !isEditMode) return;

  restoreSelection();
  if (isSelectionInsideExplanationLabel(body)) return;

  pushHistorySnapshot(body);
  const sel = window.getSelection();
  const block = createExplanationNode("", false);
  const nextLine = document.createElement("div");
  nextLine.innerHTML = "<br>";

  const finish = () => {
    placeCaretInside(block.querySelector(".explanation-body"), false);
    saveSelection();
    pushHistorySnapshot(body);
    syncActiveFormatFromSelection(body);
    updateToolbarIndicators();
    scheduleSave();
  };

  if (sel && sel.rangeCount > 0 && body.contains(sel.anchorNode)) {
    const range = sel.getRangeAt(0).cloneRange();
    if (!range.collapsed) range.collapse(false);

    const rawNode = range.startContainer;
    const el = rawNode.nodeType === 3 ? rawNode.parentElement : rawNode;

    const existingExp = el?.closest(".explanation-block");
    if (existingExp && existingExp.parentNode === body) {
      existingExp.after(block, nextLine);
      finish();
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

      finish();
      return;
    }

    let anchorBlock = rawNode;
    while (anchorBlock && anchorBlock.parentNode !== body) {
      anchorBlock = anchorBlock.parentNode;
    }

    if (anchorBlock && anchorBlock.parentNode === body) {
      // Bare text / inline run directly inside body -> wrap only the current line up to <br>
      if (!isTopLevelBlockElement(anchorBlock)) {
        const runNodes = [];
        let cur = anchorBlock;
        while (
          cur.previousSibling &&
          !isTopLevelBlockElement(cur.previousSibling) &&
          cur.previousSibling.nodeName !== "BR"
        ) {
          cur = cur.previousSibling;
        }
        while (cur && !isTopLevelBlockElement(cur) && cur.nodeName !== "BR") {
          runNodes.push(cur);
          cur = cur.nextSibling;
        }
        const trailingBr = cur && cur.nodeName === "BR" ? cur : null;

        if (runNodes.length > 0) {
          const wrapper = document.createElement("div");
          runNodes[0].before(wrapper);
          runNodes.forEach((n) => wrapper.appendChild(n));
          if (trailingBr) trailingBr.remove();
          anchorBlock = wrapper;
        }
      }

      // Split multi-line <br>-separated blocks right after the current line
      if (anchorBlock.nodeType === 1 && BLOCK_TAGS.has(anchorBlock.tagName)) {
        const nextBr = findNextBrAfterCaret(anchorBlock, range);
        if (nextBr) {
          const afterRange = document.createRange();
          afterRange.setStartAfter(nextBr);
          afterRange.setEnd(anchorBlock, anchorBlock.childNodes.length);
          const afterFrag = afterRange.extractContents();
          nextBr.remove();

          trimEdgeForDivider(afterFrag, "start");
          if (nodeHasMeaningfulContent(afterFrag)) {
            const afterBlock = document.createElement(anchorBlock.tagName.toLowerCase());
            afterBlock.appendChild(afterFrag);
            anchorBlock.after(block, afterBlock);
            finish();
            return;
          }
        }
      }

      if (anchorBlock.nextSibling) {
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

  finish();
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
    const label = block.querySelector(".explanation-label");
    if (label) {
      const cleaned = (label.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
      label.textContent = cleaned || "Explanation";
      label.setAttribute("contenteditable", "false");
    }
    const expBody = block.querySelector(".explanation-body");
    if (expBody) expBody.setAttribute("contenteditable", "false");
  });
  const contentHtml = sanitizeHtml(saveClone.innerHTML);
  const plainText = extractPlainText(bodyEl);

  isDirty = false;

  const writePromise = updateNoteContent(store.user.uid, currentNoteId, {
    title,
    contentHtml,
    plainText,
    fontSize: currentNoteFontSize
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
    normalizeExplanationHeaders(bodyEl);
    bodyEl.querySelectorAll(".explanation-body").forEach((expBody) => {
      expBody.setAttribute("contenteditable", "true");
    });
    if (undoStack.length === 0) {
      resetHistory(bodyEl);
    }
  }

  if (isEditMode) {
    modeBtn.textContent = "✓ Done";
    modeBtn.className = "btn btn-primary btn-pill";
    if (focusBody) {
      bodyEl.focus();
      placeCaretInside(bodyEl, true);
      saveSelection();
      syncActiveFormatFromSelection(bodyEl);
    }
    updateHistoryButtons();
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
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (editorHeaderObserver) {
    editorHeaderObserver.disconnect();
    editorHeaderObserver = null;
  }
  currentNoteId = null;
  isEditMode = false;
  isDirty = false;
  savedRange = null;
  activePopover = null;
  preserveFormatOnNextLine = false;
  resetActiveFormat();
  clearHistory();
  const container = document.getElementById("editor-view");
  if (container) container.innerHTML = "";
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
          <button type="button" class="tool-btn font-size-badge" id="font-size-reset-btn" title="Reset text size to default (16px)">16</button>
          <button type="button" class="tool-btn" id="font-size-inc-btn" title="Increase text size">A+</button>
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
          </div>

          <div class="picker-wrap">
            <button type="button" class="tool-btn" id="open-highlight-btn" title="Highlight colour">
              <span id="highlight-indicator" class="highlight-indicator is-none">H</span>
            </button>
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
  applyNoteFontSize(bodyEl, currentNoteFontSize);
  bodyEl.innerHTML = note.contentHtml || "";
  flattenNestedHeadings(bodyEl);
  syncCheckboxesFromAttributes(bodyEl);
  normalizeExplanationHeaders(bodyEl);
  resetHistory(bodyEl);
  renderCustomSwatches("custom-text-swatches", "text-color-divider", CUSTOM_TEXT_COLORS_KEY, "data-text-color");
  renderCustomSwatches("custom-highlight-swatches", "highlight-color-divider", CUSTOM_HIGHLIGHT_COLORS_KEY, "data-highlight-color");
  attachEditorEvents();
  applyEditModeUI(isEditMode);
  observeEditorHeaderHeight();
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
    if (!isEditMode || isApplyingHistory) return;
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
    scheduleHistorySnapshot(bodyEl);
    scheduleSave();
  });

  bodyEl.addEventListener("compositionstart", () => {
    if (isEditMode && hasAnyActiveFormat() && !isSelectionInsideExplanationLabel(bodyEl)) {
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
    e.preventDefault();
  });

  function applyTextColor(val) {
    restoreSelection();
    if (isSelectionInsideExplanationLabel(bodyEl)) {
      closePopovers();
      return;
    }

    if (val && val !== "default") {
      saveCustomColor(CUSTOM_TEXT_COLORS_KEY, val);
      renderCustomSwatches("custom-text-swatches", "text-color-divider", CUSTOM_TEXT_COLORS_KEY, "data-text-color");
      const input = document.getElementById("custom-text-color-input");
      if (input) input.value = val;
    }

    activeFormat.foreColor = val === "default" ? null : val;
    closePopovers();

    const sel = window.getSelection();
    const hasSelection =
      sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

    if (hasSelection) {
      pushHistorySnapshot(bodyEl);
      if (val === "default") {
        clearSelectionTextColor(bodyEl);
      } else {
        document.execCommand("styleWithCSS", false, true);
        document.execCommand("foreColor", false, val);
      }
      pushHistorySnapshot(bodyEl);
    } else {
      ensureCaretMatchesActiveFormat(bodyEl);
    }

    saveSelection();
    updateToolbarIndicators();
    scheduleSave();
  }

  function applyHighlightColor(val) {
    restoreSelection();
    if (isSelectionInsideExplanationLabel(bodyEl)) {
      closePopovers();
      return;
    }

    if (val && val !== "transparent") {
      saveCustomColor(CUSTOM_HIGHLIGHT_COLORS_KEY, val);
      renderCustomSwatches("custom-highlight-swatches", "highlight-color-divider", CUSTOM_HIGHLIGHT_COLORS_KEY, "data-highlight-color");
      const input = document.getElementById("custom-highlight-color-input");
      if (input) input.value = val;
    }

    activeFormat.hiliteColor = val === "transparent" ? null : val;
    closePopovers();

    const sel = window.getSelection();
    const hasSelection =
      sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

    if (hasSelection) {
      pushHistorySnapshot(bodyEl);
      document.execCommand("styleWithCSS", false, true);
      document.execCommand("hiliteColor", false, val);
      pushHistorySnapshot(bodyEl);
    } else {
      ensureCaretMatchesActiveFormat(bodyEl);
    }

    saveSelection();
    updateToolbarIndicators();
    scheduleSave();
  }

  toolbar.addEventListener("change", (e) => {
    if (!isEditMode) return;
    if (e.target.id === "custom-text-color-input") {
      applyTextColor(e.target.value);
    } else if (e.target.id === "custom-highlight-color-input") {
      applyHighlightColor(e.target.value);
    }
  });

  // Checkboxes stay interactive in both Read Mode and Edit Mode
  bodyEl.addEventListener("change", (e) => {
    if (!e.target.classList.contains("checklist-box")) return;
    const box = e.target;
    if (isEditMode) pushHistorySnapshot(bodyEl);
    if (box.checked) {
      box.setAttribute("checked", "");
    } else {
      box.removeAttribute("checked");
    }
    box.closest(".checklist-item")?.classList.toggle("checked", box.checked);
    if (isEditMode) pushHistorySnapshot(bodyEl);
    persistNoteNow();
  });

  bodyEl.addEventListener("focusout", (e) => {
    if (!isEditMode) return;
    const label = e.target?.closest?.(".explanation-label");
    if (!label) return;
    const cleaned = (label.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
    const nextText = cleaned || "Explanation";
    if (label.textContent !== nextText) {
      label.textContent = nextText;
      scheduleSave();
    }
  });

  bodyEl.addEventListener("keydown", (e) => {
    if (!isEditMode) return;

    const selForLabel = window.getSelection();
    const labelAnchor = selForLabel?.rangeCount ? selForLabel.anchorNode : null;
    const activeLabel = (
      labelAnchor?.nodeType === 3 ? labelAnchor.parentElement : labelAnchor
    )?.closest?.(".explanation-label");

    if (activeLabel) {
      if (e.key === "Enter") {
        e.preventDefault();
        const cleaned = (activeLabel.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
        activeLabel.textContent = cleaned || "Explanation";
        const expBlock = activeLabel.closest(".explanation-block");
        if (expBlock) {
          toggleExplanationBlock(expBlock, false);
          const expBody = expBlock.querySelector(".explanation-body");
          if (expBody) placeCaretInside(expBody, false);
        }
        pushHistorySnapshot(bodyEl);
        scheduleSave();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        activeLabel.blur();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === "b" || k === "i" || k === "u") {
          e.preventDefault();
          return;
        }
      }
      return;
    }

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

    // Protect explanation blocks from accidental Backspace (below) or Delete (above)
    if ((e.key === "Backspace" || e.key === "Delete") && sel.isCollapsed) {
      const range = sel.getRangeAt(0);
      const insideExp =
        (range.startContainer.nodeType === 3
          ? range.startContainer.parentElement
          : range.startContainer
        )?.closest(".explanation-block");

      if (!insideExp) {
        if (range.startContainer === bodyEl) {
          const adj =
            e.key === "Backspace"
              ? bodyEl.childNodes[range.startOffset - 1]
              : bodyEl.childNodes[range.startOffset];
          if (adj?.nodeType === 1 && adj.classList.contains("explanation-block")) {
            e.preventDefault();
            return;
          }
        } else {
          let directChild = range.startContainer;
          while (directChild && directChild.parentNode !== bodyEl) {
            directChild = directChild.parentNode;
          }

          if (directChild && directChild.parentNode === bodyEl) {
            if (e.key === "Backspace" && isCaretAtStartOf(range, directChild)) {
              const prev = directChild.previousElementSibling;
              if (prev?.classList.contains("explanation-block")) {
                e.preventDefault();
                const isDirectEmpty =
                  directChild.nodeType === 1 &&
                  !directChild.classList.contains("checklist-item") &&
                  directChild.tagName !== "HR" &&
                  directChild.textContent.replace(/\u200B/g, "").trim() === "";

                // If it's an extra blank line with more content below, remove only the blank line
                if (isDirectEmpty && directChild.nextElementSibling) {
                  pushHistorySnapshot(bodyEl);
                  const nextSibling = directChild.nextElementSibling;
                  directChild.remove();
                  const prevExpBody = prev.querySelector(".explanation-body");
                  if (prevExpBody && !prev.classList.contains("is-collapsed")) {
                    placeCaretInside(prevExpBody, true);
                  } else if (
                    prev.previousElementSibling &&
                    !prev.previousElementSibling.classList.contains("explanation-block") &&
                    prev.previousElementSibling.tagName !== "HR"
                  ) {
                    const target = prev.previousElementSibling.classList.contains("checklist-item")
                      ? prev.previousElementSibling.querySelector(".checklist-text")
                      : prev.previousElementSibling;
                    placeCaretInside(target, true);
                  } else if (
                    nextSibling &&
                    !nextSibling.classList.contains("explanation-block") &&
                    nextSibling.tagName !== "HR"
                  ) {
                    placeCaretInside(nextSibling, false);
                  }
                  pushHistorySnapshot(bodyEl);
                  scheduleSave();
                }
                return;
              }
            }

            if (e.key === "Delete" && isCaretAtEndOf(range, directChild)) {
              const next = directChild.nextElementSibling;
              if (next?.classList.contains("explanation-block")) {
                e.preventDefault();
                return;
              }
            }
          }
        }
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
        pushHistorySnapshot(bodyEl);
        const prev = expBlock?.previousElementSibling;
        expBlock?.remove();
        if (prev) {
          placeCaretInside(prev, true);
        } else {
          placeCaretInside(bodyEl, false);
        }
        pushHistorySnapshot(bodyEl);
        scheduleSave();
        return;
      }

      if (e.key === "Enter") {
        pushHistorySnapshot(bodyEl);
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
            preserveFormatOnNextLine = true;
            requestAnimationFrame(() => {
              preserveFormatOnNextLine = false;
              ensureCaretMatchesActiveFormat(bodyEl);
              updateToolbarIndicators();
            });
          }
          pushHistorySnapshot(bodyEl);
          scheduleSave();
          return;
        }
        if (hasAnyActiveFormat()) {
          preserveFormatOnNextLine = true;
          requestAnimationFrame(() => {
            preserveFormatOnNextLine = false;
            ensureCaretMatchesActiveFormat(bodyEl);
            updateToolbarIndicators();
          });
        }
      }
      return;
    }

    const checklistRow = el?.closest(".checklist-item");
    if (checklistRow) {
      const textEl = checklistRow.querySelector(".checklist-text");

      if (e.key === "Enter") {
        e.preventDefault();
        pushHistorySnapshot(bodyEl);
        if (!textEl || textEl.textContent.replace(/\u200B/g, "").trim() === "") {
          const normalLine = document.createElement("div");
          normalLine.innerHTML = "<br>";
          checklistRow.replaceWith(normalLine);
          placeCaretInside(normalLine, false);
        } else {
          const range = sel.getRangeAt(0);
          if (!range.collapsed) range.deleteContents();
          const afterRange = document.createRange();
          afterRange.setStart(range.startContainer, range.startOffset);
          afterRange.setEnd(textEl, textEl.childNodes.length);
          const afterFrag = afterRange.extractContents();
          if (!nodeHasMeaningfulContent(textEl)) textEl.innerHTML = "<br>";

          const holder = document.createElement("div");
          holder.appendChild(afterFrag);
          const nextRow = createChecklistNode("", false, holder.innerHTML);
          checklistRow.after(nextRow);
          placeCaretInside(nextRow.querySelector(".checklist-text"), false);
        }
        if (hasAnyActiveFormat()) {
          preserveFormatOnNextLine = true;
          requestAnimationFrame(() => {
            preserveFormatOnNextLine = false;
            ensureCaretMatchesActiveFormat(bodyEl);
            updateToolbarIndicators();
          });
        }
        pushHistorySnapshot(bodyEl);
        scheduleSave();
      } else if (e.key === "Backspace" && sel.isCollapsed && textEl && isCaretAtStartOf(sel.getRangeAt(0), textEl)) {
        e.preventDefault();
        pushHistorySnapshot(bodyEl);
        const isEmpty = textEl.textContent.replace(/\u200B/g, "").trim() === "";
        const prev = checklistRow.previousElementSibling;
        if (isEmpty && prev?.classList.contains("checklist-item")) {
          checklistRow.remove();
          placeCaretInside(prev.querySelector(".checklist-text"), true);
        } else {
          const normalLine = document.createElement("div");
          normalLine.innerHTML = isEmpty ? "<br>" : textEl.innerHTML;
          checklistRow.replaceWith(normalLine);
          placeCaretInside(normalLine, false);
        }
        pushHistorySnapshot(bodyEl);
        scheduleSave();
      }
      return;
    }

    // Commit history boundary on Enter & carry sticky formatting onto new lines
    if (e.key === "Enter") {
      pushHistorySnapshot(bodyEl);
      if (hasAnyActiveFormat()) {
        preserveFormatOnNextLine = true;
        requestAnimationFrame(() => {
          preserveFormatOnNextLine = false;
          ensureCaretMatchesActiveFormat(bodyEl);
          updateToolbarIndicators();
        });
      }
    }
  });

  bodyEl.addEventListener("paste", (e) => {
    if (!isEditMode) return;
    e.preventDefault();
    pushHistorySnapshot(bodyEl);

    const sel = window.getSelection();
    const anchorEl = sel?.rangeCount
      ? sel.anchorNode.nodeType === 3
        ? sel.anchorNode.parentElement
        : sel.anchorNode
      : null;

    if (anchorEl?.closest(".explanation-label")) {
      const text = (e.clipboardData?.getData("text/plain") || "").replace(/\s+/g, " ");
      document.execCommand("insertText", false, text);
      pushHistorySnapshot(bodyEl);
      scheduleSave();
      return;
    }

    const insideHeading = Boolean(anchorEl?.closest("h1, h2"));
    const rawHtml = e.clipboardData?.getData("text/html") || "";
    const cleanedHtml = rawHtml ? sanitizePastedHtml(rawHtml, { insideHeading }) : "";

    if (cleanedHtml && cleanedHtml.trim()) {
      document.execCommand("insertHTML", false, cleanedHtml);
      flattenNestedHeadings(bodyEl);
      syncCheckboxesFromAttributes(bodyEl);
      normalizeExplanationHeaders(bodyEl);
      bodyEl.querySelectorAll(".explanation-body").forEach((expBody) => {
        expBody.setAttribute("contenteditable", "true");
      });
    } else {
      if (hasAnyActiveFormat()) {
        ensureCaretMatchesActiveFormat(bodyEl);
      }
      const text = e.clipboardData?.getData("text/plain") || "";
      document.execCommand("insertText", false, text);
    }

    saveSelection();
    pushHistorySnapshot(bodyEl);
    syncActiveFormatFromSelection(bodyEl);
    updateToolbarIndicators();
    scheduleSave();
  });

  toolbar.addEventListener("click", (e) => {
    if (!isEditMode) return;

    if (e.target.closest("#editor-undo-btn")) {
      closePopovers();
      performUndo();
      return;
    }

    if (e.target.closest("#editor-redo-btn")) {
      closePopovers();
      performRedo();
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
        toggleInlineFormat(cmd);
        return;
      }

      if (!bodyEl.contains(document.activeElement)) {
        restoreSelection();
      }
      if (isSelectionInsideExplanationLabel(bodyEl)) return;

      pushHistorySnapshot(bodyEl);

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
        saveSelection();
        pushHistorySnapshot(bodyEl);
        updateToolbarIndicators();
        scheduleSave();
        return;
      }

      if (cmd === "formatBlock") {
        const sel = window.getSelection();
        const activeEl =
          sel && sel.rangeCount > 0 && bodyEl.contains(sel.anchorNode)
            ? getFirstSelectedElement(sel.getRangeAt(0), bodyEl)
            : null;
        const alreadySameHeading =
          (val === "H1" && Boolean(activeEl?.closest("h1"))) ||
          (val === "H2" && Boolean(activeEl?.closest("h2")));
        const targetTag = val === "P" || alreadySameHeading ? "DIV" : val;
        document.execCommand("formatBlock", false, targetTag);
        flattenNestedHeadings(bodyEl);
      } else {
        document.execCommand(cmd, false, val);
      }

      saveSelection();
      pushHistorySnapshot(bodyEl);
      syncActiveFormatFromSelection(bodyEl);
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
      applyTextColor(textSwatch.dataset.textColor);
      return;
    }

    const hlSwatch = e.target.closest("[data-highlight-color]");
    if (hlSwatch) {
      applyHighlightColor(hlSwatch.dataset.highlightColor);
      return;
    }

    if (e.target.closest("#insert-checklist-btn")) {
      closePopovers();
      saveSelection();
      toggleChecklistAtSelection();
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
      syncActiveFormatFromSelection(bodyEl);
      updateToolbarIndicators();
    }

    const removeBtn = e.target.closest(".explanation-remove-btn");
    if (removeBtn && isEditMode) {
      e.preventDefault();
      e.stopPropagation();
      pushHistorySnapshot(bodyEl);
      removeBtn.closest(".explanation-block")?.remove();
      pushHistorySnapshot(bodyEl);
      scheduleSave();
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
    const writePromise = togglePinNote(store.user.uid, note.id, note.isPinned);
    if (!navigator.onLine) {
      writePromise.catch((err) => console.error("Offline pin error:", err));
      return;
    }
    await writePromise;
  });

  document.getElementById("editor-lock-btn").addEventListener("click", () => {
    const note = getCurrentNote();
    if (!note) return;
    openManageLockModal({
      item: note,
      type: "note"
    });
  });

  document.getElementById("editor-trash-btn").addEventListener("click", async () => {
    const note = getCurrentNote();
    if (!note) return;
    const uid = store.user.uid;
    const noteId = note.id;
    teardownEditorState();
    const writePromise = trashNote(uid, noteId);
    if (!navigator.onLine) {
      writePromise.catch((err) => console.error("Offline trash error:", err));
    } else {
      await writePromise;
    }
    if (onCloseCallback) onCloseCallback();
  });
}

export function initEditorView({ onClose }) {
  onCloseCallback = onClose;

  // Keep Pin & Lock header buttons live-synced with Firestore/store updates
  subscribe(() => {
    if (currentNoteId) {
      updateHeaderActionButtons();
    }
  });

  // Close open colour popovers when tapping outside them
  document.addEventListener("click", (e) => {
    if (activePopover && !e.target.closest(".picker-wrap")) {
      closePopovers();
    }
  });

  // Global Undo/Redo & Escape shortcuts while editing a note (title input keeps native undo)
  document.addEventListener("keydown", (e) => {
    if (!isEditMode || !currentNoteId) return;

    if (e.key === "Escape" && activePopover) {
      closePopovers();
      return;
    }

    const activeEl = document.activeElement;
    if (activeEl?.id === "editor-title" || activeEl?.closest("#modal-root")) return;

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) {
        e.preventDefault();
        performUndo();
      } else if ((k === "z" && e.shiftKey) || k === "y") {
        e.preventDefault();
        performRedo();
      }
    }
  });

  document.addEventListener("selectionchange", () => {
    if (!isEditMode || !currentNoteId) return;
    const bodyEl = document.getElementById("editor-body");
    saveSelection();
    syncActiveFormatFromSelection(bodyEl);
    updateToolbarIndicators();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && isDirty && currentNoteId) {
      persistNoteNow();
    }
  });

  window.addEventListener("pagehide", () => {
    if (isDirty && currentNoteId) {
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
  currentNoteFontSize = clampFontSize(Number(liveNote.fontSize) || DEFAULT_FONT_SIZE);
  isEditMode = isEmpty;
  isDirty = false;
  savedRange = null;
  activePopover = null;
  preserveFormatOnNextLine = false;
  resetActiveFormat();
  renderEditorShell(liveNote);
}

export async function closeEditor({ notify = true } = {}) {
  if (isDirty && currentNoteId) {
    await persistNoteNow();
  }
  teardownEditorState();
  if (notify && onCloseCallback) onCloseCallback();
}
