import {
  DEFAULT_FONT_SIZE,
  MIN_FONT_SIZE,
  MAX_FONT_SIZE,
  clampFontSize,
  normalizeColor,
  getContrastTextColor,
  isBlockBoundary,
  isMarkerNode,
  isEmptyFormatAnchor,
  nodeHasMeaningfulContent,
  getSelectionRangeIn,
  getFirstSelectedElement,
  getTextNodesInRange,
  unwrapElement
} from "./domModel.js";

export const CUSTOM_TEXT_COLORS_KEY = "nv_custom_text_colors";
export const CUSTOM_HIGHLIGHT_COLORS_KEY = "nv_custom_highlight_colors";
const MAX_CUSTOM_COLORS = 20;

const activeFormat = {
  bold: false,
  italic: false,
  underline: false,
  strikeThrough: false,
  foreColor: null,
  hiliteColor: null
};

/* ---------- Custom Swatch Storage ---------- */

export function loadCustomColors(storageKey) {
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

export function saveCustomColor(storageKey, hexColor) {
  const hex = (hexColor || "").trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(hex)) return;
  const existing = loadCustomColors(storageKey).filter((c) => c !== hex);
  existing.unshift(hex);
  localStorage.setItem(storageKey, JSON.stringify(existing.slice(0, MAX_CUSTOM_COLORS)));
}

export function removeCustomColor(storageKey, hexColor) {
  const hex = (hexColor || "").trim().toLowerCase();
  const next = loadCustomColors(storageKey).filter((c) => c !== hex);
  localStorage.setItem(storageKey, JSON.stringify(next));
}

export function renderCustomSwatches(containerId, dividerId, storageKey, attrName) {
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

/* ---------- Sticky Active Format State ---------- */

export function getActiveFormat() {
  return activeFormat;
}

export function resetActiveFormat() {
  activeFormat.bold = false;
  activeFormat.italic = false;
  activeFormat.underline = false;
  activeFormat.strikeThrough = false;
  activeFormat.foreColor = null;
  activeFormat.hiliteColor = null;
}

export function hasAnyActiveFormat() {
  return Boolean(
    activeFormat.bold ||
      activeFormat.italic ||
      activeFormat.underline ||
      activeFormat.strikeThrough ||
      activeFormat.foreColor ||
      activeFormat.hiliteColor
  );
}

export function getCaretEffectiveStyle(startEl, bodyEl) {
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
      } else if (cur.style?.fontWeight) {
        const fw = cur.style.fontWeight;
        state.bold = fw === "bold" || fw === "bolder" || Number(fw) >= 600;
      }
    }

    if (state.italic === null) {
      if (tag === "I" || tag === "EM") {
        state.italic = true;
      } else if (cur.style?.fontStyle) {
        state.italic = cur.style.fontStyle === "italic";
      }
    }

    const dec = cur.style?.textDecorationLine || cur.style?.textDecoration || "";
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
      const rawColor = cur.style?.color || cur.getAttribute?.("color");
      if (rawColor) {
        state.foreColor = normalizeColor(rawColor);
      }
    }

    if (state.hiliteColor === undefined) {
      const rawBg = cur.style?.backgroundColor;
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

export function syncActiveFormatFromSelection(bodyEl) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return;

  if (range.collapsed) {
    const targetEl = getFirstSelectedElement(range, bodyEl);
    if (!targetEl || targetEl.closest(".explanation-header")) return;
    const eff = getCaretEffectiveStyle(targetEl, bodyEl);
    Object.assign(activeFormat, eff);
    return;
  }

  const textNodes = getTextNodesInRange(range, bodyEl);
  if (textNodes.length === 0) {
    const targetEl = getFirstSelectedElement(range, bodyEl);
    if (!targetEl || targetEl.closest(".explanation-header")) return;
    Object.assign(activeFormat, getCaretEffectiveStyle(targetEl, bodyEl));
    return;
  }

  let allBold = true;
  let allItalic = true;
  let allUnderline = true;
  let allStrike = true;
  const firstStyle = getCaretEffectiveStyle(textNodes[0].parentElement, bodyEl);

  for (const tn of textNodes) {
    const eff = getCaretEffectiveStyle(tn.parentElement, bodyEl);
    if (!eff.bold) allBold = false;
    if (!eff.italic) allItalic = false;
    if (!eff.underline) allUnderline = false;
    if (!eff.strikeThrough) allStrike = false;
  }

  activeFormat.bold = allBold;
  activeFormat.italic = allItalic;
  activeFormat.underline = allUnderline;
  activeFormat.strikeThrough = allStrike;
  activeFormat.foreColor = firstStyle.foreColor;
  activeFormat.hiliteColor = firstStyle.hiliteColor;
}

