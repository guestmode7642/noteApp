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
let saveStatusFallbackTimer = null;
let isDirty = false;
let savedRange = null;
let activePopover = null; // "text" | "highlight" | null
let onCloseCallback = null;
let editorHeaderObserver = null;
let preserveFormatOnNextLine = false;
let lastSyncedUpdatedAtMs = 0;
let lastLocalSaveSignature = "";

// Custom Undo / Redo history per open note
let undoStack = [];
let redoStack = [];
let historyTimer = null;
let isApplyingHistory = false;
let hasUnsnapshottedEdit = false;
let lastInputKind = null; // "insert" | "delete" | null

// Sticky inline formatting for the currently open note
let activeFormat = {
  bold: false,
  italic: false,
  underline: false,
  strikeThrough: false,
  foreColor: null,
  hiliteColor: null
};

/* ---------- Custom Colour Storage ---------- */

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

function removeCustomColor(storageKey, hexColor) {
  const hex = (hexColor || "").trim().toLowerCase();
  const next = loadCustomColors(storageKey).filter((c) => c !== hex);
  localStorage.setItem(storageKey, JSON.stringify(next));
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
        title="${hex} · Right-click or hold to remove"
        style="background:${hex};"
      ></button>
    `
    )
    .join("");
  container.scrollLeft = 0;
}

/* ---------- General & Colour Helpers ---------- */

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
  if (body && sel && sel.rangeCount > 0 && body.contains(sel.anchorNode) && body.contains(sel.focusNode)) {
    savedRange = sel.getRangeAt(0).cloneRange();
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

function isSelectionTouchingExplanationHeader(bodyEl) {
  const sel = window.getSelection();
  if (!bodyEl || !sel || sel.rangeCount === 0 || !bodyEl.contains(sel.anchorNode)) {
    return false;
  }
  const range = sel.getRangeAt(0);
  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const endEl =
    range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;

  if (startEl?.closest(".explanation-header") || endEl?.closest(".explanation-header")) {
    return true;
  }
  if (!range.collapsed) {
    const headers = bodyEl.querySelectorAll(".explanation-header");
    for (const h of headers) {
      if (range.intersectsNode(h)) return true;
    }
  }
  return false;
}

function isRangeCrossingExplanationBoundary(range, bodyEl) {
  if (!range || range.collapsed || !bodyEl) return false;
  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const endEl =
    range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;

  const startBlock = startEl?.closest(".explanation-block") || null;
  const endBlock = endEl?.closest(".explanation-block") || null;
  const startBody = startEl?.closest(".explanation-body") || null;
  const endBody = endEl?.closest(".explanation-body") || null;
  const startLabel = startEl?.closest(".explanation-label") || null;
  const endLabel = endEl?.closest(".explanation-label") || null;

  if (startLabel && startLabel === endLabel) return false;
  if (startBody && startBody === endBody) return false;
  if (startBlock || endBlock) return true;

  for (const block of bodyEl.querySelectorAll(".explanation-block")) {
    if (range.intersectsNode(block)) return true;
  }
  return false;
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

function pruneOrphanFormatAnchors(bodyEl) {
  if (!bodyEl) return;
  const sel = window.getSelection();
  const anchorNode = sel && sel.rangeCount > 0 ? sel.anchorNode : null;
  const focusNode = sel && sel.rangeCount > 0 ? sel.focusNode : null;

  bodyEl.querySelectorAll(".nv-fmt").forEach((span) => {
    const cleaned = (span.textContent || "").replace(/\u200B/g, "");
    if (cleaned || span.querySelector("br, img, input")) return;
    if ((anchorNode && span.contains(anchorNode)) || (focusNode && span.contains(focusNode))) {
      return;
    }
    span.remove();
  });
}

function syncEmptyPlaceholders(bodyEl) {
  if (!bodyEl) return;
  const isContainerEmpty = (el) => {
    if (el.querySelector(".checklist-item, .explanation-block, hr, ul, ol, img")) {
      return false;
    }
    return (el.textContent || "").replace(/\u200B/g, "").trim() === "";
  };

  bodyEl.classList.toggle("is-empty", isContainerEmpty(bodyEl));
  bodyEl.querySelectorAll(".explanation-body").forEach((expBody) => {
    expBody.classList.toggle("is-empty", isContainerEmpty(expBody));
  });
}

function hoistMisplacedBlocks(bodyEl) {
  if (!bodyEl) return;

  // Never allow explanation blocks nested inside other explanation blocks, lists, headings, or paragraphs
  bodyEl.querySelectorAll(".explanation-block").forEach((block) => {
    if (block.parentNode === bodyEl) return;
    const outerExp = block.parentElement?.closest(".explanation-block");
    if (outerExp && outerExp.parentNode === bodyEl) {
      outerExp.after(block);
      return;
    }
    let topAncestor = block.parentElement;
    while (topAncestor && topAncestor.parentNode !== bodyEl) {
      topAncestor = topAncestor.parentElement;
    }
    if (topAncestor && topAncestor.parentNode === bodyEl) {
      topAncestor.after(block);
      if (!nodeHasMeaningfulContent(topAncestor) && !topAncestor.classList.contains("explanation-block")) {
        topAncestor.remove();
      }
    }
  });

  // Never allow checklist items nested inside headings, lists, paragraphs, or other checklist items
  bodyEl.querySelectorAll(".checklist-item").forEach((row) => {
    const parent = row.parentElement;
    if (!parent || parent === bodyEl || parent.classList.contains("explanation-body")) {
      return;
    }
    const targetContainer = parent.closest(".explanation-body") || bodyEl;
    let topAncestor = parent;
    while (topAncestor && topAncestor.parentNode !== targetContainer) {
      topAncestor = topAncestor.parentElement;
    }
    if (topAncestor && topAncestor.parentNode === targetContainer) {
      topAncestor.after(row);
      if (!nodeHasMeaningfulContent(topAncestor) && !topAncestor.classList.contains("explanation-block")) {
        topAncestor.remove();
      }
    }
  });
}

function sanitizeHtml(html) {
  const temp = document.createElement("div");
  temp.innerHTML = html;
  temp.querySelectorAll("script, style, iframe, object, embed").forEach((el) => el.remove());
  temp.querySelectorAll("[data-nv-m]").forEach((el) => el.remove());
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

function shouldKeepPastedTextColor(rawColor, isNoteVaultSpan = false) {
  const rgb = parseRgbColor(rawColor);
  if (!rgb || rgb.a < 0.1) return null;
  if (isNoteVaultSpan) return rgb.css;
  if (loadCustomColors(CUSTOM_TEXT_COLORS_KEY).some((hex) => normalizeColor(hex) === rgb.css)) {
    return rgb.css;
  }
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  // Strip neutral black/grey/white webpage body text so Light & Dark Mode stay readable
  if (max - min < 26 || max < 50 || min > 225) return null;
  return rgb.css;
}

function shouldKeepPastedBgColor(rawBg, isNoteVaultSpan = false) {
  const rgb = parseRgbColor(rawBg);
  if (!rgb || rgb.a < 0.1) return null;
  if (isNoteVaultSpan) return rgb.css;
  if (loadCustomColors(CUSTOM_HIGHLIGHT_COLORS_KEY).some((hex) => normalizeColor(hex) === rgb.css)) {
    return rgb.css;
  }
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  // Strip white/grey/dark webpage containers; keep actual highlight colours
  if (max - min < 26 || max < 75) return null;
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
    const isNvSpan =
      el.classList?.contains("nv-fmt") ||
      el.classList?.contains("nv-fs") ||
      el.hasAttribute?.("data-nv-hl") ||
      el.hasAttribute?.("data-nv-color");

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

    const keptBg =
      shouldKeepPastedBgColor(el.style?.backgroundColor, el.hasAttribute?.("data-nv-hl") || isNvSpan) ||
      (isMark ? "#fef08a" : null);
    if (keptBg) style.backgroundColor = keptBg;

    const isAutoHlColor = el.hasAttribute?.("data-auto-hl-color");
    const keptColor = isAutoHlColor
      ? null
      : shouldKeepPastedTextColor(
          el.style?.color || el.getAttribute("color"),
          el.hasAttribute?.("data-nv-color") || isNvSpan
        );
    if (keptColor) {
      style.color = keptColor;
    } else if (keptBg) {
      style.color = getContrastTextColor(keptBg);
      style._autoHlColor = true;
    }

    if (el.classList?.contains("nv-fs") && el.style?.fontSize) {
      style.fontSize = el.style.fontSize;
      style._isFs = true;
    }

    return style;
  }

  function applyStyles(target, styles) {
    Object.entries(styles).forEach(([k, v]) => {
      if (k === "_autoHlColor") {
        target.setAttribute("data-auto-hl-color", "1");
        return;
      }
      if (k === "_isFs") {
        target.classList.add("nv-fs");
        return;
      }
      if (k === "backgroundColor") {
        target.setAttribute("data-nv-hl", "1");
      }
      if (k === "color" && !styles._autoHlColor) {
        target.setAttribute("data-nv-color", "1");
      }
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

    if ((tag === "B" || tag === "STRONG") && node.style?.fontWeight === "normal") {
      return cleanChildren(node);
    }

    const children = cleanChildren(node);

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
      if (tag === "OL" && node.hasAttribute("start")) {
        el.setAttribute("start", node.getAttribute("start"));
      }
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

/* ---------- Custom Undo / Redo History (DOM-path + Title aware) ---------- */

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

function isEmptyFormatAnchor(node) {
  return (
    node &&
    node.nodeType === 1 &&
    node.classList.contains("nv-fmt") &&
    (node.textContent || "").replace(/\u200B/g, "") === "" &&
    !node.querySelector("br, img, input")
  );
}

function captureCaretState(bodyEl) {
  const titleEl = document.getElementById("editor-title");
  if (titleEl && document.activeElement === titleEl) {
    return {
      target: "title",
      titleStart: titleEl.selectionStart ?? titleEl.value.length,
      titleEnd: titleEl.selectionEnd ?? titleEl.value.length
    };
  }

  const sel = window.getSelection();
  if (!bodyEl || !sel || sel.rangeCount === 0 || !bodyEl.contains(sel.anchorNode)) {
    return null;
  }

  const range = sel.getRangeAt(0);
  const textOffset = getCaretCharacterOffset(bodyEl);

  // Build DOM index path ignoring empty .nv-fmt anchors that get stripped in snap.html
  let node = range.startContainer;
  let offset = range.startOffset;

  if (node.nodeType === 3) {
    offset = node.nodeValue.slice(0, offset).replace(/\u200B/g, "").length;
  }

  // If caret is inside an empty .nv-fmt anchor, map to its position in the parent
  const emptyFmt = (node.nodeType === 3 ? node.parentElement : node)?.closest?.(".nv-fmt");
  if (emptyFmt && isEmptyFormatAnchor(emptyFmt) && emptyFmt.parentNode) {
    const parent = emptyFmt.parentNode;
    let idx = 0;
    for (const child of parent.childNodes) {
      if (child === emptyFmt) break;
      if (!isEmptyFormatAnchor(child)) idx++;
    }
    node = parent;
    offset = idx;
  }

  const path = [];
  let cur = node;
  while (cur && cur !== bodyEl) {
    const parent = cur.parentNode;
    if (!parent) return { target: "body", path: null, offset: 0, textOffset };
    let idx = 0;
    for (const sibling of parent.childNodes) {
      if (sibling === cur) break;
      if (!isEmptyFormatAnchor(sibling)) idx++;
    }
    path.unshift(idx);
    cur = parent;
  }

  if (cur !== bodyEl) {
    return { target: "body", path: null, offset: 0, textOffset };
  }

  return { target: "body", path, offset, textOffset };
}

function restoreCaretState(bodyEl, caret) {
  if (!caret) {
    placeCaretInside(bodyEl, true);
    return;
  }

  if (caret.target === "title") {
    const titleEl = document.getElementById("editor-title");
    if (titleEl) {
      titleEl.focus();
      const len = titleEl.value.length;
      const start = Math.min(caret.titleStart ?? len, len);
      const end = Math.min(caret.titleEnd ?? len, len);
      titleEl.setSelectionRange(start, end);
      return;
    }
  }

  bodyEl.focus();

  if (Array.isArray(caret.path)) {
    let node = bodyEl;
    let valid = true;
    for (const idx of caret.path) {
      if (!node || !node.childNodes || idx < 0 || idx >= node.childNodes.length) {
        valid = false;
        break;
      }
      node = node.childNodes[idx];
    }

    if (valid && node) {
      try {
        const r = document.createRange();
        const sel = window.getSelection();
        const maxOff = node.nodeType === 3 ? node.nodeValue.length : node.childNodes.length;
        r.setStart(node, Math.max(0, Math.min(caret.offset ?? 0, maxOff)));
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        return;
      } catch {
        // Fall through to text offset
      }
    }
  }

  setCaretCharacterOffset(bodyEl, caret.textOffset);
}

function getCurrentTitleValue() {
  return document.getElementById("editor-title")?.value ?? "";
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
  lastInputKind = null;
  updateHistoryButtons();
}

function resetHistory(bodyEl) {
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
  undoStack = bodyEl
    ? [
        {
          title: getCurrentTitleValue(),
          html: getCleanBodyHtml(bodyEl),
          caret: captureCaretState(bodyEl),
          fontSize: currentNoteFontSize
        }
      ]
    : [];
  redoStack = [];
  hasUnsnapshottedEdit = false;
  lastInputKind = null;
  updateHistoryButtons();
}

function pushHistorySnapshot(bodyEl) {
  if (isApplyingHistory || !bodyEl) return;
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }

  const title = getCurrentTitleValue();
  const html = getCleanBodyHtml(bodyEl);
  const caret = captureCaretState(bodyEl);
  const top = undoStack[undoStack.length - 1];

  hasUnsnapshottedEdit = false;

  if (top && top.title === title && top.html === html && top.fontSize === currentNoteFontSize) {
    top.caret = caret;
    updateHistoryButtons();
    return;
  }

  undoStack.push({ title, html, caret, fontSize: currentNoteFontSize });
  if (undoStack.length > MAX_HISTORY) {
    undoStack.shift();
  }
  redoStack = [];
  updateHistoryButtons();
}

function scheduleHistorySnapshot(bodyEl, inputKind = null) {
  if (isApplyingHistory || !bodyEl) return;

  // Separate typing bursts from Backspace/Delete bursts into distinct undo steps
  if (inputKind && lastInputKind && inputKind !== lastInputKind && hasUnsnapshottedEdit) {
    pushHistorySnapshot(bodyEl);
  }
  if (inputKind) lastInputKind = inputKind;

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
    const titleEl = document.getElementById("editor-title");
    if (titleEl && typeof snap.title === "string" && titleEl.value !== snap.title) {
      titleEl.value = snap.title;
    }
    currentNoteFontSize = clampFontSize(Number(snap.fontSize) || DEFAULT_FONT_SIZE);
    applyNoteFontSize(bodyEl, currentNoteFontSize);
    bodyEl.innerHTML = snap.html;
    syncCheckboxesFromAttributes(bodyEl);
    normalizeExplanationHeaders(bodyEl);
    bodyEl.querySelectorAll(".explanation-body").forEach((expBody) => {
      expBody.setAttribute("contenteditable", String(isEditMode));
    });
    syncEmptyPlaceholders(bodyEl);
    restoreCaretState(bodyEl, snap.caret);
  } finally {
    isApplyingHistory = false;
  }

  hasUnsnapshottedEdit = false;
  lastInputKind = null;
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

  const currentTitle = getCurrentTitleValue();
  const currentHtml = getCleanBodyHtml(bodyEl);
  const currentCaret = captureCaretState(bodyEl);
  const top = undoStack[undoStack.length - 1];

  if (
    currentTitle !== top.title ||
    currentHtml !== top.html ||
    currentNoteFontSize !== top.fontSize
  ) {
    redoStack.push({
      title: currentTitle,
      html: currentHtml,
      caret: currentCaret,
      fontSize: currentNoteFontSize
    });
    restoreHistorySnapshot(bodyEl, top);
    return;
  }

  if (undoStack.length <= 1) {
    hasUnsnapshottedEdit = false;
    updateHistoryButtons();
    return;
  }

  const popped = undoStack.pop();
  redoStack.push({
    title: popped.title,
    html: popped.html,
    caret: currentCaret ?? popped.caret,
    fontSize: popped.fontSize
  });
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

/* ---------- Caret & Inline Formatting Engine ---------- */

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
    el.classList?.contains("checklist-text") ||
    el.classList?.contains("explanation-label")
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
      }
    }
    if (state.strikeThrough === null) {
      if (tag === "S" || tag === "STRIKE" || tag === "DEL" || dec.includes("line-through")) {
        state.strikeThrough = true;
      }
    }

    if (state.foreColor === undefined && !cur.hasAttribute?.("data-auto-hl-color")) {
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

function buildActiveFormatAnchorSpan() {
  const span = document.createElement("span");
  span.className = "nv-fmt";
  span.style.fontWeight = activeFormat.bold ? "700" : "";
  span.style.fontStyle = activeFormat.italic ? "italic" : "";

  if (activeFormat.foreColor) {
    span.style.color = activeFormat.foreColor;
    span.setAttribute("data-nv-color", "1");
    span.removeAttribute("data-auto-hl-color");
  } else if (activeFormat.hiliteColor) {
    span.style.color = getContrastTextColor(activeFormat.hiliteColor);
    span.setAttribute("data-auto-hl-color", "1");
    span.removeAttribute("data-nv-color");
  }

  if (activeFormat.hiliteColor) {
    span.style.backgroundColor = activeFormat.hiliteColor;
    span.setAttribute("data-nv-hl", "1");
  }

  // Use semantic <u> and <s> inside the anchor so Underline & Strikethrough stay 100% independent
  const txt = document.createTextNode("\u200B");
  let inner = txt;
  if (activeFormat.strikeThrough) {
    const s = document.createElement("s");
    s.appendChild(inner);
    inner = s;
  }
  if (activeFormat.underline) {
    const u = document.createElement("u");
    u.appendChild(inner);
    inner = u;
  }
  span.appendChild(inner);
  return { span, textNode: txt };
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
    isEmptyFormatAnchor(emptyAnchor) &&
    isBlockBoundary(emptyAnchor.parentElement, bodyEl)
  ) {
    if (hasAnyActiveFormat()) {
      const { span, textNode } = buildActiveFormatAnchorSpan();
      emptyAnchor.replaceWith(span);
      const r = document.createRange();
      r.setStart(textNode, 1);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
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
    const { span, textNode } = buildActiveFormatAnchorSpan();
    range.insertNode(span);
    const caretRange = document.createRange();
    caretRange.setStart(textNode, 1);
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

/* ---------- Range-Safe Colour & Highlight Engine ---------- */

function splitAroundMarker(marker, bodyEl, shouldSplit) {
  let highest = null;
  let cur = marker.parentElement;
  while (cur && !isBlockBoundary(cur, bodyEl)) {
    if (shouldSplit(cur)) highest = cur;
    cur = cur.parentElement;
  }
  if (!highest || !highest.parentNode) return;

  const afterRange = document.createRange();
  afterRange.setStartAfter(marker);
  afterRange.setEndAfter(highest);
  const afterFrag = afterRange.extractContents();

  highest.after(marker);
  if (nodeHasMeaningfulContent(afterFrag)) {
    marker.after(afterFrag);
  }
  if (!nodeHasMeaningfulContent(highest) && !highest.querySelector("[data-nv-m]")) {
    highest.remove();
  }
}

function unwrapEmptyInlineSpan(el) {
  if (!el || !el.parentNode) return;
  if (el.tagName !== "SPAN" && el.tagName !== "FONT") return;
  if (el.hasAttribute("data-nv-m")) return;
  const styleAttr = (el.getAttribute("style") || "").trim();
  if (!styleAttr) el.removeAttribute("style");
  const hasAttrs =
    Boolean(styleAttr) ||
    el.classList.contains("nv-fs") ||
    el.hasAttribute("color") ||
    el.hasAttribute("data-nv-hl") ||
    el.hasAttribute("data-nv-color");
  if (!hasAttrs) {
    const frag = document.createDocumentFragment();
    while (el.firstChild) frag.appendChild(el.firstChild);
    el.replaceWith(frag);
  }
}

function getTextNodesInRange(range, bodyEl) {
  const nodes = [];
  const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (!range.intersectsNode(node)) continue;
    if (node.parentElement?.closest(".explanation-header, [contenteditable='false'], [data-nv-m]")) {
      continue;
    }
    if (!node.nodeValue.replace(/\u200B/g, "")) continue;
    nodes.push(node);
  }
  return nodes;
}

function applyRangeInlineTransform(bodyEl, { shouldSplit, onCleanElement, onTextNode }) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !bodyEl.contains(sel.anchorNode)) {
    return;
  }

  const origRange = sel.getRangeAt(0).cloneRange();

  const endMarker = document.createElement("span");
  endMarker.setAttribute("data-nv-m", "end");
  const endPos = origRange.cloneRange();
  endPos.collapse(false);
  endPos.insertNode(endMarker);

  const startMarker = document.createElement("span");
  startMarker.setAttribute("data-nv-m", "start");
  const startPos = origRange.cloneRange();
  startPos.collapse(true);
  startPos.insertNode(startMarker);

  // Split end first, then start, so partial selections cleanly break out of styled spans
  splitAroundMarker(endMarker, bodyEl, shouldSplit);
  splitAroundMarker(startMarker, bodyEl, shouldSplit);

  const workRange = document.createRange();
  workRange.setStartAfter(startMarker);
  workRange.setEndBefore(endMarker);

  if (onCleanElement) {
    const elsToClean = [];
    const elWalker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_ELEMENT);
    let el;
    while ((el = elWalker.nextNode())) {
      if (el === startMarker || el === endMarker || el.hasAttribute("data-nv-m")) continue;
      if (el.closest(".explanation-header, [contenteditable='false']")) continue;
      if (!workRange.intersectsNode(el)) continue;
      // Only mutate inline elements fully contained between the markers
      if (isBlockBoundary(el, bodyEl)) continue;
      if (el.contains(startMarker) || el.contains(endMarker)) continue;
      elsToClean.push(el);
    }
    // Clean deepest-first so unwrapping doesn't skip children
    for (let i = elsToClean.length - 1; i >= 0; i--) {
      onCleanElement(elsToClean[i]);
    }
  }

  if (onTextNode) {
    const freshRange = document.createRange();
    freshRange.setStartAfter(startMarker);
    freshRange.setEndBefore(endMarker);
    const textNodes = getTextNodesInRange(freshRange, bodyEl);
    textNodes.forEach((tn) => onTextNode(tn));
  }

  const finalRange = document.createRange();
  finalRange.setStartAfter(startMarker);
  finalRange.setEndBefore(endMarker);

  startMarker.remove();
  endMarker.remove();

  sel.removeAllRanges();
  sel.addRange(finalRange);
}

function hasTextColorStyle(el) {
  return Boolean(
    el.style?.color ||
      el.hasAttribute?.("color") ||
      el.hasAttribute?.("data-nv-color") ||
      el.hasAttribute?.("data-auto-hl-color")
  );
}

function hasHighlightStyle(el) {
  return Boolean(el.style?.backgroundColor || el.hasAttribute?.("data-nv-hl"));
}

function applyTextColorToSelection(bodyEl, val) {
  const isClear = val === "default";
  applyRangeInlineTransform(bodyEl, {
    shouldSplit: hasTextColorStyle,
    onCleanElement: (el) => {
      if (el.tagName === "FONT") el.removeAttribute("color");
      el.style.color = "";
      el.removeAttribute("data-nv-color");
      el.removeAttribute("data-auto-hl-color");
      // If clearing explicit text colour on a still-highlighted span, restore its contrast text colour
      if (isClear && el.style.backgroundColor) {
        el.style.color = getContrastTextColor(el.style.backgroundColor);
        el.setAttribute("data-auto-hl-color", "1");
      }
      unwrapEmptyInlineSpan(el);
    },
    onTextNode: (tn) => {
      if (isClear) {
        const eff = getCaretEffectiveStyle(tn.parentElement, bodyEl);
        if (eff.hiliteColor) {
          const span = document.createElement("span");
          span.style.color = getContrastTextColor(eff.hiliteColor);
          span.setAttribute("data-auto-hl-color", "1");
          tn.replaceWith(span);
          span.appendChild(tn);
        }
        return;
      }
      const span = document.createElement("span");
      span.style.color = val;
      span.setAttribute("data-nv-color", "1");
      tn.replaceWith(span);
      span.appendChild(tn);
    }
  });
}

function applyHighlightColorToSelection(bodyEl, val) {
  const isClear = val === "transparent";
  applyRangeInlineTransform(bodyEl, {
    shouldSplit: (el) => hasHighlightStyle(el) || el.hasAttribute?.("data-auto-hl-color"),
    onCleanElement: (el) => {
      el.style.backgroundColor = "";
      el.removeAttribute("data-nv-hl");
      if (el.hasAttribute("data-auto-hl-color")) {
        el.style.color = "";
        el.removeAttribute("data-auto-hl-color");
      }
      unwrapEmptyInlineSpan(el);
    },
    onTextNode: isClear
      ? null
      : (tn) => {
          const eff = getCaretEffectiveStyle(tn.parentElement, bodyEl);
          const span = document.createElement("span");
          span.style.backgroundColor = val;
          span.setAttribute("data-nv-hl", "1");
          // Auto-apply high-contrast text colour only when no explicit user text colour is set
          if (!eff.foreColor) {
            span.style.color = getContrastTextColor(val);
            span.setAttribute("data-auto-hl-color", "1");
          }
          tn.replaceWith(span);
          span.appendChild(tn);
        }
  });
}

function clearSelectionFontSizes(bodyEl) {
  applyRangeInlineTransform(bodyEl, {
    shouldSplit: (el) => el.classList?.contains("nv-fs") || Boolean(el.style?.fontSize),
    onCleanElement: (el) => {
      el.style.fontSize = "";
      el.classList.remove("nv-fs");
      unwrapEmptyInlineSpan(el);
    }
  });
}

/* ---------- Toolbar Indicators & Font Sizing ---------- */

function clampFontSize(size) {
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(size)));
}

function applyNoteFontSize(bodyEl, size) {
  if (!bodyEl) return;
  bodyEl.style.fontSize = `${clampFontSize(size)}px`;
}

function getSelectionFontSizeBounds(bodyEl) {
  const sel = window.getSelection();
  if (
    bodyEl &&
    sel &&
    sel.rangeCount > 0 &&
    !sel.isCollapsed &&
    bodyEl.contains(sel.anchorNode) &&
    bodyEl.contains(sel.focusNode)
  ) {
    const range = sel.getRangeAt(0);
    const textNodes = getTextNodesInRange(range, bodyEl);
    if (textNodes.length > 0) {
      let first = null;
      let min = Infinity;
      let max = -Infinity;
      for (const tn of textNodes) {
        const el = tn.parentElement;
        if (!el) continue;
        const computed = parseFloat(window.getComputedStyle(el).fontSize);
        if (Number.isNaN(computed)) continue;
        const clamped = clampFontSize(computed);
        if (first === null) first = clamped;
        if (clamped < min) min = clamped;
        if (clamped > max) max = clamped;
      }
      if (first !== null) {
        return { display: first, min, max };
      }
    }
  }
  return {
    display: currentNoteFontSize,
    min: currentNoteFontSize,
    max: currentNoteFontSize
  };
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

  const sizeBounds = getSelectionFontSizeBounds(bodyEl);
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

function upgradeLegacyPixelSpansToEm(bodyEl, basePx) {
  if (!bodyEl || !basePx) return;
  bodyEl.querySelectorAll(".nv-fs[style]").forEach((el) => {
    const raw = el.style.fontSize;
    if (!raw || !raw.endsWith("px")) return;
    const oldPx = parseFloat(raw);
    if (Number.isNaN(oldPx)) return;
    const parentEl = el.parentElement || bodyEl;
    const parentPx = parseFloat(window.getComputedStyle(parentEl).fontSize) || basePx;
    el.style.fontSize = `${Number((oldPx / parentPx).toFixed(4))}em`;
  });
}

function adjustTextSize(delta) {
  const bodyEl = document.getElementById("editor-body");
  if (!bodyEl || !isEditMode) return;

  restoreSelection();
  if (isSelectionTouchingExplanationHeader(bodyEl)) return;

  const sel = window.getSelection();
  const hasSelection =
    sel &&
    sel.rangeCount > 0 &&
    !sel.isCollapsed &&
    bodyEl.contains(sel.anchorNode) &&
    bodyEl.contains(sel.focusNode);

  // Case 1: Text is selected -> resize only the selection (using relative em so whole-note resize scales smoothly)
  if (hasSelection) {
    const bounds = getSelectionFontSizeBounds(bodyEl);
    if (delta > 0 && bounds.min >= MAX_FONT_SIZE) return;
    if (delta < 0 && bounds.max <= MIN_FONT_SIZE) return;

    pushHistorySnapshot(bodyEl);

    if (delta === 0) {
      // Reset restores the natural block size (e.g. H1 stays H1, body stays currentNoteFontSize)
      clearSelectionFontSizes(bodyEl);
    } else {
      const targetPx = clampFontSize(bounds.display + delta);
      applyRangeInlineTransform(bodyEl, {
        shouldSplit: (el) => el.classList?.contains("nv-fs") || Boolean(el.style?.fontSize),
        onCleanElement: (el) => {
          el.style.fontSize = "";
          el.classList.remove("nv-fs");
          unwrapEmptyInlineSpan(el);
        },
        onTextNode: (tn) => {
          const parentEl = tn.parentElement || bodyEl;
          const parentPx = parseFloat(window.getComputedStyle(parentEl).fontSize) || currentNoteFontSize;
          const ratio = Number((targetPx / parentPx).toFixed(4));
          if (Math.abs(targetPx - parentPx) < 0.4) return;
          const span = document.createElement("span");
          span.className = "nv-fs";
          span.style.fontSize = `${ratio}em`;
          tn.replaceWith(span);
          span.appendChild(tn);
        }
      });
    }

    saveSelection();
    pushHistorySnapshot(bodyEl);
    updateToolbarIndicators();
    scheduleSave();
    return;
  }

  // Case 2: Nothing is selected -> resize the entire note proportionally without crushing custom spans
  const nextNoteSize =
    delta === 0 ? DEFAULT_FONT_SIZE : clampFontSize(currentNoteFontSize + delta);
  if (nextNoteSize === currentNoteFontSize) return;

  pushHistorySnapshot(bodyEl);
  upgradeLegacyPixelSpansToEm(bodyEl, currentNoteFontSize);
  currentNoteFontSize = nextNoteSize;
  applyNoteFontSize(bodyEl, currentNoteFontSize);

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
  if (isSelectionTouchingExplanationHeader(bodyEl)) return;

  const sel = window.getSelection();
  const hasSelection =
    sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

  if (hasSelection) {
    pushHistorySnapshot(bodyEl);
    // Semantic tags (<b>, <i>, <u>, <strike>) keep Underline & Strikethrough cleanly independent
    document.execCommand("styleWithCSS", false, false);
    document.execCommand(cmd, false, null);
    saveSelection();
    syncActiveFormatFromSelection(bodyEl);
    pushHistorySnapshot(bodyEl);
  } else {
    activeFormat[cmd] = !activeFormat[cmd];
    ensureCaretMatchesActiveFormat(bodyEl);
    saveSelection();
  }

  updateToolbarIndicators();
  scheduleSave();
}

/* ---------- Checklists ---------- */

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
  if (!el) return;
  const range = document.createRange();
  const sel = window.getSelection();
  range.selectNodeContents(el);
  range.collapse(!atEnd);
  sel.removeAllRanges();
  sel.addRange(range);
}

function placeCaretSafelyAtBlock(el, bodyEl, atEnd = true) {
  if (!el) {
    placeCaretInside(bodyEl, atEnd);
    return;
  }
  if (el.nodeType === 3) {
    const r = document.createRange();
    const sel = window.getSelection();
    r.setStart(el, atEnd ? el.nodeValue.length : 0);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    return;
  }
  if (el.classList?.contains("checklist-item")) {
    placeCaretInside(el.querySelector(".checklist-text") || el, atEnd);
    return;
  }
  if (el.classList?.contains("explanation-block")) {
    const expBody = el.querySelector(".explanation-body");
    if (expBody && !el.classList.contains("is-collapsed")) {
      placeCaretInside(expBody, atEnd);
      return;
    }
    const fallback = document.createElement("div");
    fallback.innerHTML = "<br>";
    el.after(fallback);
    placeCaretInside(fallback, false);
    return;
  }
  if (el.tagName === "HR") {
    const fallback = document.createElement("div");
    fallback.innerHTML = "<br>";
    el.after(fallback);
    placeCaretInside(fallback, false);
    return;
  }
  if (el.tagName === "UL" || el.tagName === "OL") {
    const items = el.querySelectorAll(":scope > li");
    const targetLi = atEnd ? items[items.length - 1] : items[0];
    if (targetLi) {
      placeCaretInside(targetLi, atEnd);
      return;
    }
  }
  placeCaretInside(el, atEnd);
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
  if (isSelectionTouchingExplanationHeader(body)) return;

  pushHistorySnapshot(body);

  const { container, units, range } = getSelectedChecklistUnits(body);

  if (units.length === 0) {
    const row = createChecklistNode("", false);
    container.appendChild(row);
    placeCaretInside(row.querySelector(".checklist-text"), false);
    syncEmptyPlaceholders(body);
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
    units.forEach((unit) => {
      const textEl = unit.node.querySelector(".checklist-text");
      const line = document.createElement("div");
      const html = textEl ? textEl.innerHTML.trim() : "";
      line.innerHTML = html || "<br>";
      unit.node.replaceWith(line);
      resultNodes.push(line);
    });
  } else {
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

  syncEmptyPlaceholders(body);
  saveSelection();
  pushHistorySnapshot(body);
  updateToolbarIndicators();
  scheduleSave();
}

function unwrapChecklistsInSelection(bodyEl) {
  const { units, range } = getSelectedChecklistUnits(bodyEl);
  const checklistUnits = units.filter((u) => u.isChecklist);
  if (checklistUnits.length === 0) return false;

  const wasCollapsed = !range || range.collapsed;
  const converted = [];

  checklistUnits.forEach((u) => {
    const textEl = u.node.querySelector(".checklist-text");
    const line = document.createElement("div");
    line.innerHTML = textEl?.innerHTML.trim() || "<br>";
    u.node.replaceWith(line);
    converted.push(line);
  });

  if (converted.length > 0) {
    const sel = window.getSelection();
    if (wasCollapsed) {
      placeCaretInside(converted[0], true);
    } else {
      const r = document.createRange();
      r.setStart(converted[0], 0);
      r.setEnd(converted[converted.length - 1], converted[converted.length - 1].childNodes.length);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }
  return true;
}

/* ---------- Dividers ---------- */

function nodeHasMeaningfulContent(node) {
  if (!node) return false;
  if (node.nodeType === 3) {
    return node.nodeValue.replace(/\u200B/g, "").length > 0;
  }
  if (node.nodeType === 1) {
    if (node.hasAttribute?.("data-nv-m")) return false;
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

function getOrderedListStartForIndex(list, precedingCount) {
  const baseStart = parseInt(list.getAttribute("start") || "1", 10);
  return (Number.isNaN(baseStart) ? 1 : baseStart) + precedingCount;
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
  if (isSelectionTouchingExplanationHeader(body)) return;

  pushHistorySnapshot(body);
  const sel = window.getSelection();
  const hr = document.createElement("hr");

  const finish = () => {
    placeCaretAfterDivider(hr);
    syncEmptyPlaceholders(body);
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

  const expBlock = !expBody ? startEl?.closest(".explanation-block") : null;
  if (expBlock && expBlock.parentNode === body) {
    expBlock.after(hr);
    finish();
    return;
  }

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

  // Bullet / numbered list -> split list right at the caret (preserving <ol start="...">)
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

    let precedingCount = 0;
    let prevSib = li.previousElementSibling;
    while (prevSib) {
      if (prevSib.tagName === "LI") precedingCount++;
      prevSib = prevSib.previousElementSibling;
    }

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
        if (list.tagName === "OL") {
          splitList.setAttribute("start", String(getOrderedListStartForIndex(list, precedingCount)));
        }
        splitList.appendChild(li);
        trailingItems.forEach((item) => splitList.appendChild(item));
        list.after(hr, splitList);
      }
    } else if (hasBefore && hasAfter) {
      const newLi = document.createElement("li");
      newLi.appendChild(afterFrag);
      const splitList = document.createElement(list.tagName.toLowerCase());
      if (list.tagName === "OL") {
        splitList.setAttribute("start", String(getOrderedListStartForIndex(list, precedingCount + 1)));
      }
      splitList.appendChild(newLi);
      trailingItems.forEach((item) => splitList.appendChild(item));
      list.after(hr, splitList);
    } else {
      if (!hasBefore) li.innerHTML = "<br>";
      if (trailingItems.length > 0) {
        const splitList = document.createElement(list.tagName.toLowerCase());
        if (list.tagName === "OL") {
          splitList.setAttribute("start", String(getOrderedListStartForIndex(list, precedingCount + 1)));
        }
        trailingItems.forEach((item) => splitList.appendChild(item));
        list.after(hr, splitList);
      } else {
        list.after(hr);
      }
    }
    finish();
    return;
  }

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

/* ---------- Collapsible Explanation Blocks ---------- */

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
    body.classList.add("is-empty");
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
  if (isSelectionTouchingExplanationHeader(body)) return;

  pushHistorySnapshot(body);
  const sel = window.getSelection();
  const block = createExplanationNode("", false);
  const nextLine = document.createElement("div");
  nextLine.innerHTML = "<br>";

  const finish = () => {
    placeCaretInside(block.querySelector(".explanation-body"), false);
    syncEmptyPlaceholders(body);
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

    // Handle top-level or nested lists safely, preserving <ol start="...">
    const li = el?.closest("li");
    if (li && body.contains(li)) {
      let topList = li.parentElement;
      let topLi = li;
      while (
        topList &&
        topList.parentNode !== body &&
        (topList.parentElement?.tagName === "LI" ||
          topList.parentElement?.tagName === "UL" ||
          topList.parentElement?.tagName === "OL")
      ) {
        if (topList.parentElement.tagName === "LI") {
          topLi = topList.parentElement;
        }
        topList = topList.parentElement;
      }

      if (
        topList &&
        (topList.tagName === "UL" || topList.tagName === "OL") &&
        topList.parentNode === body
      ) {
        let precedingCount = 0;
        let p = topLi.previousElementSibling;
        while (p) {
          if (p.tagName === "LI") precedingCount++;
          p = p.previousElementSibling;
        }

        const trailingItems = [];
        let sibling = topLi.nextElementSibling;
        while (sibling) {
          const next = sibling.nextElementSibling;
          trailingItems.push(sibling);
          sibling = next;
        }

        if (trailingItems.length > 0) {
          const splitList = document.createElement(topList.tagName.toLowerCase());
          if (topList.tagName === "OL") {
            splitList.setAttribute(
              "start",
              String(getOrderedListStartForIndex(topList, precedingCount + 1))
            );
          }
          trailingItems.forEach((item) => splitList.appendChild(item));
          topList.after(block, splitList);
        } else {
          topList.after(block, nextLine);
        }

        finish();
        return;
      }
    }

    let anchorBlock = rawNode;
    while (anchorBlock && anchorBlock.parentNode !== body) {
      anchorBlock = anchorBlock.parentNode;
    }

    if (anchorBlock && anchorBlock.parentNode === body) {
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

/* ---------- Shared Enter / Backspace / Delete Handlers (Desktop + Android Gboard) ---------- */

function handleEnterAction(e, bodyEl) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || !bodyEl.contains(sel.anchorNode)) return false;

  const node = sel.anchorNode;
  const el = node?.nodeType === 3 ? node.parentElement : node;

  const activeLabel = el?.closest?.(".explanation-label");
  if (activeLabel) {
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
    return true;
  }

  const expBody = el?.closest(".explanation-body");
  if (expBody) {
    const expBlock = expBody.closest(".explanation-block");
    pushHistorySnapshot(bodyEl);

    let line = node;
    while (line && line.parentNode !== expBody) {
      line = line.parentNode;
    }

    const isEmptyLastBlockLine =
      line &&
      line.nodeType === 1 &&
      line.parentNode === expBody &&
      line === expBody.lastElementChild &&
      !line.classList.contains("checklist-item") &&
      line.tagName !== "HR" &&
      line.textContent.replace(/\u200B/g, "").trim() === "";

    // Check if there is any real content BEFORE this empty trailing line (works even for 1-line boxes!)
    let hasContentBefore = false;
    if (isEmptyLastBlockLine) {
      let prev = line.previousSibling;
      while (prev) {
        if (nodeHasMeaningfulContent(prev)) {
          hasContentBefore = true;
          break;
        }
        prev = prev.previousSibling;
      }
    }

    if (isEmptyLastBlockLine && hasContentBefore) {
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
      syncEmptyPlaceholders(bodyEl);
      pushHistorySnapshot(bodyEl);
      scheduleSave();
      return true;
    }

    if (hasAnyActiveFormat()) {
      preserveFormatOnNextLine = true;
      requestAnimationFrame(() => {
        preserveFormatOnNextLine = false;
        ensureCaretMatchesActiveFormat(bodyEl);
        updateToolbarIndicators();
      });
    }
    return false;
  }

  const checklistRow = el?.closest(".checklist-item");
  if (checklistRow) {
    const textEl = checklistRow.querySelector(".checklist-text");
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
    syncEmptyPlaceholders(bodyEl);
    pushHistorySnapshot(bodyEl);
    scheduleSave();
    return true;
  }

  // Normal Enter: commit history boundary & carry sticky formatting onto new lines
  pushHistorySnapshot(bodyEl);
  if (hasAnyActiveFormat()) {
    preserveFormatOnNextLine = true;
    requestAnimationFrame(() => {
      preserveFormatOnNextLine = false;
      ensureCaretMatchesActiveFormat(bodyEl);
      updateToolbarIndicators();
    });
  }
  return false;
}

function handleBackspaceAction(e, bodyEl) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || !bodyEl.contains(sel.anchorNode)) return false;

  const range = sel.getRangeAt(0);

  // Guard drag-selections that cross an explanation block boundary
  if (!range.collapsed) {
    if (isRangeCrossingExplanationBoundary(range, bodyEl)) {
      e.preventDefault();
      return true;
    }
    return false;
  }

  // Clear empty formatting anchor before browser Backspace runs so there's no dead Backspace
  const anchorNode = sel.anchorNode;
  if (anchorNode && anchorNode.nodeType === 3 && anchorNode.nodeValue === "\u200B") {
    const parentFmt = anchorNode.parentElement?.closest?.(".nv-fmt");
    const targetToRemove = parentFmt && isEmptyFormatAnchor(parentFmt) ? parentFmt : anchorNode;
    const r = document.createRange();
    r.setStartBefore(targetToRemove);
    r.collapse(true);
    targetToRemove.remove();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  const curRange = sel.getRangeAt(0);
  const el =
    curRange.startContainer.nodeType === 3
      ? curRange.startContainer.parentElement
      : curRange.startContainer;

  if (el?.closest(".explanation-label")) return false;

  const expBody = el?.closest(".explanation-body");
  if (expBody) {
    const expBlock = expBody.closest(".explanation-block");
    if (expBody.textContent.replace(/\u200B/g, "").trim() === "" && !expBody.querySelector(".checklist-item, hr")) {
      e.preventDefault();
      pushHistorySnapshot(bodyEl);
      const prev = expBlock?.previousElementSibling;
      const next = expBlock?.nextElementSibling;
      expBlock?.remove();
      if (prev) {
        placeCaretSafelyAtBlock(prev, bodyEl, true);
      } else if (next) {
        placeCaretSafelyAtBlock(next, bodyEl, false);
      } else {
        placeCaretInside(bodyEl, false);
      }
      syncEmptyPlaceholders(bodyEl);
      pushHistorySnapshot(bodyEl);
      scheduleSave();
      return true;
    }
    return false;
  }

  // Protect explanation blocks from accidental Backspace directly below them
  const insideExp = el?.closest(".explanation-block");
  if (!insideExp) {
    if (curRange.startContainer === bodyEl) {
      const adj = bodyEl.childNodes[curRange.startOffset - 1];
      if (adj?.nodeType === 1 && adj.classList.contains("explanation-block")) {
        e.preventDefault();
        return true;
      }
    } else {
      let directChild = curRange.startContainer;
      while (directChild && directChild.parentNode !== bodyEl) {
        directChild = directChild.parentNode;
      }
      if (directChild && directChild.parentNode === bodyEl && isCaretAtStartOf(curRange, directChild)) {
        const prev = directChild.previousElementSibling;
        if (prev?.classList.contains("explanation-block")) {
          e.preventDefault();
          const isDirectEmpty =
            directChild.nodeType === 1 &&
            !directChild.classList.contains("checklist-item") &&
            directChild.tagName !== "HR" &&
            directChild.textContent.replace(/\u200B/g, "").trim() === "";

          if (isDirectEmpty && directChild.nextElementSibling) {
            pushHistorySnapshot(bodyEl);
            const nextSibling = directChild.nextElementSibling;
            directChild.remove();
            const prevExpBody = prev.querySelector(".explanation-body");
            if (prevExpBody && !prev.classList.contains("is-collapsed")) {
              placeCaretInside(prevExpBody, true);
            } else if (prev.previousElementSibling) {
              placeCaretSafelyAtBlock(prev.previousElementSibling, bodyEl, true);
            } else if (nextSibling) {
              placeCaretSafelyAtBlock(nextSibling, bodyEl, false);
            }
            syncEmptyPlaceholders(bodyEl);
            pushHistorySnapshot(bodyEl);
            scheduleSave();
          }
          return true;
        }
      }
    }
  }

  // Checklist Backspace at start of item
  const checklistRow = el?.closest(".checklist-item");
  if (checklistRow) {
    const textEl = checklistRow.querySelector(".checklist-text");
    if (textEl && isCaretAtStartOf(curRange, textEl)) {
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
      syncEmptyPlaceholders(bodyEl);
      pushHistorySnapshot(bodyEl);
      scheduleSave();
      return true;
    }
  }

  return false;
}

function handleDeleteAction(e, bodyEl) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || !bodyEl.contains(sel.anchorNode)) return false;

  const range = sel.getRangeAt(0);
  if (!range.collapsed) {
    if (isRangeCrossingExplanationBoundary(range, bodyEl)) {
      e.preventDefault();
      return true;
    }
    return false;
  }

  const el =
    range.startContainer.nodeType === 3
      ? range.startContainer.parentElement
      : range.startContainer;

  if (el?.closest(".explanation-label")) return false;

  // Forward Delete at end of a checklist item: cleanly merge next item instead of pulling checkbox inline
  const checklistRow = el?.closest(".checklist-item");
  if (checklistRow) {
    const textEl = checklistRow.querySelector(".checklist-text");
    if (textEl && isCaretAtEndOf(range, textEl)) {
      const next = checklistRow.nextElementSibling;
      if (!next) return false;
      if (next.classList.contains("explanation-block")) {
        e.preventDefault();
        return true;
      }
      if (next.classList.contains("checklist-item")) {
        e.preventDefault();
        pushHistorySnapshot(bodyEl);
        const nextText = next.querySelector(".checklist-text");
        if (textEl.textContent.replace(/\u200B/g, "").trim() === "") {
          textEl.innerHTML = "";
        }
        const marker = document.createElement("span");
        marker.setAttribute("data-nv-m", "join");
        textEl.appendChild(marker);
        if (nextText) {
          while (nextText.firstChild) {
            if (nextText.firstChild.nodeType === 1 && nextText.firstChild.tagName === "BR" && textEl.childNodes.length > 1) {
              nextText.firstChild.remove();
            } else {
              textEl.appendChild(nextText.firstChild);
            }
          }
        }
        next.remove();
        const r = document.createRange();
        r.setStartBefore(marker);
        r.collapse(true);
        marker.remove();
        sel.removeAllRanges();
        sel.addRange(r);
        syncEmptyPlaceholders(bodyEl);
        pushHistorySnapshot(bodyEl);
        scheduleSave();
        return true;
      }
      if (BLOCK_TAGS.has(next.tagName)) {
        e.preventDefault();
        pushHistorySnapshot(bodyEl);
        if (textEl.textContent.replace(/\u200B/g, "").trim() === "") {
          textEl.innerHTML = "";
        }
        const marker = document.createElement("span");
        marker.setAttribute("data-nv-m", "join");
        textEl.appendChild(marker);
        while (next.firstChild) {
          if (next.firstChild.nodeType === 1 && next.firstChild.tagName === "BR" && textEl.childNodes.length > 1) {
            next.firstChild.remove();
          } else {
            textEl.appendChild(next.firstChild);
          }
        }
        next.remove();
        const r = document.createRange();
        r.setStartBefore(marker);
        r.collapse(true);
        marker.remove();
        sel.removeAllRanges();
        sel.addRange(r);
        syncEmptyPlaceholders(bodyEl);
        pushHistorySnapshot(bodyEl);
        scheduleSave();
        return true;
      }
    }
  }

  // Protect explanation blocks from accidental forward Delete directly above them
  const insideExp = el?.closest(".explanation-block");
  if (!insideExp) {
    if (range.startContainer === bodyEl) {
      const adj = bodyEl.childNodes[range.startOffset];
      if (adj?.nodeType === 1 && adj.classList.contains("explanation-block")) {
        e.preventDefault();
        return true;
      }
    } else {
      let directChild = range.startContainer;
      while (directChild && directChild.parentNode !== bodyEl) {
        directChild = directChild.parentNode;
      }
      if (directChild && directChild.parentNode === bodyEl && isCaretAtEndOf(range, directChild)) {
        const next = directChild.nextElementSibling;
        if (next?.classList.contains("explanation-block")) {
          e.preventDefault();
          return true;
        }
      }
    }
  }

  return false;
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
  const contentHtml = sanitizeHtml(saveClone.innerHTML);
  const plainText = extractPlainText(bodyEl);
  return { title, contentHtml, plainText, fontSize: currentNoteFontSize };
}

function persistNoteNow() {
  if (!currentNoteId || !store.user) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (saveStatusFallbackTimer) {
    clearTimeout(saveStatusFallbackTimer);
    saveStatusFallbackTimer = null;
  }

  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  if (!titleEl || !bodyEl) return;

  const noteId = currentNoteId;
  const payload = buildSavePayload(titleEl, bodyEl);
  lastLocalSaveSignature = `${payload.title}|${payload.fontSize}|${payload.contentHtml}`;
  isDirty = false;

  // Firestore queues writes to IndexedDB synchronously; never block UI on slow server ACKs
  const writePromise = updateNoteContent(store.user.uid, noteId, payload);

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

function scheduleSave() {
  isDirty = true;
  setSaveStatus("Unsaved...");
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    persistNoteNow();
  }, 600);
}

function syncRemoteNoteIfSafe() {
  const note = getCurrentNote();
  if (!note) return;

  updateHeaderActionButtons();

  // Never clobber local unsaved edits
  if (isDirty || saveTimer) return;
  if ((note.updatedAtMs || 0) <= lastSyncedUpdatedAtMs) return;

  const remoteSig = `${note.title || "Untitled note"}|${clampFontSize(Number(note.fontSize) || DEFAULT_FONT_SIZE)}|${note.contentHtml || ""}`;
  lastSyncedUpdatedAtMs = note.updatedAtMs || Date.now();
  if (remoteSig === lastLocalSaveSignature) return;

  const titleEl = document.getElementById("editor-title");
  const bodyEl = document.getElementById("editor-body");
  if (!titleEl || !bodyEl) return;

  // Only hot-refresh DOM in Read Mode or when editor isn't actively focused
  const activelyTyping = isEditMode && (document.activeElement === titleEl || bodyEl.contains(document.activeElement));
  if (activelyTyping) return;

  titleEl.value = note.title || "";
  currentNoteFontSize = clampFontSize(Number(note.fontSize) || DEFAULT_FONT_SIZE);
  applyNoteFontSize(bodyEl, currentNoteFontSize);
  bodyEl.innerHTML = note.contentHtml || "";
  flattenNestedHeadings(bodyEl);
  syncCheckboxesFromAttributes(bodyEl);
  normalizeExplanationHeaders(bodyEl);
  syncExplanationBlocks(bodyEl, !isEditMode);
  syncEmptyPlaceholders(bodyEl);
  resetHistory(bodyEl);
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

  syncEmptyPlaceholders(bodyEl);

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
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (saveStatusFallbackTimer) {
    clearTimeout(saveStatusFallbackTimer);
    saveStatusFallbackTimer = null;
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
  resetActiveFormat();
  clearHistory();
  const container = document.getElementById("editor-view");
  if (container) container.innerHTML = "";
}

function renderEditorShell(note) {
  const container = document.getElementById("editor-view");
  document.body.classList.add("editor-open");

  container.innerHTML = `
    <div id="editor-shell" class="editor-shell ${isEditMode ? "" : "is-read-mode"}">
      <div class="editor-header">
        <div class="editor-header-left">
          <button type="button" class="btn btn-ghost btn-pill" id="editor-back-btn" title="Back">← <span class="btn-label">Back</span></button>
          <span id="editor-save-status" class="save-status">Saved</span>
        </div>
        <div class="editor-header-right">
          <button type="button" class="btn ${isEditMode ? "btn-primary" : "btn-ghost"} btn-pill" id="editor-mode-btn">
            ${isEditMode ? "✓ Done" : "✏️ Edit"}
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
        value="${escapeHtml(note.title || "")}"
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
    </div>
  `;

  const bodyEl = document.getElementById("editor-body");
  applyNoteFontSize(bodyEl, currentNoteFontSize);
  bodyEl.innerHTML = note.contentHtml || "";
  flattenNestedHeadings(bodyEl);
  syncCheckboxesFromAttributes(bodyEl);
  normalizeExplanationHeaders(bodyEl);
  syncEmptyPlaceholders(bodyEl);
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

  let longPressTimer = null;
  let suppressNextSwatchClick = false;

  titleEl.addEventListener("input", () => {
    if (!isEditMode || isApplyingHistory) return;
    scheduleHistorySnapshot(bodyEl, "insert");
    scheduleSave();
  });

  // Reliable Android Gboard + iOS + Desktop pre-input hook
  bodyEl.addEventListener("beforeinput", (e) => {
    if (!isEditMode || isApplyingHistory) return;

    const inputType = e.inputType || "";

    if (inputType === "insertParagraph" || inputType === "insertLineBreak") {
      handleEnterAction(e, bodyEl);
      return;
    }

    if (inputType === "deleteContentBackward") {
      handleBackspaceAction(e, bodyEl);
      return;
    }

    if (inputType === "deleteContentForward") {
      handleDeleteAction(e, bodyEl);
      return;
    }

    // Block typing directly over a drag-selection that spans across an explanation header
    const sel = window.getSelection();
    if (
      sel &&
      sel.rangeCount > 0 &&
      !sel.isCollapsed &&
      isRangeCrossingExplanationBoundary(sel.getRangeAt(0), bodyEl)
    ) {
      e.preventDefault();
      return;
    }

    if (
      inputType === "insertText" &&
      !e.isComposing &&
      sel &&
      sel.isCollapsed &&
      hasAnyActiveFormat() &&
      !isSelectionTouchingExplanationHeader(bodyEl)
    ) {
      ensureCaretMatchesActiveFormat(bodyEl);
    }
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
    syncEmptyPlaceholders(bodyEl);
    const kind = (e.inputType || "").startsWith("delete") ? "delete" : "insert";
    scheduleHistorySnapshot(bodyEl, kind);
    scheduleSave();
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
    e.preventDefault();
  });

  // Right-click (desktop) or long-press (mobile) removes a saved custom swatch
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

    activeFormat.foreColor = val === "default" ? null : val;
    closePopovers();

    const sel = window.getSelection();
    const hasSelection =
      sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

    if (hasSelection) {
      pushHistorySnapshot(bodyEl);
      applyTextColorToSelection(bodyEl, val);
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

    activeFormat.hiliteColor = val === "transparent" ? null : val;
    closePopovers();

    const sel = window.getSelection();
    const hasSelection =
      sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode);

    if (hasSelection) {
      pushHistorySnapshot(bodyEl);
      applyHighlightColorToSelection(bodyEl, val);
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
    if (isEditMode) {
      pushHistorySnapshot(bodyEl);
    } else if (undoStack.length > 0) {
      // Keep history aligned so entering Edit Mode later won't undo Read Mode ticks
      resetHistory(bodyEl);
    }
    persistNoteNow();
  });

  bodyEl.addEventListener("focusout", (e) => {
    if (!isEditMode) return;
    const label = e.target?.closest?.(".explanation-label");
    if (label) {
      const cleaned = (label.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
      const nextText = cleaned || "Explanation";
      if (label.textContent !== nextText) {
        label.textContent = nextText;
        scheduleSave();
      }
      return;
    }
    pruneOrphanFormatAnchors(bodyEl);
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
        handleEnterAction(e, bodyEl);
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
          // Select ONLY the explanation title, never the entire note
          e.preventDefault();
          const r = document.createRange();
          r.selectNodeContents(activeLabel);
          selForLabel.removeAllRanges();
          selForLabel.addRange(r);
          return;
        }
        if (k === "b" || k === "i" || k === "u") {
          e.preventDefault();
          return;
        }
      }
      return;
    }

    // Tab / Shift+Tab indents or outdents inside bullet & numbered lists
    if (e.key === "Tab") {
      const sel = window.getSelection();
      const el = sel?.rangeCount
        ? sel.anchorNode.nodeType === 3
          ? sel.anchorNode.parentElement
          : sel.anchorNode
        : null;
      if (el?.closest("li")) {
        e.preventDefault();
        pushHistorySnapshot(bodyEl);
        document.execCommand(e.shiftKey ? "outdent" : "indent", false, null);
        pushHistorySnapshot(bodyEl);
        scheduleSave();
        return;
      }
    }

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b" || k === "i" || k === "u") {
        e.preventDefault();
        const cmdMap = { b: "bold", i: "italic", u: "underline" };
        toggleInlineFormat(cmdMap[k]);
        return;
      }
    }

    if (e.key === "Enter") {
      handleEnterAction(e, bodyEl);
      return;
    }

    if (e.key === "Backspace") {
      handleBackspaceAction(e, bodyEl);
      return;
    }

    if (e.key === "Delete") {
      handleDeleteAction(e, bodyEl);
      return;
    }

    // Apply sticky formatting right before inserting genuine printable characters (not Android Unidentified 229)
    const sel = window.getSelection();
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
    pushHistorySnapshot(bodyEl);

    const sel = window.getSelection();
    if (
      sel &&
      sel.rangeCount > 0 &&
      !sel.isCollapsed &&
      isRangeCrossingExplanationBoundary(sel.getRangeAt(0), bodyEl)
    ) {
      return;
    }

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
      hoistMisplacedBlocks(bodyEl);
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

    syncEmptyPlaceholders(bodyEl);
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
      if (isSelectionTouchingExplanationHeader(bodyEl)) return;

      pushHistorySnapshot(bodyEl);

      if (cmd === "removeFormat") {
        resetActiveFormat();
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && !sel.isCollapsed && bodyEl.contains(sel.anchorNode)) {
          document.execCommand("removeFormat", false, null);
          applyHighlightColorToSelection(bodyEl, "transparent");
          applyTextColorToSelection(bodyEl, "default");
          clearSelectionFontSizes(bodyEl);
        } else {
          ensureCaretMatchesActiveFormat(bodyEl);
        }
        saveSelection();
        pushHistorySnapshot(bodyEl);
        updateToolbarIndicators();
        scheduleSave();
        return;
      }

      // Prevent lists/headings from nesting illegally inside .checklist-text
      if (
        cmd === "formatBlock" ||
        cmd === "insertUnorderedList" ||
        cmd === "insertOrderedList"
      ) {
        unwrapChecklistsInSelection(bodyEl);
      }

      if (cmd === "formatBlock") {
        const sel = window.getSelection();
        const isCollapsed = !sel || sel.rangeCount === 0 || sel.isCollapsed;
        const activeEl =
          sel && sel.rangeCount > 0 && bodyEl.contains(sel.anchorNode)
            ? getFirstSelectedElement(sel.getRangeAt(0), bodyEl)
            : null;
        const endEl =
          sel && sel.rangeCount > 0 && bodyEl.contains(sel.focusNode)
            ? sel.getRangeAt(0).endContainer.nodeType === 3
              ? sel.getRangeAt(0).endContainer.parentElement
              : sel.getRangeAt(0).endContainer
            : activeEl;
        const startMatches =
          (val === "H1" && Boolean(activeEl?.closest("h1"))) ||
          (val === "H2" && Boolean(activeEl?.closest("h2")));
        const endMatches =
          (val === "H1" && Boolean(endEl?.closest("h1"))) ||
          (val === "H2" && Boolean(endEl?.closest("h2")));
        const alreadySameHeading = startMatches && (isCollapsed || endMatches);
        const targetTag = val === "P" || alreadySameHeading ? "DIV" : val;
        document.execCommand("formatBlock", false, targetTag);
        flattenNestedHeadings(bodyEl);
      } else {
        document.execCommand(cmd, false, val);
      }

      syncEmptyPlaceholders(bodyEl);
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

    // Allow tapping above a top-most <hr> or explanation block in Edit Mode to insert a line above it
    if (isEditMode && e.target === bodyEl && bodyEl.firstElementChild) {
      const first = bodyEl.firstElementChild;
      if (first.tagName === "HR" || first.classList.contains("explanation-block")) {
        const firstRect = first.getBoundingClientRect();
        if (e.clientY < firstRect.top) {
          pushHistorySnapshot(bodyEl);
          const topLine = document.createElement("div");
          topLine.innerHTML = "<br>";
          first.before(topLine);
          placeCaretInside(topLine, false);
          syncEmptyPlaceholders(bodyEl);
          pushHistorySnapshot(bodyEl);
          scheduleSave();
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
      pushHistorySnapshot(bodyEl);
      removeBtn.closest(".explanation-block")?.remove();
      syncEmptyPlaceholders(bodyEl);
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

    // In Read Mode, tapping the point directly above an explanation toggles it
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
          // If the block above is a list, only toggle when tapping its LAST list item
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

  // Toggle Read Mode <-> Edit Mode
  document.getElementById("editor-mode-btn").addEventListener("click", () => {
    if (isEditMode) {
      if (isDirty) {
        persistNoteNow();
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
    openManageLockModal({
      item: note,
      type: "note"
    });
  });

  document.getElementById("editor-trash-btn").addEventListener("click", () => {
    const note = getCurrentNote();
    if (!note) return;
    const uid = store.user.uid;
    const noteId = note.id;
    teardownEditorState();
    trashNote(uid, noteId).catch((err) => console.error("Trash sync error:", err));
    if (onCloseCallback) onCloseCallback();
  });
}

export function initEditorView({ onClose }) {
  onCloseCallback = onClose;

  // Keep Pin/Lock buttons and idle remote edits synced with Firestore
  subscribe(() => {
    if (currentNoteId) {
      syncRemoteNoteIfSafe();
    }
  });

  // Close open colour popovers when tapping outside them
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

  // Global Undo/Redo & Escape shortcuts while editing a note (covers both title & body)
  document.addEventListener("keydown", (e) => {
    if (!isEditMode || !currentNoteId) return;

    if (e.key === "Escape" && activePopover) {
      closePopovers();
      return;
    }

    const activeEl = document.activeElement;
    if (activeEl?.closest("#modal-root")) return;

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
    pruneOrphanFormatAnchors(bodyEl);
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
    lockHash: null,
    updatedAtMs: 0
  };

  const isEmpty =
    !(liveNote.contentHtml || "").trim() && !(liveNote.plainText || "").trim();

  currentNoteId = liveNote.id;
  currentNoteFontSize = clampFontSize(Number(liveNote.fontSize) || DEFAULT_FONT_SIZE);
  lastSyncedUpdatedAtMs = liveNote.updatedAtMs || 0;
  lastLocalSaveSignature = "";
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
    persistNoteNow();
  }
  teardownEditorState();
  if (notify && onCloseCallback) onCloseCallback();
}
