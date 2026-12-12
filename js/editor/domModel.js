export const BLOCK_TAGS = new Set(["DIV", "P", "H1", "H2", "H3", "LI", "BLOCKQUOTE"]);
export const DEFAULT_FONT_SIZE = 16;
export const MIN_FONT_SIZE = 12;
export const MAX_FONT_SIZE = 40;
export const FONT_SIZE_STEP = 2;
export const MAX_LIST_INDENT = 4;
export const MAX_CHECKLIST_INDENT = 4;

const colorProbeEl = document.createElement("span");

export function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function clampFontSize(size) {
  const num = Number(size);
  if (Number.isNaN(num)) return DEFAULT_FONT_SIZE;
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(num)));
}

export function clampIndent(level, max = MAX_CHECKLIST_INDENT) {
  const num = parseInt(level, 10);
  if (Number.isNaN(num)) return 0;
  return Math.max(0, Math.min(max, num));
}

export function normalizeColor(val) {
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

export function parseRgbColor(colorStr) {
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

export function getContrastTextColor(colorStr) {
  const rgb = parseRgbColor(colorStr);
  if (!rgb) return "#1c2430";
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
  return luminance > 0.55 ? "#1c2430" : "#ffffff";
}

export function isMarkerNode(node) {
  return Boolean(
    node &&
      node.nodeType === 1 &&
      (node.hasAttribute("data-nv-m") || node.hasAttribute("data-nv-sel"))
  );
}

export function isBlockBoundary(el, bodyEl) {
  return (
    !el ||
    el === bodyEl ||
    BLOCK_TAGS.has(el.tagName) ||
    el.classList?.contains("explanation-body") ||
    el.classList?.contains("checklist-text") ||
    el.classList?.contains("explanation-label")
  );
}

export function isTopLevelBlockElement(node) {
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

export function getEditingContainer(node, bodyEl) {
  if (!node || !bodyEl) return bodyEl;
  const el = node.nodeType === 3 ? node.parentElement : node;
  const expBody = el?.closest?.(".explanation-body");
  if (expBody && bodyEl.contains(expBody)) return expBody;
  return bodyEl;
}

export function getSelectionRangeIn(bodyEl) {
  const sel = window.getSelection();
  if (!bodyEl || !sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!bodyEl.contains(range.startContainer) || !bodyEl.contains(range.endContainer)) {
    return null;
  }
  return range;
}

export function isEmptyFormatAnchor(node) {
  return Boolean(
    node &&
      node.nodeType === 1 &&
      node.classList.contains("nv-fmt") &&
      (node.textContent || "").replace(/\u200B/g, "") === "" &&
      !node.querySelector("br, img, input, [data-nv-m], [data-nv-sel]")
  );
}

export function nodeHasMeaningfulContent(node) {
  if (!node) return false;
  if (node.nodeType === 3) {
    return node.nodeValue.replace(/\u200B/g, "").length > 0;
  }
  if (node.nodeType === 1) {
    if (isMarkerNode(node)) return false;
    if (
      node.tagName === "HR" ||
      node.tagName === "IMG" ||
      node.tagName === "INPUT" ||
      node.classList.contains("checklist-item") ||
      node.classList.contains("explanation-block")
    ) {
      return true;
    }
    if ((node.textContent || "").replace(/\u200B/g, "").length > 0) {
      return true;
    }
    return Boolean(node.querySelector("img, input, hr, .checklist-item, .explanation-block"));
  }
  if (node.nodeType === 11) {
    return Array.from(node.childNodes).some((n) => nodeHasMeaningfulContent(n));
  }
  return false;
}

export function isEmptyShellNode(node) {
  if (!node) return false;
  if (isMarkerNode(node)) return false;
  if (node.nodeType === 3) {
    return node.nodeValue.replace(/\u200B/g, "").length === 0;
  }
  if (node.nodeType === 1) {
    if (
      node.tagName === "BR" ||
      node.tagName === "HR" ||
      node.tagName === "IMG" ||
      node.tagName === "INPUT" ||
      node.classList.contains("checklist-item") ||
      node.classList.contains("explanation-block")
    ) {
      return false;
    }
    return (
      (node.textContent || "").replace(/\u200B/g, "").length === 0 &&
      !node.querySelector("br, img, input, hr, [data-nv-m], [data-nv-sel]")
    );
  }
  return false;
}

export function isListItemOwnContentEmpty(li) {
  if (!li) return true;
  for (const child of li.childNodes) {
    if (child.nodeType === 1 && (child.tagName === "UL" || child.tagName === "OL")) {
      continue;
    }
    if (nodeHasMeaningfulContent(child)) return false;
  }
  return true;
}

export function getListItemFirstNestedList(li) {
  if (!li) return null;
  for (const child of li.children) {
    if (child.tagName === "UL" || child.tagName === "OL") return child;
  }
  return null;
}

export function ensureEditableNotEmpty(el) {
  if (!el) return;
  if (el.tagName === "LI") {
    const firstNested = getListItemFirstNestedList(el);
    if (isListItemOwnContentEmpty(el)) {
      let hasOwnBr = false;
      for (const child of el.childNodes) {
        if (child === firstNested) break;
        if (child.nodeType === 1 && child.tagName === "BR") {
          hasOwnBr = true;
          break;
        }
      }
      if (!hasOwnBr) {
        const br = document.createElement("br");
        if (firstNested) el.insertBefore(br, firstNested);
        else el.appendChild(br);
      }
    }
    return;
  }

  if (!nodeHasMeaningfulContent(el) && !el.querySelector("br")) {
    el.innerHTML = "<br>";
  }
}

export function unwrapElement(el) {
  if (!el || !el.parentNode) return;
  const frag = document.createDocumentFragment();
  while (el.firstChild) frag.appendChild(el.firstChild);
  el.replaceWith(frag);
}

export function placeCaretInside(el, atEnd = false) {
  if (!el) return;
  const sel = window.getSelection();
  if (!sel) return;

  const range = document.createRange();

  if (el.tagName === "LI") {
    const nested = getListItemFirstNestedList(el);
    if (nested) {
      if (!atEnd) {
        range.setStart(el, 0);
        range.collapse(true);
      } else {
        const idx = Array.prototype.indexOf.call(el.childNodes, nested);
        const prev = idx > 0 ? el.childNodes[idx - 1] : null;
        if (prev && prev.nodeType === 3) {
          range.setStart(prev, prev.nodeValue.length);
        } else if (prev && prev.nodeType === 1 && prev.tagName === "BR") {
          range.setStartBefore(prev);
        } else {
          range.setStart(el, Math.max(0, idx));
        }
        range.collapse(true);
      }
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
  }

  const isEmpty = !nodeHasMeaningfulContent(el);
  if (isEmpty) {
    range.setStart(el, 0);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  if (!atEnd) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const firstText = walker.nextNode();
    if (firstText && !firstText.parentElement?.closest("ul, ol")) {
      range.setStart(firstText, 0);
      range.collapse(true);
    } else {
      range.selectNodeContents(el);
      range.collapse(true);
    }
  } else {
    // If the block ends with a trailing <br>, place caret right before it
    const last = el.lastChild;
    if (last && last.nodeType === 1 && last.tagName === "BR") {
      range.setStartBefore(last);
      range.collapse(true);
    } else {
      range.selectNodeContents(el);
      range.collapse(false);
    }
  }

  sel.removeAllRanges();
  sel.addRange(range);
}

export function placeCaretSafelyAtBlock(el, bodyEl, atEnd = true) {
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
    const allItems = el.querySelectorAll("li");
    const targetLi = atEnd ? allItems[allItems.length - 1] : allItems[0];
    if (targetLi) {
      placeCaretInside(targetLi, atEnd);
      return;
    }
  }
  placeCaretInside(el, atEnd);
}

export function isCaretAtStartOf(range, el) {
  if (!range || !el || !el.contains(range.startContainer)) return false;
  const pre = document.createRange();
  pre.selectNodeContents(el);
  pre.setEnd(range.startContainer, range.startOffset);
  const frag = pre.cloneContents();
  frag.querySelectorAll?.("[data-nv-m], [data-nv-sel]").forEach((n) => n.remove());
  if ((frag.textContent || "").replace(/\u200B/g, "").length > 0) return false;
  return !frag.querySelector?.("img, hr, input");
}

export function isCaretAtEndOf(range, el) {
  if (!range || !el || !el.contains(range.endContainer)) return false;
  const post = document.createRange();
  if (el.tagName === "LI") {
    const nested = getListItemFirstNestedList(el);
    if (nested) {
      post.setStart(range.endContainer, range.endOffset);
      post.setEndBefore(nested);
    } else {
      post.selectNodeContents(el);
      post.setStart(range.endContainer, range.endOffset);
    }
  } else {
    post.selectNodeContents(el);
    post.setStart(range.endContainer, range.endOffset);
  }
  const frag = post.cloneContents();
  frag.querySelectorAll?.("[data-nv-m], [data-nv-sel]").forEach((n) => n.remove());
  if ((frag.textContent || "").replace(/\u200B/g, "").length > 0) return false;
  return !frag.querySelector?.("img, hr, input");
}

export function isSelectionTouchingExplanationHeader(bodyEl) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;
  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const endEl =
    range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;

  if (startEl?.closest(".explanation-header") || endEl?.closest(".explanation-header")) {
    return true;
  }
  if (!range.collapsed) {
    for (const h of bodyEl.querySelectorAll(".explanation-header")) {
      if (range.intersectsNode(h)) return true;
    }
  }
  return false;
}

export function isFullNoteSelected(range, bodyEl) {
  if (!range || range.collapsed || !bodyEl) return false;
  if (!bodyEl.contains(range.startContainer) || !bodyEl.contains(range.endContainer)) {
    return false;
  }
  const pre = document.createRange();
  pre.selectNodeContents(bodyEl);
  pre.setEnd(range.startContainer, range.startOffset);
  const post = document.createRange();
  post.selectNodeContents(bodyEl);
  post.setStart(range.endContainer, range.endOffset);

  const preFrag = pre.cloneContents();
  const postFrag = post.cloneContents();
  return !nodeHasMeaningfulContent(preFrag) && !nodeHasMeaningfulContent(postFrag);
}

export function isRangeCrossingExplanationBoundary(range, bodyEl) {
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

export function getFirstSelectedElement(range, bodyEl) {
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
      if (node.parentElement?.closest(".explanation-header, [data-nv-m], [data-nv-sel]")) continue;
      if (range.endContainer === node && range.endOffset === 0) continue;
      if (range.startContainer === node && range.startOffset >= node.nodeValue.length) continue;
      if (node.nodeValue.replace(/\u200B/g, "").length === 0) continue;
      return node.parentElement;
    }
  }
  const start = range.startContainer;
  if (start.nodeType === 3) return start.parentElement;
  const child = start.childNodes[range.startOffset] || start.childNodes[range.startOffset - 1];
  if (child) {
    return child.nodeType === 3 ? child.parentElement : child;
  }
  return start;
}

export function hasVisibleContentInRange(r) {
  if (r.toString().replace(/\u200B/g, "").length > 0) return true;
  const frag = r.cloneContents();
  return Boolean(frag.querySelector && frag.querySelector("br, input, img"));
}

export function doesRangeOverlapNode(range, node) {
  if (!range || !node || !range.intersectsNode(node)) return false;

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

export function getTextNodesInRange(range, bodyEl) {
  const nodes = [];
  if (!range || !bodyEl) return nodes;
  const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (!range.intersectsNode(node)) continue;
    if (range.endContainer === node && range.endOffset === 0) continue;
    if (range.startContainer === node && range.startOffset >= node.nodeValue.length) continue;
    if (
      node.parentElement?.closest(
        ".explanation-header, [contenteditable='false'], [data-nv-m], [data-nv-sel]"
      )
    ) {
      continue;
    }
    if (!node.nodeValue.replace(/\u200B/g, "")) continue;
    nodes.push(node);
  }
  return nodes;
}

/* ---------- Selection Marker Save / Restore ---------- */

export function insertSelectionMarkers(bodyEl) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;
  // Avoid injecting markers into non-editable chrome
  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  if (startEl?.closest("[contenteditable='false']") && !startEl.closest(".explanation-label, .explanation-body")) {
    return false;
  }

  bodyEl.querySelectorAll("[data-nv-sel]").forEach((m) => m.remove());

  if (range.collapsed) {
    const caret = document.createElement("span");
    caret.setAttribute("data-nv-sel", "caret");
    range.cloneRange().insertNode(caret);
    return true;
  }

  const endMarker = document.createElement("span");
  endMarker.setAttribute("data-nv-sel", "end");
  const endR = range.cloneRange();
  endR.collapse(false);
  endR.insertNode(endMarker);

  const startMarker = document.createElement("span");
  startMarker.setAttribute("data-nv-sel", "start");
  const startR = range.cloneRange();
  startR.collapse(true);
  startR.insertNode(startMarker);
  return true;
}