/* ---------- Sticky Caret Anchor ---------- */

export function buildActiveFormatAnchorSpan() {
  const span = document.createElement("span");
  span.className = "nv-fmt";

  if (activeFormat.foreColor) {
    span.style.color = activeFormat.foreColor;
    span.setAttribute("data-nv-color", "1");
  } else if (activeFormat.hiliteColor) {
    span.style.color = getContrastTextColor(activeFormat.hiliteColor);
    span.setAttribute("data-auto-hl-color", "1");
  }

  if (activeFormat.hiliteColor) {
    span.style.backgroundColor = activeFormat.hiliteColor;
    span.setAttribute("data-nv-hl", "1");
  }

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
  if (activeFormat.italic) {
    const em = document.createElement("em");
    em.appendChild(inner);
    inner = em;
  }
  if (activeFormat.bold) {
    const strong = document.createElement("strong");
    strong.appendChild(inner);
    inner = strong;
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

  if (nodeHasMeaningfulContent(trailingFragment)) {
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

export function ensureCaretMatchesActiveFormat(bodyEl) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range || !range.collapsed) return;

  const sel = window.getSelection();
  const anchorEl =
    range.startContainer.nodeType === 3
      ? range.startContainer.parentElement
      : range.startContainer;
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

  let workRange = range.cloneRange();
  workRange = splitOutOfInlineAncestors(workRange, bodyEl);

  if (hasAnyActiveFormat()) {
    const { span, textNode } = buildActiveFormatAnchorSpan();
    workRange.insertNode(span);
    const caretRange = document.createRange();
    caretRange.setStart(textNode, 1);
    caretRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(caretRange);
  } else {
    const plainTxt = document.createTextNode("\u200B");
    workRange.insertNode(plainTxt);
    const caretRange = document.createRange();
    caretRange.setStart(plainTxt, 1);
    caretRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(caretRange);
  }
}

export function pruneOrphanFormatAnchors(bodyEl) {
  if (!bodyEl) return;
  const sel = window.getSelection();
  const anchorNode = sel && sel.rangeCount > 0 ? sel.anchorNode : null;
  const focusNode = sel && sel.rangeCount > 0 ? sel.focusNode : null;

  bodyEl.querySelectorAll(".nv-fmt").forEach((span) => {
    const cleaned = (span.textContent || "").replace(/\u200B/g, "");
    if (cleaned || span.querySelector("br, img, input, [data-nv-m], [data-nv-sel]")) return;
    if ((anchorNode && span.contains(anchorNode)) || (focusNode && span.contains(focusNode))) {
      return;
    }
    span.remove();
  });
}

/* ---------- Range-Safe Inline Transformer ---------- */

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
  if (!nodeHasMeaningfulContent(highest) && !highest.querySelector("[data-nv-m], [data-nv-sel]")) {
    highest.remove();
  }
}

export function unwrapEmptyInlineSpan(el) {
  if (!el || !el.parentNode || isMarkerNode(el)) return;
  if (el.tagName !== "SPAN" && el.tagName !== "FONT") return;
  const styleAttr = (el.getAttribute("style") || "").trim();
  if (!styleAttr) el.removeAttribute("style");
  const hasMeaningfulAttrs =
    Boolean(styleAttr) ||
    el.classList.contains("nv-fs") ||
    el.hasAttribute("color") ||
    el.hasAttribute("data-nv-hl") ||
    el.hasAttribute("data-nv-color");
  if (!hasMeaningfulAttrs) {
    unwrapElement(el);
  }
}

