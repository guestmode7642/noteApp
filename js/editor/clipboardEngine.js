import {
  BLOCK_TAGS,
  clampIndent,
  MAX_CHECKLIST_INDENT,
  normalizeColor,
  parseRgbColor,
  getContrastTextColor,
  getEditingContainer,
  getSelectionRangeIn,
  isTopLevelBlockElement,
  isFullNoteSelected,
  isRangeCrossingExplanationBoundary,
  nodeHasMeaningfulContent,
  isEmptyShellNode,
  getListItemFirstNestedList,
  ensureEditableNotEmpty,
  placeCaretInside,
  createChecklistNode,
  createExplanationNode,
  normalizeEditorDom
} from "./domModel.js";
import {
  CUSTOM_TEXT_COLORS_KEY,
  CUSTOM_HIGHLIGHT_COLORS_KEY,
  loadCustomColors,
  hasAnyActiveFormat,
  ensureCaretMatchesActiveFormat
} from "./inlineEngine.js";

const DROP_TAGS = new Set([
  "SCRIPT", "STYLE", "META", "LINK", "TITLE", "NOSCRIPT",
  "IFRAME", "OBJECT", "EMBED", "SVG", "CANVAS", "HEAD", "IMG", "INPUT", "BUTTON"
]);

const WRAPPER_BLOCKS = new Set([
  "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "NAV",
  "TABLE", "TBODY", "THEAD", "TFOOT"
]);

const BLOCK_RESULT_TAGS = new Set(["DIV", "P", "H1", "H2", "UL", "OL", "LI", "HR"]);

function shouldKeepPastedTextColor(rawColor, isNoteVaultSpan = false) {
  const rgb = parseRgbColor(rawColor);
  if (!rgb || rgb.a < 0.1) return null;
  if (isNoteVaultSpan) return rgb.css;
  if (loadCustomColors(CUSTOM_TEXT_COLORS_KEY).some((hex) => normalizeColor(hex) === rgb.css)) {
    return rgb.css;
  }
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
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
  if (max - min < 26 || max < 75) return null;
  return rgb.css;
}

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
        el.style?.color || el.getAttribute?.("color"),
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

function applyExtractedStyles(target, styles) {
  Object.entries(styles).forEach(([k, v]) => {
    if (k === "_autoHlColor") {
      target.setAttribute("data-auto-hl-color", "1");
      return;
    }
    if (k === "_isFs") {
      target.classList.add("nv-fs");
      return;
    }
    if (k === "backgroundColor") target.setAttribute("data-nv-hl", "1");
    if (k === "color" && !styles._autoHlColor) target.setAttribute("data-nv-color", "1");
    target.style[k] = v;
  });
}