export function restoreSelectionFromMarkers(bodyEl) {
  const sel = window.getSelection();
  if (!bodyEl || !sel) return false;

  const caret = bodyEl.querySelector('[data-nv-sel="caret"]');
  if (caret && caret.parentNode) {
    const r = document.createRange();
    if (caret.previousSibling && caret.previousSibling.nodeType === 3) {
      r.setStart(caret.previousSibling, caret.previousSibling.nodeValue.length);
    } else if (caret.nextSibling && caret.nextSibling.nodeType === 3) {
      r.setStart(caret.nextSibling, 0);
    } else {
      r.setStartBefore(caret);
    }
    r.collapse(true);
    caret.remove();
    sel.removeAllRanges();
    sel.addRange(r);
    return true;
  }

  const startMarker = bodyEl.querySelector('[data-nv-sel="start"]');
  const endMarker = bodyEl.querySelector('[data-nv-sel="end"]');
  if (startMarker && endMarker && startMarker.parentNode && endMarker.parentNode) {
    const r = document.createRange();
    r.setStartAfter(startMarker);
    r.setEndBefore(endMarker);
    startMarker.remove();
    endMarker.remove();
    sel.removeAllRanges();
    sel.addRange(r);
    return true;
  }

  bodyEl.querySelectorAll("[data-nv-sel]").forEach((m) => m.remove());
  return false;
}