function replaceTagKeepingStyles(el, newTagName) {
  const replacement = document.createElement(newTagName);
  for (const attr of Array.from(el.attributes)) {
    replacement.setAttribute(attr.name, attr.value);
  }
  while (el.firstChild) replacement.appendChild(el.firstChild);
  el.replaceWith(replacement);
  return replacement;
}

function getInlineSignature(el) {
  if (!el || el.nodeType !== 1 || isMarkerNode(el)) return null;
  const mergeable = new Set(["STRONG", "B", "EM", "I", "U", "S", "SPAN"]);
  if (!mergeable.has(el.tagName)) return null;
  if (el.classList.contains("nv-fmt") && isEmptyFormatAnchor(el)) return null;
  const tag = el.tagName === "B" ? "STRONG" : el.tagName === "I" ? "EM" : el.tagName;
  const attrs = Array.from(el.attributes)
    .map((a) => `${a.name}=${a.value.trim()}`)
    .sort()
    .join("|");
  return `${tag}::${attrs}`;
}

function mergeAdjacentInlineNodes(root) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  const elements = [];
  let el;
  while ((el = walker.nextNode())) {
    elements.push(el);
  }
  for (let i = elements.length - 1; i >= 0; i--) {
    const node = elements[i];
    if (!node.isConnected || !node.nextSibling) continue;
    const next = node.nextSibling;
    if (next.nodeType !== 1) continue;
    const sigA = getInlineSignature(node);
    const sigB = getInlineSignature(next);
    if (sigA && sigA === sigB) {
      while (next.firstChild) node.appendChild(next.firstChild);
      next.remove();
    }
  }
}

function removeTextDecorationPart(el, part) {
  const raw = el.style?.textDecorationLine || el.style?.textDecoration || "";
  if (!raw || !raw.includes(part)) return;
  const parts = raw
    .split(/\s+/)
    .filter((p) => p && p !== part && p !== "none");
  el.style.textDecoration = "";
  el.style.textDecorationLine = parts.length ? parts.join(" ") : "";
}

export function applyRangeInlineTransform(bodyEl, { shouldSplit, onCleanElement, onTextNode }) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range || range.collapsed) return false;
  const sel = window.getSelection();

  const origRange = range.cloneRange();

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
      if (el === startMarker || el === endMarker || isMarkerNode(el)) continue;
      if (el.closest(".explanation-header, [contenteditable='false']")) continue;
      if (!workRange.intersectsNode(el)) continue;
      if (isBlockBoundary(el, bodyEl)) continue;
      if (el.contains(startMarker) || el.contains(endMarker)) continue;
      elsToClean.push(el);
    }
    for (let i = elsToClean.length - 1; i >= 0; i--) {
      if (elsToClean[i].isConnected) {
        onCleanElement(elsToClean[i]);
      }
    }
  }

  if (onTextNode) {
    const freshRange = document.createRange();
    freshRange.setStartAfter(startMarker);
    freshRange.setEndBefore(endMarker);
    const textNodes = getTextNodesInRange(freshRange, bodyEl);
    textNodes.forEach((tn) => {
      if (tn.isConnected) onTextNode(tn);
    });
  }

  const finalRange = document.createRange();
  finalRange.setStartAfter(startMarker);
  finalRange.setEndBefore(endMarker);

  const mergeRoot =
    finalRange.commonAncestorContainer.nodeType === 3
      ? finalRange.commonAncestorContainer.parentElement
      : finalRange.commonAncestorContainer;

  startMarker.remove();
  endMarker.remove();

  if (mergeRoot && bodyEl.contains(mergeRoot)) {
    mergeAdjacentInlineNodes(mergeRoot);
  }

  sel.removeAllRanges();
  sel.addRange(finalRange);
  return true;
}

/* ---------- Inline Formatting Commands (Zero execCommand) ---------- */