export function sanitizePastedHtmlToFragment(rawHtml, { isEditMode = true } = {}) {
  const doc = new DOMParser().parseFromString(rawHtml || "", "text/html");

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
      const text = node.nodeValue.replace(/\u200B/g, "");
      return text ? document.createTextNode(text) : null;
    }
    if (node.nodeType !== 1) return null;

    const tag = node.tagName;

    if (node.classList?.contains("checklist-item")) {
      const box = node.querySelector(".checklist-box");
      const checked = Boolean(box?.checked || box?.hasAttribute("checked"));
      const indent = clampIndent(node.getAttribute("data-indent"), MAX_CHECKLIST_INDENT);
      const textEl = node.querySelector(".checklist-text");
      const holder = document.createElement("div");
      if (textEl) holder.appendChild(cleanChildren(textEl));
      return createChecklistNode("", checked, holder.innerHTML, indent);
    }

    if (node.classList?.contains("explanation-block")) {
      const expBody = node.querySelector(".explanation-body");
      const rawLabel = (node.querySelector(".explanation-label")?.textContent || "")
        .replace(/^ⓘ\s*/, "")
        .trim();
      const holder = document.createElement("div");
      if (expBody) holder.appendChild(cleanChildren(expBody));
      return createExplanationNode(holder.innerHTML, false, rawLabel || "Explanation", isEditMode);
    }

    if (DROP_TAGS.has(tag)) return null;
    if (tag === "BR") return document.createElement("br");
    if (tag === "HR") return document.createElement("hr");

    // Strip Google Docs' synthetic normal-weight <b> wrapper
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
        meaningful.every(
          (n) =>
            n.nodeType === 1 &&
            (BLOCK_RESULT_TAGS.has(n.tagName) ||
              n.classList.contains("checklist-item") ||
              n.classList.contains("explanation-block"))
        )
      ) {
        return children;
      }
    }

    if (tag === "H1") {
      const el = document.createElement("h1");
      applyExtractedStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "H2" || tag === "H3") {
      const el = document.createElement("h2");
      applyExtractedStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "H4" || tag === "H5" || tag === "H6") {
      const div = document.createElement("div");
      const strong = document.createElement("strong");
      applyExtractedStyles(strong, extractInlineStyles(node));
      strong.appendChild(children);
      div.appendChild(strong);
      return div;
    }

    if (tag === "UL" || tag === "OL" || tag === "LI") {
      const el = document.createElement(tag.toLowerCase());
      if (tag === "OL" && node.hasAttribute("start")) {
        el.setAttribute("start", node.getAttribute("start"));
      }
      applyExtractedStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "P" || tag === "DIV" || tag === "BLOCKQUOTE" || tag === "PRE" || tag === "TR") {
      const div = document.createElement("div");
      applyExtractedStyles(div, extractInlineStyles(node));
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
      applyExtractedStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "I" || tag === "EM") {
      const el = document.createElement("em");
      applyExtractedStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "U") {
      const el = document.createElement("u");
      applyExtractedStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "S" || tag === "STRIKE" || tag === "DEL") {
      const el = document.createElement("s");
      applyExtractedStyles(el, extractInlineStyles(node));
      el.appendChild(children);
      return el;
    }

    if (tag === "A") {
      const href = (node.getAttribute("href") || "").trim();
      if (/^https?:\/\//i.test(href)) {
        const a = document.createElement("a");
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        applyExtractedStyles(a, extractInlineStyles(node));
        a.appendChild(children);
        return a;
      }
      return children;
    }

    const styles = extractInlineStyles(node, tag === "MARK");
    if (Object.keys(styles).length > 0) {
      const span = document.createElement("span");
      applyExtractedStyles(span, styles);
      span.appendChild(children);
      return span;
    }

    return children;
  }

  return cleanChildren(doc.body);
}

/* ---------- Context-Aware Structural Paste Helpers ---------- */

function buildPlainTextFragment(text, allowAutoLink = true) {
  const normalized = (text || "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  if (lines.length === 1) {
    const trimmed = lines[0].trim();
    const frag = document.createDocumentFragment();
    if (allowAutoLink && /^https?:\/\/[^\s]+$/i.test(trimmed) && lines[0] === trimmed) {
      const a = document.createElement("a");
      a.href = trimmed;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = trimmed;
      frag.appendChild(a);
    } else {
      frag.appendChild(document.createTextNode(lines[0]));
    }
    return { frag, isMultiBlock: false };
  }

  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const checkMatch = line.match(/^([☐☑])\s+(.*)$/);
    if (checkMatch) {
      frag.appendChild(createChecklistNode(checkMatch[2], checkMatch[1] === "☑"));
    } else {
      const div = document.createElement("div");
      if (line) div.textContent = line;
      else div.innerHTML = "<br>";
      frag.appendChild(div);
    }
  }
  return { frag, isMultiBlock: true };
}

