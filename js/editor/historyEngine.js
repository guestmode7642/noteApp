import {
  DEFAULT_FONT_SIZE,
  clampFontSize,
  isEmptyFormatAnchor,
  placeCaretInside,
  stripZeroWidthNodes
} from "./domModel.js";

const MAX_HISTORY = 100;

function isEditableTextNodeForHistory(node) {
  const parent = node.parentElement;
  if (!parent) return true;
  return !(
    parent.closest(".explanation-toggle-icon") ||
    parent.closest(".explanation-icon") ||
    parent.closest(".explanation-remove-btn")
  );
}

function getCleanBodyHtml(bodyEl) {
  const clone = bodyEl.cloneNode(true);
  clone.querySelectorAll("[data-nv-m], [data-nv-sel]").forEach((el) => el.remove());
  stripZeroWidthNodes(clone);
  return clone.innerHTML;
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

function captureCaretState(bodyEl, titleEl) {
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

  let node = range.startContainer;
  let offset = range.startOffset;

  if (node.nodeType === 3) {
    offset = node.nodeValue.slice(0, offset).replace(/\u200B/g, "").length;
  }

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

function restoreCaretState(bodyEl, titleEl, caret) {
  if (!caret) {
    placeCaretInside(bodyEl, true);
    return;
  }

  if (caret.target === "title" && titleEl) {
    titleEl.focus();
    const len = titleEl.value.length;
    const start = Math.min(caret.titleStart ?? len, len);
    const end = Math.min(caret.titleEnd ?? len, len);
    titleEl.setSelectionRange(start, end);
    return;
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
        // Fallback below
      }
    }
  }

  setCaretCharacterOffset(bodyEl, caret.textOffset);
}

export function createHistoryManager({
  getBodyEl,
  getTitleEl,
  getFontSize,
  onRestoreSnapshot,
  onButtonsChange
}) {
  let undoStack = [];
  let redoStack = [];
  let timer = null;
  let applying = false;
  let hasUnsnapshottedEdit = false;
  let lastInputKind = null;

  function notifyButtons() {
    onButtonsChange?.({
      canUndo: undoStack.length > 1 || hasUnsnapshottedEdit,
      canRedo: redoStack.length > 0
    });
  }

  function clear() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    undoStack = [];
    redoStack = [];
    hasUnsnapshottedEdit = false;
    lastInputKind = null;
    notifyButtons();
  }

  function reset() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const bodyEl = getBodyEl();
    const titleEl = getTitleEl();
    undoStack = bodyEl
      ? [
          {
            title: titleEl?.value ?? "",
            html: getCleanBodyHtml(bodyEl),
            caret: captureCaretState(bodyEl, titleEl),
            fontSize: clampFontSize(getFontSize?.() ?? DEFAULT_FONT_SIZE)
          }
        ]
      : [];
    redoStack = [];
    hasUnsnapshottedEdit = false;
    lastInputKind = null;
    notifyButtons();
  }

  function push() {
    const bodyEl = getBodyEl();
    if (applying || !bodyEl) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const titleEl = getTitleEl();
    const title = titleEl?.value ?? "";
    const html = getCleanBodyHtml(bodyEl);
    const caret = captureCaretState(bodyEl, titleEl);
    const fontSize = clampFontSize(getFontSize?.() ?? DEFAULT_FONT_SIZE);
    const top = undoStack[undoStack.length - 1];

    hasUnsnapshottedEdit = false;

    if (top && top.title === title && top.html === html && top.fontSize === fontSize) {
      top.caret = caret;
      notifyButtons();
      return;
    }

    undoStack.push({ title, html, caret, fontSize });
    if (undoStack.length > MAX_HISTORY) {
      undoStack.shift();
    }
    redoStack = [];
    notifyButtons();
  }

  function schedule(inputKind = null) {
    const bodyEl = getBodyEl();
    if (applying || !bodyEl) return;

    if (inputKind && lastInputKind && inputKind !== lastInputKind && hasUnsnapshottedEdit) {
      push();
    }
    if (inputKind) lastInputKind = inputKind;

    hasUnsnapshottedEdit = true;
    if (redoStack.length > 0) redoStack = [];
    notifyButtons();

    if (timer) clearTimeout(timer);
    timer = setTimeout(() => push(), 450);
  }

  function applySnap(snap) {
    const bodyEl = getBodyEl();
    const titleEl = getTitleEl();
    if (!bodyEl) return;

    applying = true;
    try {
      onRestoreSnapshot(snap);
      restoreCaretState(bodyEl, titleEl, snap.caret);
    } finally {
      applying = false;
    }

    hasUnsnapshottedEdit = false;
    lastInputKind = null;
    notifyButtons();
  }

  function undo() {
    const bodyEl = getBodyEl();
    const titleEl = getTitleEl();
    if (!bodyEl || undoStack.length === 0) return false;

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const currentTitle = titleEl?.value ?? "";
    const currentHtml = getCleanBodyHtml(bodyEl);
    const currentCaret = captureCaretState(bodyEl, titleEl);
    const currentSize = clampFontSize(getFontSize?.() ?? DEFAULT_FONT_SIZE);
    const top = undoStack[undoStack.length - 1];

    if (
      currentTitle !== top.title ||
      currentHtml !== top.html ||
      currentSize !== top.fontSize
    ) {
      redoStack.push({
        title: currentTitle,
        html: currentHtml,
        caret: currentCaret,
        fontSize: currentSize
      });
      applySnap(top);
      return true;
    }

    if (undoStack.length <= 1) {
      hasUnsnapshottedEdit = false;
      notifyButtons();
      return false;
    }

    const popped = undoStack.pop();
    redoStack.push({
      title: popped.title,
      html: popped.html,
      caret: currentCaret ?? popped.caret,
      fontSize: popped.fontSize
    });
    applySnap(undoStack[undoStack.length - 1]);
    return true;
  }

  function redo() {
    const bodyEl = getBodyEl();
    if (!bodyEl || redoStack.length === 0) return false;

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const next = redoStack.pop();
    undoStack.push(next);
    if (undoStack.length > MAX_HISTORY) {
      undoStack.shift();
    }
    applySnap(next);
    return true;
  }

  return {
    reset,
    clear,
    push,
    schedule,
    undo,
    redo,
    isApplying: () => applying,
    hasEntries: () => undoStack.length > 0
  };
}