function stripSemanticOrStyleMark(el, { tags, cleanStyle }) {
  cleanStyle(el);
  if (tags.has(el.tagName)) {
    const hasRemainingStyle = Boolean((el.getAttribute("style") || "").trim());
    const hasCustomAttr =
      el.classList.contains("nv-fs") ||
      el.hasAttribute("data-nv-hl") ||
      el.hasAttribute("data-nv-color") ||
      el.hasAttribute("data-auto-hl-color");
    if (hasRemainingStyle || hasCustomAttr) {
      replaceTagKeepingStyles(el, "span");
    } else {
      unwrapElement(el);
    }
    return;
  }
  unwrapEmptyInlineSpan(el);
}

export function toggleSemanticMark(bodyEl, cmd) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;

  if (range.collapsed) {
    activeFormat[cmd] = !activeFormat[cmd];
    ensureCaretMatchesActiveFormat(bodyEl);
    return true;
  }

  syncActiveFormatFromSelection(bodyEl);
  const enable = !activeFormat[cmd];

  const configMap = {
    bold: {
      tags: new Set(["B", "STRONG"]),
      wrapTag: "strong",
      shouldSplit: (el) => el.tagName === "B" || el.tagName === "STRONG" || Boolean(el.style?.fontWeight),
      cleanStyle: (el) => {
        el.style.fontWeight = "";
      }
    },
    italic: {
      tags: new Set(["I", "EM"]),
      wrapTag: "em",
      shouldSplit: (el) => el.tagName === "I" || el.tagName === "EM" || Boolean(el.style?.fontStyle),
      cleanStyle: (el) => {
        el.style.fontStyle = "";
      }
    },
    underline: {
      tags: new Set(["U"]),
      wrapTag: "u",
      shouldSplit: (el) => {
        const dec = el.style?.textDecorationLine || el.style?.textDecoration || "";
        return el.tagName === "U" || dec.includes("underline");
      },
      cleanStyle: (el) => {
        removeTextDecorationPart(el, "underline");
      }
    },
    strikeThrough: {
      tags: new Set(["S", "STRIKE", "DEL"]),
      wrapTag: "s",
      shouldSplit: (el) => {
        const dec = el.style?.textDecorationLine || el.style?.textDecoration || "";
        return (
          el.tagName === "S" ||
          el.tagName === "STRIKE" ||
          el.tagName === "DEL" ||
          dec.includes("line-through")
        );
      },
      cleanStyle: (el) => {
        removeTextDecorationPart(el, "line-through");
      }
    }
  };

  const cfg = configMap[cmd];
  if (!cfg) return false;

  applyRangeInlineTransform(bodyEl, {
    shouldSplit: cfg.shouldSplit,
    onCleanElement: (el) => stripSemanticOrStyleMark(el, cfg),
    onTextNode: enable
      ? (tn) => {
          const wrapper = document.createElement(cfg.wrapTag);
          tn.replaceWith(wrapper);
          wrapper.appendChild(tn);
        }
      : null
  });

  syncActiveFormatFromSelection(bodyEl);
  return true;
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