function extractFlatInlineItems(fragment) {
  // Flattens pasted blocks/lists/checklists into an array of { html, checked, isSpecial, node }
  // Used when pasting inside an <li>, .checklist-item, or <h1>/<h2> so illegal nesting is impossible
  const items = [];

  function pushInlineHolder(nodes, checked = false) {
    const holder = document.createElement("div");
    nodes.forEach((n) => holder.appendChild(n));
    const html = holder.innerHTML.trim();
    items.push({ html, checked, isSpecial: false });
  }

  let inlineRun = [];
  function flushInlineRun() {
    if (inlineRun.length === 0) return;
    const meaningful = inlineRun.some((n) => nodeHasMeaningfulContent(n));
    if (meaningful) pushInlineHolder(inlineRun, false);
    inlineRun = [];
  }

  function walk(parent) {
    const children = Array.from(parent.childNodes);
    for (const child of children) {
      if (child.nodeType === 3) {
        if (!child.nodeValue.trim() && inlineRun.length === 0) continue;
        inlineRun.push(child);
        continue;
      }
      if (child.nodeType !== 1) continue;

      if (child.tagName === "BR") {
        flushInlineRun();
        continue;
      }

      if (child.tagName === "HR" || child.classList.contains("explanation-block")) {
        flushInlineRun();
        items.push({ isSpecial: true, node: child });
        continue;
      }

      if (child.classList.contains("checklist-item")) {
        flushInlineRun();
        const box = child.querySelector(".checklist-box");
        const checked = Boolean(box?.checked || box?.hasAttribute("checked"));
        const textEl = child.querySelector(".checklist-text");
        const html = textEl ? textEl.innerHTML.trim() : "";
        items.push({ html, checked, isSpecial: false });
        continue;
      }

      if (child.tagName === "UL" || child.tagName === "OL") {
        flushInlineRun();
        walk(child);
        continue;
      }

      if (child.tagName === "LI") {
        flushInlineRun();
        const ownNodes = [];
        const nestedLists = [];
        Array.from(child.childNodes).forEach((c) => {
          if (c.nodeType === 1 && (c.tagName === "UL" || c.tagName === "OL")) {
            nestedLists.push(c);
          } else {
            ownNodes.push(c);
          }
        });
        pushInlineHolder(ownNodes, false);
        nestedLists.forEach((nl) => walk(nl));
        continue;
      }

      if (BLOCK_TAGS.has(child.tagName)) {
        flushInlineRun();
        const hasBlockKids = Array.from(child.childNodes).some(
          (c) => c.nodeType === 1 && isTopLevelBlockElement(c)
        );
        if (hasBlockKids) {
          walk(child);
        } else {
          pushInlineHolder(Array.from(child.childNodes), false);
        }
        continue;
      }

      inlineRun.push(child);
    }
  }

  walk(fragment);
  flushInlineRun();
  return items;
}

function insertFragmentInlineAtRange(range, frag) {
  const sel = window.getSelection();
  const marker = document.createElement("span");
  marker.setAttribute("data-nv-m", "paste-end");
  frag.appendChild(marker);

  range.insertNode(frag);

  const nextRange = document.createRange();
  if (marker.previousSibling && marker.previousSibling.nodeType === 3) {
    nextRange.setStart(marker.previousSibling, marker.previousSibling.nodeValue.length);
  } else {
    nextRange.setStartBefore(marker);
  }
  nextRange.collapse(true);
  marker.remove();

  sel.removeAllRanges();
  sel.addRange(nextRange);
}

function htmlToFragment(html) {
  const holder = document.createElement("div");
  holder.innerHTML = html || "";
  const frag = document.createDocumentFragment();
  while (holder.firstChild) frag.appendChild(holder.firstChild);
  return frag;
}

function removeTrailingBrOnly(el) {
  if (el.childNodes.length === 1 && el.firstChild.nodeType === 1 && el.firstChild.tagName === "BR") {
    el.innerHTML = "";
  }
}