/* ---------- Custom Block Creators ---------- */

export function createChecklistNode(text = "", checked = false, html = null, indent = 0) {
  const row = document.createElement("div");
  const safeIndent = clampIndent(indent, MAX_CHECKLIST_INDENT);
  row.className = `checklist-item${checked ? " checked" : ""}`;
  if (safeIndent > 0) {
    row.setAttribute("data-indent", String(safeIndent));
  }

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

export function createExplanationNode(
  html = "",
  collapsed = false,
  labelText = "Explanation",
  isEditMode = true
) {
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
    <span class="explanation-label" contenteditable="${Boolean(isEditMode)}" data-placeholder="Explanation">${escapeHtml(safeLabel)}</span>
    <button type="button" class="explanation-remove-btn" title="Remove explanation" aria-label="Remove explanation">✕</button>
  `;

  const body = document.createElement("div");
  body.className = "explanation-body";
  body.setAttribute("contenteditable", String(Boolean(isEditMode)));
  body.setAttribute("data-placeholder", "Write detailed explanation here...");
  if (html && html.trim()) {
    body.innerHTML = html;
  } else {
    body.innerHTML = "<br>";
    body.classList.add("is-empty");
  }

  block.appendChild(header);
  block.appendChild(body);
  return block;
}

export function toggleExplanationBlock(block, forceState) {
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

export function normalizeExplanationHeaders(bodyEl, isEditMode = true) {
  if (!bodyEl) return;
  bodyEl.querySelectorAll(".explanation-block").forEach((block) => {
    let header = block.querySelector(":scope > .explanation-header");
    let expBody = block.querySelector(":scope > .explanation-body");

    if (!header) {
      header = document.createElement("div");
      header.className = "explanation-header";
      header.setAttribute("contenteditable", "false");
      header.innerHTML = `
        <span class="explanation-toggle-icon">${block.classList.contains("is-collapsed") ? "▸" : "▾"}</span>
        <span class="explanation-icon">ⓘ</span>
        <span class="explanation-label" contenteditable="${Boolean(isEditMode)}" data-placeholder="Explanation">Explanation</span>
        <button type="button" class="explanation-remove-btn" title="Remove explanation" aria-label="Remove explanation">✕</button>
      `;
      block.prepend(header);
    }

    if (!expBody) {
      expBody = document.createElement("div");
      expBody.className = "explanation-body";
      expBody.innerHTML = "<br>";
      block.appendChild(expBody);
    }

    const label = header.querySelector(".explanation-label");
    if (label) {
      if (!header.querySelector(".explanation-icon")) {
        const iconSpan = document.createElement("span");
        iconSpan.className = "explanation-icon";
        iconSpan.textContent = "ⓘ";
        label.before(iconSpan);
        const cleaned = (label.textContent || "").replace(/^ⓘ\s*/, "").trim();
        label.textContent = cleaned || "Explanation";
      }
      label.setAttribute("data-placeholder", "Explanation");
      label.setAttribute("contenteditable", String(Boolean(isEditMode)));
      if (!(label.textContent || "").replace(/\u200B/g, "").trim()) {
        label.textContent = "Explanation";
      }
    }

    expBody.setAttribute("data-placeholder", "Write detailed explanation here...");
    expBody.setAttribute("contenteditable", String(Boolean(isEditMode)));
  });
}

export function syncExplanationBlocks(bodyEl, collapsedState, isEditMode = true) {
  normalizeExplanationHeaders(bodyEl, isEditMode);
  bodyEl.querySelectorAll(".explanation-block").forEach((block) => {
    toggleExplanationBlock(block, collapsedState);
  });
}

export function syncCheckboxesFromAttributes(bodyEl) {
  if (!bodyEl) return;
  bodyEl.querySelectorAll(".checklist-item").forEach((item) => {
    const box = item.querySelector(":scope > .checklist-box");
    if (!box) return;
    box.setAttribute("contenteditable", "false");
    const isChecked = box.hasAttribute("checked");
    box.checked = isChecked;
    item.classList.toggle("checked", isChecked);
    const indent = clampIndent(item.getAttribute("data-indent"), MAX_CHECKLIST_INDENT);
    if (indent > 0) item.setAttribute("data-indent", String(indent));
    else item.removeAttribute("data-indent");
  });
}

export function syncEmptyPlaceholders(bodyEl) {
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

/* ---------- Strict Document-Invariant Normalizer ---------- */

export function stripZeroWidthNodes(root) {
  if (!root) return;
  root.querySelectorAll(".nv-fmt").forEach((span) => {
    const cleaned = (span.textContent || "").replace(/\u200B/g, "");
    if (!cleaned && !span.querySelector("br, img, input, [data-nv-sel], [data-nv-m]")) {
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

export function flattenNestedHeadings(root) {
  if (!root) return;
  let nested;
  while ((nested = root.querySelector("h1 h1, h1 h2, h1 h3, h2 h1, h2 h2, h2 h3, h3 h1, h3 h2"))) {
    unwrapElement(nested);
  }
}

function repairChecklistStructure(row) {
  let box = row.querySelector(":scope > .checklist-box");
  let textDiv = row.querySelector(":scope > .checklist-text");

  if (!box) {
    box = document.createElement("input");
    box.type = "checkbox";
    box.className = "checklist-box";
    box.setAttribute("contenteditable", "false");
    row.prepend(box);
  }
  if (!textDiv) {
    textDiv = document.createElement("div");
    textDiv.className = "checklist-text";
    Array.from(row.childNodes).forEach((child) => {
      if (child !== box) textDiv.appendChild(child);
    });
    row.appendChild(textDiv);
  }

  // Remove any stray extra checkboxes accidentally cloned inside .checklist-text
  textDiv.querySelectorAll(".checklist-box, input[type='checkbox']").forEach((extra) => extra.remove());

  // Unwrap any headings/paragraphs accidentally inside .checklist-text
  textDiv.querySelectorAll("h1, h2, h3, p, div:not(.checklist-item)").forEach((el) => {
    if (isMarkerNode(el)) return;
    if (el.previousSibling && !isEmptyShellNode(el.previousSibling)) {
      el.before(document.createTextNode(" "));
    }
    unwrapElement(el);
  });

  // Ensure .checklist-text isn't completely empty
  ensureEditableNotEmpty(textDiv);
}

function hoistIllegalBlocksInContainer(bodyEl) {
  // 1. Explanation blocks MUST be direct children of bodyEl
  bodyEl.querySelectorAll(".explanation-block").forEach((block) => {
    if (block.parentNode === bodyEl) return;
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

  // 2. Checklist items MUST be direct children of bodyEl or .explanation-body
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 25) {
    changed = false;
    const rows = Array.from(bodyEl.querySelectorAll(".checklist-item"));
    for (const row of rows) {
      const parent = row.parentElement;
      if (!parent || parent === bodyEl || parent.classList.contains("explanation-body")) {
        continue;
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
        changed = true;
      }
    }
  }

  // 3. Lists, headings, or dividers trapped inside .checklist-text -> hoist cleanly
  bodyEl.querySelectorAll(".checklist-text").forEach((textEl) => {
    const row = textEl.closest(".checklist-item");
    if (!row || !row.parentNode) return;

    // Hoist <hr> out right after checklist row
    textEl.querySelectorAll("hr").forEach((hr) => {
      row.after(hr);
    });

    // Hoist any <ul>/<ol> trapped inside .checklist-text into clean checklist items or sibling list
    textEl.querySelectorAll(":scope > ul, :scope > ol").forEach((list) => {
      const items = Array.from(list.querySelectorAll(":scope > li"));
      if (items.length === 1 && isEmptyShellNode(textEl.firstChild === list ? null : textEl.firstChild)) {
        const frag = document.createDocumentFragment();
        while (items[0].firstChild) frag.appendChild(items[0].firstChild);
        list.replaceWith(frag);
      } else {
        row.after(list);
      }
    });
  });

  // 4. Lists or <hr> trapped inside headings -> hoist out
  bodyEl.querySelectorAll("h1, h2").forEach((h) => {
    if (!h.parentNode) return;
    h.querySelectorAll("ul, ol, hr").forEach((bad) => {
      h.after(bad);
    });
  });

  // 5. Headings trapped inside <li> -> unwrap heading tag so <li> stays clean
  bodyEl.querySelectorAll("li h1, li h2, li h3").forEach((h) => {
    unwrapElement(h);
  });
}

function repairListsInContainer(container) {
  // 1. Wrap any orphaned direct <li> children into a <ul>
  const directChildren = Array.from(container.childNodes);
  let activeUl = null;
  for (const child of directChildren) {
    if (child.nodeType === 1 && child.tagName === "LI") {
      if (!activeUl) {
        activeUl = document.createElement("ul");
        child.before(activeUl);
      }
      activeUl.appendChild(child);
    } else {
      activeUl = null;
    }
  }

  // 2. Fix invalid direct nested lists (<ul><ul> or <ol><ol> instead of <li><ul>)
  let fixedNested = true;
  let guard = 0;
  while (fixedNested && guard++ < 25) {
    fixedNested = false;
    const lists = Array.from(container.querySelectorAll("ul, ol"));
    for (const list of lists) {
      if (!list.isConnected) continue;
      const parent = list.parentElement;
      if (parent && (parent.tagName === "UL" || parent.tagName === "OL")) {
        const prevLi = list.previousElementSibling;
        if (prevLi && prevLi.tagName === "LI") {
          prevLi.appendChild(list);
        } else {
          // Promote items into parent list
          const frag = document.createDocumentFragment();
          while (list.firstChild) frag.appendChild(list.firstChild);
          list.replaceWith(frag);
        }
        fixedNested = true;
      }
    }
  }

  // 3. Ensure every list contains ONLY <li> children (and remove empty lists)
  const allLists = Array.from(container.querySelectorAll("ul, ol")).reverse();
  for (const list of allLists) {
    if (!list.isConnected) continue;
    const children = Array.from(list.childNodes);
    for (const child of children) {
      if (child.nodeType === 1 && child.tagName === "LI") continue;
      if (isMarkerNode(child)) continue;
      if (child.nodeType === 3 && !child.nodeValue.trim()) {
        child.remove();
        continue;
      }
      if (
        child.nodeType === 1 &&
        (child.tagName === "HR" ||
          child.classList.contains("checklist-item") ||
          child.classList.contains("explanation-block"))
      ) {
        list.after(child);
        continue;
      }
      // Wrap stray inline/div content inside an <li>
      const li = document.createElement("li");
      child.replaceWith(li);
      if (child.nodeType === 1 && (child.tagName === "DIV" || child.tagName === "P")) {
        while (child.firstChild) li.appendChild(child.firstChild);
      } else {
        li.appendChild(child);
      }
    }

    if (!list.querySelector(":scope > li")) {
      list.remove();
    } else {
      list.querySelectorAll(":scope > li").forEach((li) => ensureEditableNotEmpty(li));
    }
  }
}

function sanitizeSecurityInRoot(root) {
  root.querySelectorAll("script, style, iframe, object, embed").forEach((el) => el.remove());
  root.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.toLowerCase().startsWith("on")) {
        el.removeAttribute(attr.name);
      }
    }
    if (el.tagName === "A") {
      const href = (el.getAttribute("href") || "").trim();
      if (!/^https?:\/\//i.test(href)) {
        unwrapElement(el);
      } else {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      }
    }
  });
}

export function normalizeEditorDom(bodyEl, { isEditMode = true, preserveSelection = false } = {}) {
  if (!bodyEl) return;

  const marked = preserveSelection ? insertSelectionMarkers(bodyEl) : false;

  try {
    sanitizeSecurityInRoot(bodyEl);
    flattenNestedHeadings(bodyEl);
    hoistIllegalBlocksInContainer(bodyEl);

    // Repair lists in top-level body and inside each explanation body
    repairListsInContainer(bodyEl);
    bodyEl.querySelectorAll(".explanation-body").forEach((expBody) => {
      repairListsInContainer(expBody);
    });

    // Repair checklists & explanations
    bodyEl.querySelectorAll(".checklist-item").forEach((row) => repairChecklistStructure(row));
    syncCheckboxesFromAttributes(bodyEl);
    normalizeExplanationHeaders(bodyEl, isEditMode);
    syncEmptyPlaceholders(bodyEl);
  } finally {
    if (marked) {
      restoreSelectionFromMarkers(bodyEl);
    }
  }
}

export function sanitizeHtmlForSave(html) {
  const temp = document.createElement("div");
  temp.innerHTML = html || "";
  temp.querySelectorAll("[data-nv-m], [data-nv-sel]").forEach((el) => el.remove());
  normalizeEditorDom(temp, { isEditMode: false, preserveSelection: false });
  stripZeroWidthNodes(temp);
  return temp.innerHTML;
}

export function extractPlainText(bodyEl) {
  if (!bodyEl) return "";
  const clone = bodyEl.cloneNode(true);
  clone.querySelectorAll("[data-nv-m], [data-nv-sel]").forEach((el) => el.remove());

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