export function applyTextColorToSelection(bodyEl, val) {
  const isClear = !val || val === "default";
  activeFormat.foreColor = isClear ? null : val;

  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;
  if (range.collapsed) {
    ensureCaretMatchesActiveFormat(bodyEl);
    return true;
  }

  return applyRangeInlineTransform(bodyEl, {
    shouldSplit: hasTextColorStyle,
    onCleanElement: (el) => {
      if (el.tagName === "FONT") el.removeAttribute("color");
      el.style.color = "";
      el.removeAttribute("data-nv-color");
      el.removeAttribute("data-auto-hl-color");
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

export function applyHighlightColorToSelection(bodyEl, val) {
  const isClear = !val || val === "transparent";
  activeFormat.hiliteColor = isClear ? null : val;

  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;
  if (range.collapsed) {
    ensureCaretMatchesActiveFormat(bodyEl);
    return true;
  }

  return applyRangeInlineTransform(bodyEl, {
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
          if (!eff.foreColor) {
            span.style.color = getContrastTextColor(val);
            span.setAttribute("data-auto-hl-color", "1");
          }
          tn.replaceWith(span);
          span.appendChild(tn);
        }
  });
}

export function clearSelectionFontSizes(bodyEl) {
  return applyRangeInlineTransform(bodyEl, {
    shouldSplit: (el) => el.classList?.contains("nv-fs") || Boolean(el.style?.fontSize),
    onCleanElement: (el) => {
      el.style.fontSize = "";
      el.classList.remove("nv-fs");
      unwrapEmptyInlineSpan(el);
    }
  });
}

export function clearAllInlineFormatting(bodyEl) {
  resetActiveFormat();
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;
  if (range.collapsed) {
    ensureCaretMatchesActiveFormat(bodyEl);
    return true;
  }

  const INLINE_MARK_TAGS = new Set(["B", "STRONG", "I", "EM", "U", "S", "STRIKE", "DEL", "FONT", "MARK"]);
  return applyRangeInlineTransform(bodyEl, {
    shouldSplit: (el) =>
      INLINE_MARK_TAGS.has(el.tagName) ||
      el.tagName === "SPAN" ||
      Boolean((el.getAttribute("style") || "").trim()),
    onCleanElement: (el) => {
      if (el.tagName === "A") {
        el.removeAttribute("style");
        el.removeAttribute("data-nv-color");
        el.removeAttribute("data-nv-hl");
        el.removeAttribute("data-auto-hl-color");
        el.classList.remove("nv-fs", "nv-fmt");
        return;
      }
      unwrapElement(el);
    }
  });
}

/* ---------- Proportional Font Sizing ---------- */

export function applyNoteFontSize(bodyEl, size) {
  if (!bodyEl) return;
  bodyEl.style.fontSize = `${clampFontSize(size)}px`;
}

export function upgradeLegacyPixelSpansToEm(bodyEl, basePx) {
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

export function getSelectionFontSizeBounds(bodyEl, currentNoteFontSize) {
  const range = getSelectionRangeIn(bodyEl);
  if (range && !range.collapsed) {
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

export function adjustSelectionFontSize(bodyEl, delta, currentNoteFontSize) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range || range.collapsed) return false;

  const bounds = getSelectionFontSizeBounds(bodyEl, currentNoteFontSize);
  if (delta > 0 && bounds.min >= MAX_FONT_SIZE) return false;
  if (delta < 0 && bounds.max <= MIN_FONT_SIZE) return false;

  if (delta === 0) {
    return clearSelectionFontSizes(bodyEl);
  }

  // Capture each text node's current computed size BEFORE stripping existing .nv-fs spans
  const nodeTargets = new WeakMap();
  const initialNodes = getTextNodesInRange(range, bodyEl);
  for (const tn of initialNodes) {
    const el = tn.parentElement;
    const curPx = el ? parseFloat(window.getComputedStyle(el).fontSize) : currentNoteFontSize;
    nodeTargets.set(tn, clampFontSize((Number.isNaN(curPx) ? currentNoteFontSize : curPx) + delta));
  }

  return applyRangeInlineTransform(bodyEl, {
    shouldSplit: (el) => el.classList?.contains("nv-fs") || Boolean(el.style?.fontSize),
    onCleanElement: (el) => {
      el.style.fontSize = "";
      el.classList.remove("nv-fs");
      unwrapEmptyInlineSpan(el);
    },
    onTextNode: (tn) => {
      const parentEl = tn.parentElement || bodyEl;
      const parentPx = parseFloat(window.getComputedStyle(parentEl).fontSize) || currentNoteFontSize;
      const targetPx = nodeTargets.get(tn) ?? clampFontSize(parentPx + delta);
      if (Math.abs(targetPx - parentPx) < 0.4) return;
      const ratio = Number((targetPx / parentPx).toFixed(4));
      const span = document.createElement("span");
      span.className = "nv-fs";
      span.style.fontSize = `${ratio}em`;
      tn.replaceWith(span);
      span.appendChild(tn);
    }
  });
}

export function stripDefaultFontSizeDisplay(size) {
  return clampFontSize(size) !== DEFAULT_FONT_SIZE;
}