function pasteIntoChecklistRow(row, range, frag, bodyEl) {
  const textEl = row.querySelector(".checklist-text");
  if (!textEl) return;

  const items = extractFlatInlineItems(frag);
  if (items.length === 0) return;

  const indent = clampIndent(row.getAttribute("data-indent"), MAX_CHECKLIST_INDENT);

  // Single inline item -> paste cleanly inside current checklist item (NEVER ☐ ☐ or ☐ 1.)
  if (items.length === 1 && !items[0].isSpecial) {
    const wasEmpty = !nodeHasMeaningfulContent(textEl);
    if (wasEmpty) {
      removeTrailingBrOnly(textEl);
      range.setStart(textEl, 0);
      range.collapse(true);
      if (items[0].checked) {
        const box = row.querySelector(".checklist-box");
        if (box) {
          box.checked = true;
          box.setAttribute("checked", "");
          row.classList.add("checked");
        }
      }
    }
    insertFragmentInlineAtRange(range, htmlToFragment(items[0].html));
    ensureEditableNotEmpty(textEl);
    return;
  }

  // Multi-item paste -> split current row and insert clean sibling checklist items
  const afterRange = document.createRange();
  afterRange.setStart(range.startContainer, range.startOffset);
  afterRange.setEnd(textEl, textEl.childNodes.length);
  const trailingFrag = afterRange.extractContents();
  const hasTrailing = nodeHasMeaningfulContent(trailingFrag);

  let cursorAnchor = row;
  let lastTextTarget = textEl;
  let usedCurrentRow = false;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.isSpecial) {
      // Explanation blocks can only live at bodyEl root
      if (item.node.classList.contains("explanation-block") && row.parentNode !== bodyEl) {
        const outerExp = row.closest(".explanation-block");
        if (outerExp) outerExp.after(item.node);
      } else {
        cursorAnchor.after(item.node);
        cursorAnchor = item.node;
      }
      continue;
    }

    if (!usedCurrentRow && i === 0) {
      usedCurrentRow = true;
      const wasEmpty = !nodeHasMeaningfulContent(textEl);
      if (wasEmpty) removeTrailingBrOnly(textEl);
      textEl.appendChild(htmlToFragment(item.html));
      ensureEditableNotEmpty(textEl);
      lastTextTarget = textEl;
    } else {
      const newRow = createChecklistNode("", item.checked, item.html, indent);
      cursorAnchor.after(newRow);
      cursorAnchor = newRow;
      lastTextTarget = newRow.querySelector(".checklist-text");
    }
  }

  if (hasTrailing && lastTextTarget) {
    const marker = document.createElement("span");
    marker.setAttribute("data-nv-m", "paste-end");
    lastTextTarget.appendChild(marker);
    lastTextTarget.appendChild(trailingFrag);
    const r = document.createRange();
    r.setStartBefore(marker);
    r.collapse(true);
    marker.remove();
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } else if (lastTextTarget) {
    placeCaretInside(lastTextTarget, true);
  }
}

function pasteIntoListItem(li, range, frag, bodyEl) {
  const list = li.parentElement;
  if (!list || (list.tagName !== "UL" && list.tagName !== "OL")) return;

  const items = extractFlatInlineItems(frag);
  if (items.length === 0) return;

  // Single inline item -> insert directly inside <li> (NEVER 4. 1. or • ☐)
  if (items.length === 1 && !items[0].isSpecial) {
    const nested = getListItemFirstNestedList(li);
    let ownEmpty = true;
    for (const c of li.childNodes) {
      if (c === nested) break;
      if (nodeHasMeaningfulContent(c)) {
        ownEmpty = false;
        break;
      }
    }
    if (ownEmpty) {
      Array.from(li.childNodes).forEach((c) => {
        if (c !== nested && c.nodeType === 1 && c.tagName === "BR") c.remove();
      });
      range.setStart(li, 0);
      range.collapse(true);
    }
    insertFragmentInlineAtRange(range, htmlToFragment(items[0].html));
    ensureEditableNotEmpty(li);
    return;
  }

  // Multi-item paste -> split current <li>'s own content and insert sibling <li>s
  const nested = getListItemFirstNestedList(li);
  const afterRange = document.createRange();
  afterRange.setStart(range.startContainer, range.startOffset);
  if (nested) afterRange.setEndBefore(nested);
  else afterRange.setEnd(li, li.childNodes.length);
  const trailingFrag = afterRange.extractContents();
  const hasTrailing = nodeHasMeaningfulContent(trailingFrag);

  let anchorLi = li;
  let lastLi = li;
  let usedFirst = false;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.isSpecial) {
      // Place special blocks cleanly after the top-most list
      let topList = list;
      while (topList.parentElement && (topList.parentElement.tagName === "LI" || topList.parentElement.tagName === "UL" || topList.parentElement.tagName === "OL")) {
        topList = topList.parentElement;
      }
      if (item.node.classList.contains("explanation-block") && topList.parentNode !== bodyEl) {
        const outerExp = topList.closest(".explanation-block");
        if (outerExp) outerExp.after(item.node);
      } else {
        topList.after(item.node);
      }
      continue;
    }

    if (!usedFirst && i === 0) {
      usedFirst = true;
      const itemFrag = htmlToFragment(item.html);
      if (nested) li.insertBefore(itemFrag, nested);
      else li.appendChild(itemFrag);
      ensureEditableNotEmpty(li);
      lastLi = li;
    } else {
      const newLi = document.createElement("li");
      newLi.appendChild(htmlToFragment(item.html));
      ensureEditableNotEmpty(newLi);
      anchorLi.after(newLi);
      anchorLi = newLi;
      lastLi = newLi;
    }
  }

  if (hasTrailing && lastLi) {
    const marker = document.createElement("span");
    marker.setAttribute("data-nv-m", "paste-end");
    const lastNested = getListItemFirstNestedList(lastLi);
    if (lastNested) {
      lastLi.insertBefore(marker, lastNested);
      lastLi.insertBefore(trailingFrag, lastNested);
    } else {
      lastLi.appendChild(marker);
      lastLi.appendChild(trailingFrag);
    }
    const r = document.createRange();
    r.setStartBefore(marker);
    r.collapse(true);
    marker.remove();
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } else if (lastLi) {
    placeCaretInside(lastLi, true);
  }
}

function pasteIntoHeading(headingEl, range, frag, bodyEl) {
  const items = extractFlatInlineItems(frag);
  if (items.length === 0) return;

  if (items.length === 1 && !items[0].isSpecial) {
    if (!nodeHasMeaningfulContent(headingEl)) {
      removeTrailingBrOnly(headingEl);
      range.setStart(headingEl, 0);
      range.collapse(true);
    }
    insertFragmentInlineAtRange(range, htmlToFragment(items[0].html));
    ensureEditableNotEmpty(headingEl);
    return;
  }

  // Multi-block paste inside heading: first inline goes into heading, rest follow as blocks
  const afterRange = document.createRange();
  afterRange.setStart(range.startContainer, range.startOffset);
  afterRange.setEnd(headingEl, headingEl.childNodes.length);
  const trailingFrag = afterRange.extractContents();
  const hasTrailing = nodeHasMeaningfulContent(trailingFrag);

  let anchor = headingEl;
  let lastBlock = headingEl;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.isSpecial) {
      if (item.node.classList.contains("explanation-block") && headingEl.parentNode !== bodyEl) {
        const outerExp = headingEl.closest(".explanation-block");
        if (outerExp) outerExp.after(item.node);
      } else {
        anchor.after(item.node);
        anchor = item.node;
      }
      continue;
    }

    if (i === 0) {
      if (!nodeHasMeaningfulContent(headingEl)) removeTrailingBrOnly(headingEl);
      headingEl.appendChild(htmlToFragment(item.html));
      ensureEditableNotEmpty(headingEl);
      lastBlock = headingEl;
    } else {
      const div = document.createElement("div");
      div.appendChild(htmlToFragment(item.html));
      ensureEditableNotEmpty(div);
      anchor.after(div);
      anchor = div;
      lastBlock = div;
    }
  }

  if (hasTrailing && lastBlock) {
    const marker = document.createElement("span");
    marker.setAttribute("data-nv-m", "paste-end");
    lastBlock.appendChild(marker);
    lastBlock.appendChild(trailingFrag);
    const r = document.createRange();
    r.setStartBefore(marker);
    r.collapse(true);
    marker.remove();
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } else if (lastBlock) {
    placeCaretInside(lastBlock, true);
  }
}

function pasteIntoContainerBlocks(container, range, frag, bodyEl) {
  const meaningful = Array.from(frag.childNodes).filter(
    (n) => !(n.nodeType === 3 && !n.nodeValue.trim())
  );
  if (meaningful.length === 0) return;

  // Unwrap a single plain unstyled <div> so single-line copy-paste flows inline seamlessly
  if (
    meaningful.length === 1 &&
    meaningful[0].nodeType === 1 &&
    meaningful[0].tagName === "DIV" &&
    !meaningful[0].classList.contains("checklist-item") &&
    !meaningful[0].classList.contains("explanation-block") &&
    !meaningful[0].getAttribute("style")
  ) {
    const inner = document.createDocumentFragment();
    while (meaningful[0].firstChild) inner.appendChild(meaningful[0].firstChild);
    insertFragmentInlineAtRange(range, inner);
    return;
  }

  const hasAnyBlock = meaningful.some((n) => isTopLevelBlockElement(n));
  if (!hasAnyBlock) {
    insertFragmentInlineAtRange(range, frag);
    return;
  }

  // Locate direct block child in container
  let directBlock = range.startContainer;
  while (directBlock && directBlock !== container && directBlock.parentNode !== container) {
    directBlock = directBlock.parentNode;
  }

  let insertBeforeNode = null;
  let trailingBlock = null;

  if (directBlock === container) {
    insertBeforeNode = container.childNodes[range.startOffset] || null;
  } else if (directBlock && directBlock.parentNode === container) {
    if (directBlock.nodeType === 1 && BLOCK_TAGS.has(directBlock.tagName)) {
      const afterRange = document.createRange();
      afterRange.setStart(range.startContainer, range.startOffset);
      afterRange.setEnd(directBlock, directBlock.childNodes.length);
      const trailingFrag = afterRange.extractContents();

      const hasBefore = nodeHasMeaningfulContent(directBlock);
      const hasAfter = nodeHasMeaningfulContent(trailingFrag);

      if (!hasBefore && !hasAfter) {
        insertBeforeNode = directBlock.nextSibling;
        directBlock.remove();
      } else if (!hasBefore && hasAfter) {
        directBlock.innerHTML = "";
        directBlock.appendChild(trailingFrag);
        insertBeforeNode = directBlock;
      } else if (hasBefore && hasAfter) {
        trailingBlock = document.createElement(directBlock.tagName.toLowerCase());
        trailingBlock.appendChild(trailingFrag);
        directBlock.after(trailingBlock);
        insertBeforeNode = trailingBlock;
      } else {
        insertBeforeNode = directBlock.nextSibling;
      }
    } else if (directBlock.nodeType === 3) {
      if (range.startOffset === 0) {
        insertBeforeNode = directBlock;
      } else if (range.startOffset >= directBlock.nodeValue.length) {
        insertBeforeNode = directBlock.nextSibling;
      } else {
        insertBeforeNode = directBlock.splitText(range.startOffset);
      }
    } else {
      insertBeforeNode = directBlock.nextSibling;
    }
  }

  // Group any stray inline siblings inside frag into <div> blocks when inserting at block level
  const nodesToInsert = [];
  let inlineRun = [];
  const flushRun = () => {
    if (!inlineRun.length) return;
    if (inlineRun.some((n) => nodeHasMeaningfulContent(n))) {
      const div = document.createElement("div");
      inlineRun.forEach((n) => div.appendChild(n));
      nodesToInsert.push(div);
    }
    inlineRun = [];
  };

  for (const child of Array.from(frag.childNodes)) {
    if (isTopLevelBlockElement(child)) {
      flushRun();
      nodesToInsert.push(child);
    } else if (child.nodeType === 1 && child.tagName === "BR") {
      flushRun();
    } else {
      inlineRun.push(child);
    }
  }
  flushRun();

  let lastInserted = null;
  for (const node of nodesToInsert) {
    // Explanation blocks cannot nest inside .explanation-body -> hoist to bodyEl
    if (node.nodeType === 1 && node.classList.contains("explanation-block") && container !== bodyEl) {
      const outerExp = container.closest(".explanation-block");
      if (outerExp && outerExp.parentNode === bodyEl) {
        outerExp.after(node);
        lastInserted = node;
        continue;
      }
    }
    if (insertBeforeNode && insertBeforeNode.parentNode === container) {
      container.insertBefore(node, insertBeforeNode);
    } else {
      container.appendChild(node);
    }
    lastInserted = node;
  }

  if (lastInserted) {
    if (lastInserted.classList?.contains("checklist-item")) {
      placeCaretInside(lastInserted.querySelector(".checklist-text") || lastInserted, true);
    } else if (lastInserted.classList?.contains("explanation-block")) {
      placeCaretInside(lastInserted.querySelector(".explanation-body") || lastInserted, true);
    } else if (lastInserted.tagName === "UL" || lastInserted.tagName === "OL") {
      const allLi = lastInserted.querySelectorAll("li");
      placeCaretInside(allLi[allLi.length - 1] || lastInserted, true);
    } else if (lastInserted.tagName === "HR") {
      if (trailingBlock) {
        placeCaretInside(trailingBlock, false);
      } else {
        const nextLine = document.createElement("div");
        nextLine.innerHTML = "<br>";
        lastInserted.after(nextLine);
        placeCaretInside(nextLine, false);
      }
    } else {
      placeCaretInside(lastInserted, true);
    }
  }
}

/* ---------- Public Entry Point (Paste & Drop) ---------- */

export function insertSanitizedClipboard(bodyEl, { html = "", plainText = "", isEditMode = true } = {}) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;

  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;

  // 1. Explanation title label -> single-line plain text only
  const activeLabel = startEl?.closest?.(".explanation-label");
  if (activeLabel) {
    const cleanText = (plainText || "").replace(/\s+/g, " ");
    if (!range.collapsed) range.deleteContents();
    insertFragmentInlineAtRange(range, document.createTextNode(cleanText));
    return true;
  }

  // 2. Handle non-collapsed selection before pasting
  if (!range.collapsed) {
    if (isFullNoteSelected(range, bodyEl)) {
      bodyEl.innerHTML = "";
      const freshLine = document.createElement("div");
      freshLine.innerHTML = "<br>";
      bodyEl.appendChild(freshLine);
      placeCaretInside(freshLine, false);
    } else if (isRangeCrossingExplanationBoundary(range, bodyEl)) {
      return false;
    } else {
      range.deleteContents();
    }
  }

  const curRange = getSelectionRangeIn(bodyEl);
  if (!curRange) return false;

  const anchorEl =
    curRange.startContainer.nodeType === 3
      ? curRange.startContainer.parentElement
      : curRange.startContainer;

  // 3. Build sanitized fragment (prefer rich HTML, fallback to plain text)
  let frag = null;
  let isPlainSingleLine = false;

  if (html && html.trim()) {
    const cleaned = sanitizePastedHtmlToFragment(html, { isEditMode });
    if (nodeHasMeaningfulContent(cleaned)) {
      frag = cleaned;
    }
  }

  if (!frag) {
    if (!plainText) return false;
    const built = buildPlainTextFragment(plainText, true);
    frag = built.frag;
    isPlainSingleLine = !built.isMultiBlock;
  }

  // Respect sticky activeFormat when pasting single-line plain text
  if (isPlainSingleLine && hasAnyActiveFormat()) {
    ensureCaretMatchesActiveFormat(bodyEl);
  }

  const activeRange = getSelectionRangeIn(bodyEl);
  if (!activeRange) return false;

  // 4. Context-aware insertion
  const checklistRow = anchorEl?.closest?.(".checklist-item");
  const li = !checklistRow ? anchorEl?.closest?.("li") : null;
  const heading = !checklistRow && !li ? anchorEl?.closest?.("h1, h2") : null;

  if (checklistRow && bodyEl.contains(checklistRow)) {
    pasteIntoChecklistRow(checklistRow, activeRange, frag, bodyEl);
  } else if (li && bodyEl.contains(li)) {
    pasteIntoListItem(li, activeRange, frag, bodyEl);
  } else if (heading && bodyEl.contains(heading)) {
    pasteIntoHeading(heading, activeRange, frag, bodyEl);
  } else {
    const container = getEditingContainer(activeRange.startContainer, bodyEl);
    pasteIntoContainerBlocks(container, activeRange, frag, bodyEl);
  }

  // 5. Enforce strict document invariants while preserving exact caret
  normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
  return true;
}
