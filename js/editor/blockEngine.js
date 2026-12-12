import {
  BLOCK_TAGS,
  MAX_LIST_INDENT,
  MAX_CHECKLIST_INDENT,
  clampIndent,
  getEditingContainer,
  getSelectionRangeIn,
  isTopLevelBlockElement,
  isEmptyFormatAnchor,
  isEmptyShellNode,
  isMarkerNode,
  nodeHasMeaningfulContent,
  isListItemOwnContentEmpty,
  getListItemFirstNestedList,
  ensureEditableNotEmpty,
  placeCaretInside,
  placeCaretSafelyAtBlock,
  isCaretAtStartOf,
  isCaretAtEndOf,
  isFullNoteSelected,
  isRangeCrossingExplanationBoundary,
  isSelectionTouchingExplanationHeader,
  doesRangeOverlapNode,
  insertSelectionMarkers,
  restoreSelectionFromMarkers,
  createChecklistNode,
  createExplanationNode,
  toggleExplanationBlock,
  normalizeEditorDom,
  syncEmptyPlaceholders
} from "./domModel.js";

/* ---------- Selection Block Introspection ---------- */

export function getSelectedBlockUnits(bodyEl) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return { container: bodyEl, units: [], range: null };

  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const endEl =
    range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;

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
        const firstLi = child.querySelector("li");
        return {
          container,
          units: firstLi ? [{ type: "list-item", node: firstLi, list: firstLi.parentElement, isChecklist: false }] : [],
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

  // Non-collapsed range: collect all overlapping blocks & list items cleanly in document order
  const units = [];
  const children = Array.from(container.childNodes);
  let i = 0;

  function collectListItems(list) {
    for (const li of Array.from(list.children)) {
      if (li.tagName !== "LI") continue;
      // Check if own content (excluding nested lists) overlaps the selection
      const nestedLists = [];
      let ownOverlaps = false;
      for (const child of li.childNodes) {
        if (child.nodeType === 1 && (child.tagName === "UL" || child.tagName === "OL")) {
          nestedLists.push(child);
        } else if (doesRangeOverlapNode(range, child)) {
          ownOverlaps = true;
        }
      }
      if (!ownOverlaps && nestedLists.length === 0 && doesRangeOverlapNode(range, li)) {
        ownOverlaps = true;
      }
      if (ownOverlaps) {
        units.push({ type: "list-item", node: li, list, isChecklist: false });
      }
      nestedLists.forEach((nl) => collectListItems(nl));
    }
  }

  while (i < children.length) {
    const child = children[i];

    if (child.nodeType === 1 && (child.tagName === "HR" || child.classList.contains("explanation-block"))) {
      i++;
      continue;
    }

    if (child.nodeType === 1 && (child.tagName === "UL" || child.tagName === "OL")) {
      if (doesRangeOverlapNode(range, child)) {
        collectListItems(child);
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
    const hasMeaningful = runNodes.some((n) => nodeHasMeaningfulContent(n));

    if (overlapsRun && (hasMeaningful || trailingBr)) {
      units.push({ type: "inline-run", nodes: runNodes, trailingBr, isChecklist: false });
    }
  }

  return { container, units, range };
}

export function getSelectionBlockState(bodyEl) {
  const { units } = getSelectedBlockUnits(bodyEl);
  if (units.length === 0) {
    return { blockTag: "P", inUl: false, inOl: false, allChecklist: false };
  }

  const allChecklist = units.every((u) => u.isChecklist);
  const allUl = units.every((u) => u.type === "list-item" && u.list?.tagName === "UL");
  const allOl = units.every((u) => u.type === "list-item" && u.list?.tagName === "OL");
  const allH1 = units.every((u) => u.type === "block" && !u.isChecklist && u.node.tagName === "H1");
  const allH2 = units.every((u) => u.type === "block" && !u.isChecklist && u.node.tagName === "H2");

  let blockTag = "P";
  if (allH1) blockTag = "H1";
  else if (allH2) blockTag = "H2";
  else if (allChecklist || allUl || allOl) blockTag = "";

  return { blockTag, inUl: allUl, inOl: allOl, allChecklist };
}

/* ---------- Unified List Tree Rebuilder (Prevents Illegal Nesting & Orphaned <li>) ---------- */

function getTopListInContainer(li, container) {
  let top = li.parentElement;
  let cur = top;
  while (cur && cur !== container) {
    if (cur.tagName === "UL" || cur.tagName === "OL") {
      top = cur;
    }
    cur = cur.parentElement;
  }
  return top && top.parentNode === container ? top : null;
}

function flattenListTree(list, selectedSet, depth = 0, out = []) {
  const tag = list.tagName;
  for (const li of Array.from(list.children)) {
    if (li.tagName !== "LI") continue;
    const ownNodes = [];
    const nestedLists = [];
    for (const child of Array.from(li.childNodes)) {
      if (child.nodeType === 1 && (child.tagName === "UL" || child.tagName === "OL")) {
        nestedLists.push(child);
      } else {
        ownNodes.push(child);
      }
    }
    out.push({
      depth,
      listTag: tag,
      ownNodes,
      selected: selectedSet.has(li)
    });
    nestedLists.forEach((nl) => flattenListTree(nl, selectedSet, depth + 1, out));
  }
  return out;
}

function rebuildTopListWithTransform(topList, selectedSet, { onSelected, resultNodes }) {
  const flat = flattenListTree(topList, selectedSet);
  const frag = document.createDocumentFragment();
  const stack = []; // [{ listEl, listTag }]

  const resetStack = () => {
    stack.length = 0;
  };

  for (const entry of flat) {
    if (entry.selected) {
      resetStack();
      const built = onSelected(entry);
      if (built) {
        frag.appendChild(built);
        if (resultNodes) resultNodes.push(built);
      }
      continue;
    }

    const targetDepth = Math.min(entry.depth, stack.length);

    while (stack.length > targetDepth + 1) {
      stack.pop();
    }

    if (stack.length === targetDepth + 1 && stack[targetDepth].listTag !== entry.listTag) {
      if (targetDepth === 0) {
        resetStack();
      } else {
        stack.pop();
      }
    }

    while (stack.length <= targetDepth) {
      const newList = document.createElement(entry.listTag.toLowerCase());
      if (stack.length === 0) {
        frag.appendChild(newList);
      } else {
        const parentList = stack[stack.length - 1].listEl;
        let hostLi = parentList.lastElementChild;
        if (!hostLi || hostLi.tagName !== "LI") {
          hostLi = document.createElement("li");
          hostLi.innerHTML = "<br>";
          parentList.appendChild(hostLi);
        }
        hostLi.appendChild(newList);
      }
      stack.push({ listEl: newList, listTag: entry.listTag });
    }

    const li = document.createElement("li");
    entry.ownNodes.forEach((n) => li.appendChild(n));
    ensureEditableNotEmpty(li);
    stack[targetDepth].listEl.appendChild(li);
  }

  topList.replaceWith(frag);
}

function getInlineNodesFromUnit(unit) {
  if (unit.type === "block") {
    const source = unit.isChecklist ? unit.node.querySelector(".checklist-text") || unit.node : unit.node;
    return Array.from(source.childNodes);
  }
  if (unit.type === "inline-run") {
    return unit.nodes;
  }
  return [];
}

function createElementFromNodes(tagName, nodes) {
  const el = document.createElement(tagName.toLowerCase());
  nodes.forEach((n) => el.appendChild(n));
  ensureEditableNotEmpty(el);
  return el;
}

function createChecklistFromNodes(nodes, indent = 0) {
  const row = createChecklistNode("", false, "", indent);
  const textEl = row.querySelector(".checklist-text");
  textEl.innerHTML = "";
  nodes.forEach((n) => textEl.appendChild(n));
  ensureEditableNotEmpty(textEl);
  return row;
}

function mergeAdjacentListsInContainer(container) {
  let cur = container.firstElementChild;
  while (cur) {
    const next = cur.nextElementSibling;
    if (
      next &&
      (cur.tagName === "UL" || cur.tagName === "OL") &&
      cur.tagName === next.tagName &&
      !next.hasAttribute("start")
    ) {
      while (next.firstChild) cur.appendChild(next.firstChild);
      next.remove();
      continue;
    }
    cur = next;
  }
}

function restoreRangeFallback(resultNodes, wasCollapsed) {
  if (!resultNodes || resultNodes.length === 0) return;
  const getTarget = (node) => {
    if (node.classList?.contains("checklist-item")) {
      return node.querySelector(".checklist-text") || node;
    }
    return node;
  };
  if (wasCollapsed) {
    const target = getTarget(resultNodes[0]);
    placeCaretInside(target, nodeHasMeaningfulContent(target));
  } else {
    const first = getTarget(resultNodes[0]);
    const last = getTarget(resultNodes[resultNodes.length - 1]);
    const r = document.createRange();
    r.setStart(first, 0);
    r.setEnd(last, last.childNodes.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }
}

/* ---------- Block Conversions (Zero execCommand) ---------- */

export function setHeadingAtSelection(bodyEl, requestedTag, isEditMode = true) {
  if (isSelectionTouchingExplanationHeader(bodyEl)) return false;

  const { container, units, range } = getSelectedBlockUnits(bodyEl);
  const wasCollapsed = !range || range.collapsed;

  if (units.length === 0) {
    const tag = requestedTag === "H1" || requestedTag === "H2" ? requestedTag.toLowerCase() : "div";
    const el = document.createElement(tag);
    el.innerHTML = "<br>";
    container.appendChild(el);
    placeCaretInside(el, false);
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    return true;
  }

  const allAlreadyRequested =
    (requestedTag === "H1" || requestedTag === "H2") &&
    units.every((u) => u.type === "block" && !u.isChecklist && u.node.tagName === requestedTag);
  const targetTag = requestedTag === "P" || allAlreadyRequested ? "DIV" : requestedTag;

  const marked = insertSelectionMarkers(bodyEl);
  const resultNodes = [];
  const processedTopLists = new Set();
  const selectedLiSet = new Set(units.filter((u) => u.type === "list-item").map((u) => u.node));

  for (const unit of units) {
    if (unit.type === "list-item") {
      const topList = getTopListInContainer(unit.node, container);
      if (!topList || processedTopLists.has(topList)) continue;
      processedTopLists.add(topList);

      rebuildTopListWithTransform(topList, selectedLiSet, {
        resultNodes,
        onSelected: (entry) => createElementFromNodes(targetTag, entry.ownNodes)
      });
    } else if (unit.type === "block") {
      if (!unit.isChecklist && unit.node.tagName === targetTag) {
        resultNodes.push(unit.node);
        continue;
      }
      const nextEl = createElementFromNodes(targetTag, getInlineNodesFromUnit(unit));
      unit.node.replaceWith(nextEl);
      resultNodes.push(nextEl);
    } else if (unit.type === "inline-run") {
      const anchor = unit.nodes[0] || unit.trailingBr;
      const nextEl = createElementFromNodes(targetTag, unit.nodes);
      if (anchor) anchor.before(nextEl);
      else container.appendChild(nextEl);
      if (unit.trailingBr) unit.trailingBr.remove();
      resultNodes.push(nextEl);
    }
  }

  normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
  if (!marked || !restoreSelectionFromMarkers(bodyEl)) {
    restoreRangeFallback(resultNodes, wasCollapsed);
  }
  return true;
}

export function toggleListAtSelection(bodyEl, listTag, isEditMode = true) {
  if (isSelectionTouchingExplanationHeader(bodyEl)) return false;

  const targetListTag = listTag === "OL" ? "OL" : "UL";
  const { container, units, range } = getSelectedBlockUnits(bodyEl);
  const wasCollapsed = !range || range.collapsed;

  if (units.length === 0) {
    const list = document.createElement(targetListTag.toLowerCase());
    const li = document.createElement("li");
    li.innerHTML = "<br>";
    list.appendChild(li);
    container.appendChild(list);
    placeCaretInside(li, false);
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    return true;
  }

  const allSameList = units.every(
    (u) => u.type === "list-item" && u.list?.tagName === targetListTag
  );

  const marked = insertSelectionMarkers(bodyEl);
  const resultNodes = [];
  const processedTopLists = new Set();
  const selectedLiSet = new Set(units.filter((u) => u.type === "list-item").map((u) => u.node));

  if (allSameList) {
    // Toggle list OFF -> convert selected <li>s cleanly to <div>
    for (const unit of units) {
      const topList = getTopListInContainer(unit.node, container);
      if (!topList || processedTopLists.has(topList)) continue;
      processedTopLists.add(topList);

      rebuildTopListWithTransform(topList, selectedLiSet, {
        resultNodes,
        onSelected: (entry) => createElementFromNodes("DIV", entry.ownNodes)
      });
    }
  } else {
    // Convert all selected units into targetListTag
    for (const unit of units) {
      if (unit.type === "list-item") {
        const topList = getTopListInContainer(unit.node, container);
        if (!topList || processedTopLists.has(topList)) continue;
        processedTopLists.add(topList);

        // Rebuild preserving nested structure while flipping selected items to targetListTag
        const flat = flattenListTree(topList, selectedLiSet);
        const frag = document.createDocumentFragment();
        const stack = [];

        for (const entry of flat) {
          const desiredTag = entry.selected ? targetListTag : entry.listTag;
          const targetDepth = Math.min(entry.depth, stack.length);

          while (stack.length > targetDepth + 1) stack.pop();
          if (stack.length === targetDepth + 1 && stack[targetDepth].listTag !== desiredTag) {
            if (targetDepth === 0) stack.length = 0;
            else stack.pop();
          }

          while (stack.length <= targetDepth) {
            const newList = document.createElement(desiredTag.toLowerCase());
            if (stack.length === 0) {
              frag.appendChild(newList);
            } else {
              const parentList = stack[stack.length - 1].listEl;
              let hostLi = parentList.lastElementChild;
              if (!hostLi || hostLi.tagName !== "LI") {
                hostLi = document.createElement("li");
                hostLi.innerHTML = "<br>";
                parentList.appendChild(hostLi);
              }
              hostLi.appendChild(newList);
            }
            stack.push({ listEl: newList, listTag: desiredTag });
          }

          const li = document.createElement("li");
          entry.ownNodes.forEach((n) => li.appendChild(n));
          ensureEditableNotEmpty(li);
          stack[targetDepth].listEl.appendChild(li);
          if (entry.selected) resultNodes.push(li);
        }

        topList.replaceWith(frag);
      } else if (unit.type === "block") {
        const indent = unit.isChecklist
          ? clampIndent(unit.node.getAttribute("data-indent"), MAX_LIST_INDENT)
          : 0;
        const list = document.createElement(targetListTag.toLowerCase());
        const li = createElementFromNodes("LI", getInlineNodesFromUnit(unit));
        list.appendChild(li);
        unit.node.replaceWith(list);

        // If converting an indented checklist right after a list, nest it if possible
        if (indent > 0) {
          let curList = list;
          let remaining = indent;
          while (remaining > 0 && curList.previousElementSibling?.tagName === targetListTag) {
            const prevList = curList.previousElementSibling;
            const hostLi = prevList.lastElementChild;
            if (!hostLi || hostLi.tagName !== "LI") break;
            hostLi.appendChild(curList);
            remaining--;
            break;
          }
        }
        resultNodes.push(li);
      } else if (unit.type === "inline-run") {
        const anchor = unit.nodes[0] || unit.trailingBr;
        const list = document.createElement(targetListTag.toLowerCase());
        const li = createElementFromNodes("LI", unit.nodes);
        list.appendChild(li);
        if (anchor) anchor.before(list);
        else container.appendChild(list);
        if (unit.trailingBr) unit.trailingBr.remove();
        resultNodes.push(li);
      }
    }

    mergeAdjacentListsInContainer(container);
  }

  normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
  if (!marked || !restoreSelectionFromMarkers(bodyEl)) {
    restoreRangeFallback(resultNodes, wasCollapsed);
  }
  return true;
}

export function toggleChecklistAtSelection(bodyEl, isEditMode = true) {
  if (isSelectionTouchingExplanationHeader(bodyEl)) return false;

  const { container, units, range } = getSelectedBlockUnits(bodyEl);
  const wasCollapsed = !range || range.collapsed;

  if (units.length === 0) {
    const row = createChecklistNode("", false);
    container.appendChild(row);
    placeCaretInside(row.querySelector(".checklist-text"), false);
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    return true;
  }

  const allAreChecklists = units.every((u) => u.isChecklist);
  const marked = insertSelectionMarkers(bodyEl);
  const resultNodes = [];

  if (allAreChecklists) {
    for (const unit of units) {
      const div = createElementFromNodes("DIV", getInlineNodesFromUnit(unit));
      unit.node.replaceWith(div);
      resultNodes.push(div);
    }
  } else {
    const processedTopLists = new Set();
    const selectedLiSet = new Set(units.filter((u) => u.type === "list-item").map((u) => u.node));

    for (const unit of units) {
      if (unit.type === "list-item") {
        const topList = getTopListInContainer(unit.node, container);
        if (!topList || processedTopLists.has(topList)) continue;
        processedTopLists.add(topList);

        rebuildTopListWithTransform(topList, selectedLiSet, {
          resultNodes,
          onSelected: (entry) =>
            createChecklistFromNodes(
              entry.ownNodes,
              clampIndent(entry.depth, MAX_CHECKLIST_INDENT)
            )
        });
      } else if (unit.type === "block") {
        if (unit.isChecklist) {
          resultNodes.push(unit.node);
        } else {
          const row = createChecklistFromNodes(getInlineNodesFromUnit(unit), 0);
          unit.node.replaceWith(row);
          resultNodes.push(row);
        }
      } else if (unit.type === "inline-run") {
        const anchor = unit.nodes[0] || unit.trailingBr;
        const row = createChecklistFromNodes(unit.nodes, 0);
        if (anchor) anchor.before(row);
        else container.appendChild(row);
        if (unit.trailingBr) unit.trailingBr.remove();
        resultNodes.push(row);
      }
    }
  }

  normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
  if (!marked || !restoreSelectionFromMarkers(bodyEl)) {
    restoreRangeFallback(resultNodes, wasCollapsed);
  }
  return true;
}

/* ---------- List & Checklist Indentation (Tab / Shift+Tab) ---------- */

function getListDepth(li, container) {
  let depth = 0;
  let cur = li.parentElement;
  while (cur && cur !== container) {
    if (cur.tagName === "UL" || cur.tagName === "OL") depth++;
    cur = cur.parentElement;
  }
  return Math.max(0, depth - 1);
}

function indentListItem(li, container) {
  const parentList = li.parentElement;
  if (!parentList || (parentList.tagName !== "UL" && parentList.tagName !== "OL")) return false;
  if (getListDepth(li, container) >= MAX_LIST_INDENT) return false;

  const prevLi = li.previousElementSibling;
  if (!prevLi || prevLi.tagName !== "LI") return false;

  let targetSubList = null;
  const lastChild = prevLi.lastElementChild;
  if (lastChild && (lastChild.tagName === "UL" || lastChild.tagName === "OL")) {
    targetSubList = lastChild;
  } else {
    targetSubList = document.createElement(parentList.tagName.toLowerCase());
    prevLi.appendChild(targetSubList);
  }
  targetSubList.appendChild(li);
  return true;
}

function outdentListItem(li, container) {
  const parentList = li.parentElement;
  if (!parentList || (parentList.tagName !== "UL" && parentList.tagName !== "OL")) return false;

  const parentLi = parentList.parentElement;
  if (parentLi && parentLi.tagName === "LI") {
    const trailing = [];
    let sib = li.nextElementSibling;
    while (sib) {
      const next = sib.nextElementSibling;
      if (sib.tagName === "LI") trailing.push(sib);
      sib = next;
    }

    if (trailing.length > 0) {
      let childSub = getListItemFirstNestedList(li);
      if (!childSub) {
        childSub = document.createElement(parentList.tagName.toLowerCase());
        li.appendChild(childSub);
      }
      trailing.forEach((t) => childSub.appendChild(t));
    }

    parentLi.after(li);
    if (!parentList.querySelector(":scope > li")) {
      parentList.remove();
    }
    return true;
  }

  // Already at top-level list -> unwrap out of list into a normal <div>
  const topList = getTopListInContainer(li, container);
  if (!topList) return false;
  rebuildTopListWithTransform(topList, new Set([li]), {
    onSelected: (entry) => createElementFromNodes("DIV", entry.ownNodes)
  });
  return true;
}

export function handleTabAction(e, bodyEl, isEditMode = true) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;

  // Always trap Tab inside the editor so focus never jumps to toolbar/header buttons
  e.preventDefault();

  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;

  // Inside explanation label -> Tab moves cleanly into explanation body
  const activeLabel = startEl?.closest?.(".explanation-label");
  if (activeLabel) {
    if (!e.shiftKey) {
      const expBlock = activeLabel.closest(".explanation-block");
      if (expBlock) {
        toggleExplanationBlock(expBlock, false);
        const expBody = expBlock.querySelector(".explanation-body");
        if (expBody) placeCaretInside(expBody, false);
      }
    }
    return false;
  }

  const { container, units } = getSelectedBlockUnits(bodyEl);
  const checklistUnits = units.filter((u) => u.isChecklist);
  const listUnits = units.filter((u) => u.type === "list-item");

  if (checklistUnits.length > 0 && checklistUnits.length === units.length) {
    let changed = false;
    checklistUnits.forEach((u) => {
      const cur = clampIndent(u.node.getAttribute("data-indent"), MAX_CHECKLIST_INDENT);
      const next = clampIndent(cur + (e.shiftKey ? -1 : 1), MAX_CHECKLIST_INDENT);
      if (next !== cur) {
        if (next > 0) u.node.setAttribute("data-indent", String(next));
        else u.node.removeAttribute("data-indent");
        changed = true;
      }
    });
    return changed;
  }

  if (listUnits.length > 0 && listUnits.length === units.length) {
    const marked = insertSelectionMarkers(bodyEl);
    let changed = false;
    const ordered = e.shiftKey ? [...listUnits].reverse() : listUnits;
    for (const u of ordered) {
      if (!u.node.isConnected) continue;
      const didChange = e.shiftKey
        ? outdentListItem(u.node, container)
        : indentListItem(u.node, container);
      if (didChange) changed = true;
    }
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
    if (marked) restoreSelectionFromMarkers(bodyEl);
    return changed;
  }

  // Plain paragraph / heading: insert or strip 4 non-breaking spaces
  if (e.shiftKey) {
    if (range.collapsed && range.startContainer.nodeType === 3) {
      const tn = range.startContainer;
      const before = tn.nodeValue.slice(0, range.startOffset);
      const match = before.match(/[\u00A0 ]{1,4}$/);
      if (match) {
        const removeLen = match[0].length;
        const newPos = range.startOffset - removeLen;
        tn.nodeValue = before.slice(0, newPos) + tn.nodeValue.slice(range.startOffset);
        const r = document.createRange();
        r.setStart(tn, newPos);
        r.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        return true;
      }
    }
    return false;
  }

  if (!range.collapsed) {
    if (isRangeCrossingExplanationBoundary(range, bodyEl)) return false;
    range.deleteContents();
  }
  const spaces = document.createTextNode("\u00A0\u00A0\u00A0\u00A0");
  range.insertNode(spaces);
  const nextR = document.createRange();
  nextR.setStartAfter(spaces);
  nextR.collapse(true);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(nextR);
  return true;
}

/* ---------- Dividers & Collapsible Explanations ---------- */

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
      const firstLi = next.querySelector("li");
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

export function insertDividerAtCursor(bodyEl, isEditMode = true) {
  if (isSelectionTouchingExplanationHeader(bodyEl)) return false;

  const hr = document.createElement("hr");
  const finish = () => {
    placeCaretAfterDivider(hr);
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    return true;
  };

  const range = getSelectionRangeIn(bodyEl);
  if (!range) {
    bodyEl.append(hr);
    return finish();
  }

  const workRange = range.cloneRange();
  if (!workRange.collapsed) workRange.collapse(false);

  const startEl =
    workRange.startContainer.nodeType === 3
      ? workRange.startContainer.parentElement
      : workRange.startContainer;

  const container = getEditingContainer(workRange.startContainer, bodyEl);

  const expBlock = container === bodyEl ? startEl?.closest(".explanation-block") : null;
  if (expBlock && expBlock.parentNode === bodyEl) {
    expBlock.after(hr);
    return finish();
  }

  const checklistRow = startEl?.closest(".checklist-item");
  if (checklistRow && checklistRow.parentNode === container) {
    const textEl = checklistRow.querySelector(".checklist-text");
    const indent = clampIndent(checklistRow.getAttribute("data-indent"), MAX_CHECKLIST_INDENT);
    if (textEl && textEl.contains(workRange.startContainer)) {
      const afterRange = document.createRange();
      afterRange.setStart(workRange.startContainer, workRange.startOffset);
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
        const newRow = createChecklistNode("", false, holder.innerHTML, indent);
        checklistRow.after(hr, newRow);
      } else {
        if (!hasBefore) textEl.innerHTML = "<br>";
        checklistRow.after(hr);
      }
    } else {
      checklistRow.after(hr);
    }
    return finish();
  }

  const li = startEl?.closest("li");
  if (li && container.contains(li)) {
    const topList = getTopListInContainer(li, container);
    if (topList) {
      let topLi = li;
      while (topLi.parentElement && topLi.parentElement !== topList) {
        topLi = topLi.parentElement;
      }

      if (topLi === li) {
        const nested = getListItemFirstNestedList(li);
        const afterRange = document.createRange();
        afterRange.setStart(workRange.startContainer, workRange.startOffset);
        if (nested) afterRange.setEndBefore(nested);
        else afterRange.setEnd(li, li.childNodes.length);
        const afterFrag = afterRange.extractContents();

        trimEdgeForDivider(li, "end");
        trimEdgeForDivider(afterFrag, "start");

        const hasBefore = !isListItemOwnContentEmpty(li);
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
          if (nested) li.insertBefore(afterFrag, nested);
          else li.appendChild(afterFrag);
          if (!li.previousElementSibling) {
            topList.before(hr);
          } else {
            const splitList = document.createElement(topList.tagName.toLowerCase());
            if (topList.tagName === "OL") {
              splitList.setAttribute("start", String(getOrderedListStartForIndex(topList, precedingCount)));
            }
            splitList.appendChild(li);
            trailingItems.forEach((item) => splitList.appendChild(item));
            topList.after(hr, splitList);
          }
        } else if (hasBefore && hasAfter) {
          const newLi = document.createElement("li");
          newLi.appendChild(afterFrag);
          const splitList = document.createElement(topList.tagName.toLowerCase());
          if (topList.tagName === "OL") {
            splitList.setAttribute("start", String(getOrderedListStartForIndex(topList, precedingCount + 1)));
          }
          splitList.appendChild(newLi);
          trailingItems.forEach((item) => splitList.appendChild(item));
          topList.after(hr, splitList);
        } else {
          ensureEditableNotEmpty(li);
          if (trailingItems.length > 0) {
            const splitList = document.createElement(topList.tagName.toLowerCase());
            if (topList.tagName === "OL") {
              splitList.setAttribute("start", String(getOrderedListStartForIndex(topList, precedingCount + 1)));
            }
            trailingItems.forEach((item) => splitList.appendChild(item));
            topList.after(hr, splitList);
          } else {
            topList.after(hr);
          }
        }
      } else {
        // Inside a nested list: place divider right after the parent top-level list item
        let precedingCount = 0;
        let prevSib = topLi.previousElementSibling;
        while (prevSib) {
          if (prevSib.tagName === "LI") precedingCount++;
          prevSib = prevSib.previousElementSibling;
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
            splitList.setAttribute("start", String(getOrderedListStartForIndex(topList, precedingCount + 1)));
          }
          trailingItems.forEach((item) => splitList.appendChild(item));
          topList.after(hr, splitList);
        } else {
          topList.after(hr);
        }
      }
      return finish();
    }
  }

  if (workRange.startContainer === container) {
    const refNode = container.childNodes[workRange.startOffset] || null;
    if (refNode) container.insertBefore(hr, refNode);
    else container.appendChild(hr);
    return finish();
  }

  let direct = workRange.startContainer;
  while (direct && direct.parentNode !== container) {
    direct = direct.parentNode;
  }
  if (!direct || direct.parentNode !== container) {
    container.appendChild(hr);
    return finish();
  }

  if (direct.nodeType === 1 && BLOCK_TAGS.has(direct.tagName)) {
    const afterRange = document.createRange();
    afterRange.setStart(workRange.startContainer, workRange.startOffset);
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
      const afterBlock = document.createElement(direct.tagName.toLowerCase());
      afterBlock.appendChild(afterFrag);
      direct.after(hr, afterBlock);
    } else {
      direct.after(hr);
    }
    return finish();
  }

  if (direct.nodeType === 3) {
    let insertBeforeNode = null;
    if (workRange.startOffset === 0) insertBeforeNode = direct;
    else if (workRange.startOffset >= direct.nodeValue.length) insertBeforeNode = direct.nextSibling;
    else insertBeforeNode = direct.splitText(workRange.startOffset);

    if (insertBeforeNode) container.insertBefore(hr, insertBeforeNode);
    else container.appendChild(hr);
  } else if (direct.nodeType === 1 && direct.tagName === "BR") {
    direct.replaceWith(hr);
  } else {
    direct.after(hr);
  }

  return finish();
}

export function insertExplanationAtCursor(bodyEl, isEditMode = true) {
  if (isSelectionTouchingExplanationHeader(bodyEl)) return false;

  const block = createExplanationNode("", false, "Explanation", isEditMode);
  const nextLine = document.createElement("div");
  nextLine.innerHTML = "<br>";

  const finish = () => {
    placeCaretInside(block.querySelector(".explanation-body"), false);
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    return true;
  };

  const range = getSelectionRangeIn(bodyEl);
  if (!range) {
    bodyEl.append(block, nextLine);
    return finish();
  }

  const workRange = range.cloneRange();
  if (!workRange.collapsed) workRange.collapse(false);

  const rawNode = workRange.startContainer;
  const el = rawNode.nodeType === 3 ? rawNode.parentElement : rawNode;

  const existingExp = el?.closest(".explanation-block");
  if (existingExp && existingExp.parentNode === bodyEl) {
    existingExp.after(block, nextLine);
    return finish();
  }

  const li = el?.closest("li");
  if (li && bodyEl.contains(li)) {
    const topList = getTopListInContainer(li, bodyEl);
    if (topList) {
      let topLi = li;
      while (topLi.parentElement && topLi.parentElement !== topList) {
        topLi = topLi.parentElement;
      }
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
      return finish();
    }
  }

  let anchorBlock = rawNode;
  while (anchorBlock && anchorBlock.parentNode !== bodyEl) {
    anchorBlock = anchorBlock.parentNode;
  }

  if (anchorBlock && anchorBlock.parentNode === bodyEl) {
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
      const nextBr = findNextBrAfterCaret(anchorBlock, workRange);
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
          return finish();
        }
      }
    }

    if (anchorBlock.nextSibling) anchorBlock.after(block);
    else anchorBlock.after(block, nextLine);
  } else {
    bodyEl.append(block, nextLine);
  }

  return finish();
}

/* ---------- Keyboard Actions: Enter, Backspace, Delete, Markdown Shortcuts ---------- */

export function handleEnterAction(
  e,
  bodyEl,
  { isShift = false, isEditMode = true, onBeforeMutate, onAfterMutate } = {}
) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;

  const sel = window.getSelection();
  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;

  // 1. Explanation title label -> commit label & jump into explanation body
  const activeLabel = startEl?.closest?.(".explanation-label");
  if (activeLabel) {
    e.preventDefault();
    onBeforeMutate?.();
    const cleaned = (activeLabel.textContent || "").replace(/\u200B/g, "").replace(/\s+/g, " ").trim();
    activeLabel.textContent = cleaned || "Explanation";
    const expBlock = activeLabel.closest(".explanation-block");
    if (expBlock) {
      toggleExplanationBlock(expBlock, false);
      const expBody = expBlock.querySelector(".explanation-body");
      if (expBody) placeCaretInside(expBody, false);
    }
    onAfterMutate?.();
    return true;
  }

  // Block Enter over partial cross-explanation selection
  if (!range.collapsed) {
    if (isFullNoteSelected(range, bodyEl)) {
      e.preventDefault();
      onBeforeMutate?.();
      bodyEl.innerHTML = "";
      const line = document.createElement("div");
      line.innerHTML = "<br>";
      bodyEl.appendChild(line);
      placeCaretInside(line, false);
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.();
      return true;
    }
    if (isRangeCrossingExplanationBoundary(range, bodyEl)) {
      e.preventDefault();
      return true;
    }
  }

  // 2. Shift+Enter -> clean soft line break inside current block
  if (isShift) {
    e.preventDefault();
    onBeforeMutate?.();
    if (!range.collapsed) range.deleteContents();
    const br = document.createElement("br");
    range.insertNode(br);
    const nextRange = document.createRange();
    nextRange.setStartAfter(br);
    nextRange.collapse(true);
    // If <br> is at the very end of a block, add a second <br> so the caret visibly advances
    const parentBlock = br.parentElement;
    if (parentBlock && isCaretAtEndOf(nextRange, parentBlock)) {
      const filler = document.createElement("br");
      br.after(filler);
    }
    sel.removeAllRanges();
    sel.addRange(nextRange);
    syncEmptyPlaceholders(bodyEl);
    onAfterMutate?.();
    return true;
  }

  // 3. "---" + Enter shortcut -> insert horizontal divider
  if (range.collapsed && !startEl?.closest("li, .checklist-item, h1, h2")) {
    const container = getEditingContainer(range.startContainer, bodyEl);
    let direct = range.startContainer;
    while (direct && direct.parentNode !== container) direct = direct.parentNode;
    if (
      direct &&
      direct.parentNode === container &&
      (direct.nodeType === 3 || direct.tagName === "DIV" || direct.tagName === "P") &&
      (direct.textContent || "").replace(/\u200B/g, "").trim() === "---"
    ) {
      e.preventDefault();
      onBeforeMutate?.();
      const hr = document.createElement("hr");
      direct.replaceWith(hr);
      placeCaretAfterDivider(hr);
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.();
      return true;
    }
  }

  // 4. Checklist item (runs BEFORE expBody so checklists inside Explanations work!)
  const checklistRow = startEl?.closest(".checklist-item");
  if (checklistRow && bodyEl.contains(checklistRow)) {
    const textEl = checklistRow.querySelector(".checklist-text");
    e.preventDefault();
    onBeforeMutate?.();

    const indent = clampIndent(checklistRow.getAttribute("data-indent"), MAX_CHECKLIST_INDENT);

    if (!textEl || !nodeHasMeaningfulContent(textEl)) {
      if (indent > 0) {
        if (indent - 1 > 0) checklistRow.setAttribute("data-indent", String(indent - 1));
        else checklistRow.removeAttribute("data-indent");
        placeCaretInside(textEl || checklistRow, false);
      } else {
        const normalLine = document.createElement("div");
        normalLine.innerHTML = "<br>";
        checklistRow.replaceWith(normalLine);
        placeCaretInside(normalLine, false);
      }
    } else {
      if (!range.collapsed) range.deleteContents();
      const curR = getSelectionRangeIn(bodyEl) || range;
      const afterRange = document.createRange();
      afterRange.setStart(curR.startContainer, curR.startOffset);
      afterRange.setEnd(textEl, textEl.childNodes.length);
      const afterFrag = afterRange.extractContents();
      ensureEditableNotEmpty(textEl);

      const holder = document.createElement("div");
      holder.appendChild(afterFrag);
      const nextRow = createChecklistNode("", false, holder.innerHTML, indent);
      checklistRow.after(nextRow);
      placeCaretInside(nextRow.querySelector(".checklist-text"), false);
    }

    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    onAfterMutate?.({ carryFormat: true });
    return true;
  }

  // 5. Bullet / Numbered list item (handled cleanly without browser execCommand quirks)
  const li = startEl?.closest("li");
  if (li && bodyEl.contains(li)) {
    const container = getEditingContainer(li, bodyEl);
    e.preventDefault();
    onBeforeMutate?.();

    if (!range.collapsed) range.deleteContents();

    if (isListItemOwnContentEmpty(li)) {
      const parentList = li.parentElement;
      const parentLi = parentList?.parentElement;
      if (parentLi && parentLi.tagName === "LI") {
        // Outdent empty nested <li> up one level
        const marked = insertSelectionMarkers(bodyEl);
        outdentListItem(li, container);
        normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
        if (!marked || !restoreSelectionFromMarkers(bodyEl)) {
          placeCaretInside(li, false);
        }
      } else {
        // Exit top-level list into a clean <div>
        const topList = getTopListInContainer(li, container);
        let newLine = null;
        if (topList) {
          rebuildTopListWithTransform(topList, new Set([li]), {
            onSelected: () => {
              newLine = document.createElement("div");
              newLine.innerHTML = "<br>";
              return newLine;
            }
          });
        }
        normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
        if (newLine) placeCaretInside(newLine, false);
      }
    } else {
      const curR = getSelectionRangeIn(bodyEl) || range;
      const nested = getListItemFirstNestedList(li);
      const afterRange = document.createRange();
      afterRange.setStart(curR.startContainer, curR.startOffset);
      if (nested) afterRange.setEndBefore(nested);
      else afterRange.setEnd(li, li.childNodes.length);
      const afterFrag = afterRange.extractContents();

      ensureEditableNotEmpty(li);
      const newLi = document.createElement("li");
      newLi.appendChild(afterFrag);
      ensureEditableNotEmpty(newLi);
      li.after(newLi);
      placeCaretInside(newLi, false);
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    }

    onAfterMutate?.({ carryFormat: true });
    return true;
  }

  // 6. Heading H1/H2 -> Enter at end drops cleanly to normal <div> (Apple Notes behaviour)
  const heading = startEl?.closest("h1, h2");
  if (heading && bodyEl.contains(heading)) {
    e.preventDefault();
    onBeforeMutate?.();
    if (!range.collapsed) range.deleteContents();
    const curR = getSelectionRangeIn(bodyEl) || range;

    if (!nodeHasMeaningfulContent(heading)) {
      const div = document.createElement("div");
      div.innerHTML = "<br>";
      heading.replaceWith(div);
      placeCaretInside(div, false);
    } else if (isCaretAtEndOf(curR, heading)) {
      const div = document.createElement("div");
      div.innerHTML = "<br>";
      heading.after(div);
      placeCaretInside(div, false);
    } else {
      const afterRange = document.createRange();
      afterRange.setStart(curR.startContainer, curR.startOffset);
      afterRange.setEnd(heading, heading.childNodes.length);
      const afterFrag = afterRange.extractContents();
      ensureEditableNotEmpty(heading);
      const nextBlock = document.createElement(heading.tagName.toLowerCase());
      nextBlock.appendChild(afterFrag);
      ensureEditableNotEmpty(nextBlock);
      heading.after(nextBlock);
      placeCaretInside(nextBlock, false);
    }

    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    onAfterMutate?.({ carryFormat: true });
    return true;
  }

  // 7. Explanation body -> double Enter on trailing empty line exits cleanly below the block
  const expBody = startEl?.closest(".explanation-body");
  if (expBody && bodyEl.contains(expBody)) {
    const expBlock = expBody.closest(".explanation-block");
    let line = range.startContainer;
    while (line && line.parentNode !== expBody) line = line.parentNode;

    const isEmptyLastLine =
      line &&
      line.nodeType === 1 &&
      line.parentNode === expBody &&
      line === expBody.lastElementChild &&
      !line.classList.contains("checklist-item") &&
      line.tagName !== "HR" &&
      !nodeHasMeaningfulContent(line);

    let hasContentBefore = false;
    if (isEmptyLastLine) {
      let prev = line.previousSibling;
      while (prev) {
        if (nodeHasMeaningfulContent(prev)) {
          hasContentBefore = true;
          break;
        }
        prev = prev.previousSibling;
      }
    }

    if (isEmptyLastLine && hasContentBefore) {
      e.preventDefault();
      onBeforeMutate?.();
      line.remove();
      let afterLine = expBlock?.nextElementSibling;
      if (!afterLine || nodeHasMeaningfulContent(afterLine) || afterLine.tagName === "HR" || afterLine.classList.contains("explanation-block")) {
        afterLine = document.createElement("div");
        afterLine.innerHTML = "<br>";
        expBlock?.after(afterLine);
      }
      placeCaretInside(afterLine, false);
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.({ carryFormat: true });
      return true;
    }
  }

  // 8. Normal paragraph Enter: let browser split, commit history boundary & carry sticky format
  onBeforeMutate?.();
  onAfterMutate?.({ deferFormat: true });
  return false;
}

export function handleBackspaceAction(
  e,
  bodyEl,
  { isEditMode = true, onBeforeMutate, onAfterMutate } = {}
) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;
  const sel = window.getSelection();

  if (!range.collapsed) {
    if (isFullNoteSelected(range, bodyEl)) {
      e.preventDefault();
      onBeforeMutate?.();
      bodyEl.innerHTML = "";
      placeCaretInside(bodyEl, false);
      syncEmptyPlaceholders(bodyEl);
      onAfterMutate?.();
      return true;
    }
    if (isRangeCrossingExplanationBoundary(range, bodyEl)) {
      e.preventDefault();
      return true;
    }
    return false;
  }

  // Strip empty zero-width anchor before Backspace so no keystroke is wasted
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

  const curRange = getSelectionRangeIn(bodyEl);
  if (!curRange) return false;
  const el =
    curRange.startContainer.nodeType === 3
      ? curRange.startContainer.parentElement
      : curRange.startContainer;

  if (el?.closest(".explanation-label")) return false;

  // 1. Checklist Backspace at start of item (runs BEFORE expBody check!)
  const checklistRow = el?.closest(".checklist-item");
  if (checklistRow && bodyEl.contains(checklistRow)) {
    const textEl = checklistRow.querySelector(".checklist-text");
    if (textEl && isCaretAtStartOf(curRange, textEl)) {
      e.preventDefault();
      onBeforeMutate?.();
      const indent = clampIndent(checklistRow.getAttribute("data-indent"), MAX_CHECKLIST_INDENT);
      if (indent > 0) {
        if (indent - 1 > 0) checklistRow.setAttribute("data-indent", String(indent - 1));
        else checklistRow.removeAttribute("data-indent");
        placeCaretInside(textEl, false);
      } else {
        const isEmpty = !nodeHasMeaningfulContent(textEl);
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
      }
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.();
      return true;
    }
  }

  // 2. List item Backspace at start of item -> outdent or unwrap cleanly
  const li = el?.closest("li");
  if (li && bodyEl.contains(li) && isCaretAtStartOf(curRange, li)) {
    const container = getEditingContainer(li, bodyEl);
    e.preventDefault();
    onBeforeMutate?.();
    const marked = insertSelectionMarkers(bodyEl);
    outdentListItem(li, container);
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: false });
    if (!marked || !restoreSelectionFromMarkers(bodyEl)) {
      placeCaretInside(container, false);
    }
    onAfterMutate?.();
    return true;
  }

  // 3. Empty H1/H2 Backspace -> convert to normal line cleanly
  const heading = el?.closest("h1, h2");
  if (heading && bodyEl.contains(heading) && isCaretAtStartOf(curRange, heading) && !nodeHasMeaningfulContent(heading)) {
    e.preventDefault();
    onBeforeMutate?.();
    const div = document.createElement("div");
    div.innerHTML = "<br>";
    heading.replaceWith(div);
    placeCaretInside(div, false);
    normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
    onAfterMutate?.();
    return true;
  }

  // 4. Inside explanation-body
  const expBody = el?.closest(".explanation-body");
  if (expBody && bodyEl.contains(expBody)) {
    const expBlock = expBody.closest(".explanation-block");
    const isExpEmpty =
      !nodeHasMeaningfulContent(expBody) &&
      !expBody.querySelector(".checklist-item, hr, ul, ol");

    if (isExpEmpty) {
      e.preventDefault();
      onBeforeMutate?.();
      const prev = expBlock?.previousElementSibling;
      const next = expBlock?.nextElementSibling;
      expBlock?.remove();
      if (prev) placeCaretSafelyAtBlock(prev, bodyEl, true);
      else if (next) placeCaretSafelyAtBlock(next, bodyEl, false);
      else placeCaretInside(bodyEl, false);
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.();
      return true;
    }

    // Prevent Backspace at very start of explanation-body from tearing into the header
    if (isCaretAtStartOf(curRange, expBody)) {
      e.preventDefault();
      return true;
    }

    // Allow deleting an <hr> directly above the current line inside explanation-body
    let directInExp = curRange.startContainer;
    while (directInExp && directInExp.parentNode !== expBody) directInExp = directInExp.parentNode;
    if (
      directInExp &&
      directInExp.parentNode === expBody &&
      isCaretAtStartOf(curRange, directInExp) &&
      directInExp.previousElementSibling?.tagName === "HR"
    ) {
      e.preventDefault();
      onBeforeMutate?.();
      directInExp.previousElementSibling.remove();
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.();
      return true;
    }

    return false;
  }

  // 5. Top-level Backspace right below an <hr> or .explanation-block
  if (curRange.startContainer === bodyEl) {
    const adj = bodyEl.childNodes[curRange.startOffset - 1];
    if (adj?.nodeType === 1 && adj.tagName === "HR") {
      e.preventDefault();
      onBeforeMutate?.();
      adj.remove();
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.();
      return true;
    }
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
      if (prev?.tagName === "HR") {
        e.preventDefault();
        onBeforeMutate?.();
        prev.remove();
        normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
        onAfterMutate?.();
        return true;
      }
      if (prev?.classList.contains("explanation-block")) {
        e.preventDefault();
        const isDirectEmpty =
          directChild.nodeType === 1 &&
          !directChild.classList.contains("checklist-item") &&
          directChild.tagName !== "HR" &&
          !nodeHasMeaningfulContent(directChild);
        if (isDirectEmpty && directChild.nextElementSibling) {
          onBeforeMutate?.();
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
          normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
          onAfterMutate?.();
        }
        return true;
      }
    }
  }

  return false;
}

export function handleDeleteAction(
  e,
  bodyEl,
  { isEditMode = true, onBeforeMutate, onAfterMutate } = {}
) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range) return false;
  const sel = window.getSelection();

  if (!range.collapsed) {
    if (isFullNoteSelected(range, bodyEl)) {
      e.preventDefault();
      onBeforeMutate?.();
      bodyEl.innerHTML = "";
      placeCaretInside(bodyEl, false);
      syncEmptyPlaceholders(bodyEl);
      onAfterMutate?.();
      return true;
    }
    if (isRangeCrossingExplanationBoundary(range, bodyEl)) {
      e.preventDefault();
      return true;
    }
    return false;
  }

  const el =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  if (el?.closest(".explanation-label")) return false;

  // Forward Delete at end of a checklist item
  const checklistRow = el?.closest(".checklist-item");
  if (checklistRow && bodyEl.contains(checklistRow)) {
    const textEl = checklistRow.querySelector(".checklist-text");
    if (textEl && isCaretAtEndOf(range, textEl)) {
      const next = checklistRow.nextElementSibling;
      if (!next) return false;
      if (next.classList.contains("explanation-block")) {
        e.preventDefault();
        return true;
      }
      if (next.tagName === "HR") {
        e.preventDefault();
        onBeforeMutate?.();
        next.remove();
        normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
        onAfterMutate?.();
        return true;
      }
      if (next.classList.contains("checklist-item") || BLOCK_TAGS.has(next.tagName)) {
        e.preventDefault();
        onBeforeMutate?.();
        const source = next.classList.contains("checklist-item")
          ? next.querySelector(".checklist-text")
          : next;
        if (!nodeHasMeaningfulContent(textEl)) textEl.innerHTML = "";
        const marker = document.createElement("span");
        marker.setAttribute("data-nv-m", "join");
        textEl.appendChild(marker);
        if (source) {
          while (source.firstChild) {
            if (
              source.firstChild.nodeType === 1 &&
              source.firstChild.tagName === "BR" &&
              textEl.childNodes.length > 1
            ) {
              source.firstChild.remove();
            } else {
              textEl.appendChild(source.firstChild);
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
        normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
        onAfterMutate?.();
        return true;
      }
    }
  }

  // Protect explanation blocks & delete adjacent <hr> cleanly
  const container = getEditingContainer(range.startContainer, bodyEl);
  if (range.startContainer === container) {
    const adj = container.childNodes[range.startOffset];
    if (adj?.nodeType === 1 && adj.tagName === "HR") {
      e.preventDefault();
      onBeforeMutate?.();
      adj.remove();
      normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
      onAfterMutate?.();
      return true;
    }
    if (adj?.nodeType === 1 && adj.classList.contains("explanation-block")) {
      e.preventDefault();
      return true;
    }
  } else {
    let directChild = range.startContainer;
    while (directChild && directChild.parentNode !== container) {
      directChild = directChild.parentNode;
    }
    if (directChild && directChild.parentNode === container && isCaretAtEndOf(range, directChild)) {
      const next = directChild.nextElementSibling;
      if (next?.tagName === "HR") {
        e.preventDefault();
        onBeforeMutate?.();
        next.remove();
        normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
        onAfterMutate?.();
        return true;
      }
      if (next?.classList.contains("explanation-block")) {
        e.preventDefault();
        return true;
      }
    }
  }

  return false;
}

/* ---------- Markdown Space Auto-Shortcuts ---------- */

export function tryHandleMarkdownSpaceShortcut(e, bodyEl, { isEditMode = true, onBeforeMutate, onAfterMutate } = {}) {
  const range = getSelectionRangeIn(bodyEl);
  if (!range || !range.collapsed) return false;

  const startEl =
    range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  if (!startEl || startEl.closest("li, .checklist-item, h1, h2, .explanation-header")) {
    return false;
  }

  const container = getEditingContainer(range.startContainer, bodyEl);
  let block = range.startContainer;
  while (block && block.parentNode !== container) {
    block = block.parentNode;
  }
  if (!block || block.parentNode !== container) return false;
  if (block.nodeType === 1 && block.tagName !== "DIV" && block.tagName !== "P") return false;

  // Read text strictly before the caret in this line
  const preRange = document.createRange();
  if (block.nodeType === 3) {
    preRange.setStart(block, 0);
  } else {
    preRange.setStart(block, 0);
  }
  preRange.setEnd(range.startContainer, range.startOffset);
  const trigger = (preRange.toString() || "").replace(/\u200B/g, "");

  let action = null;
  if (trigger === "-" || trigger === "*") action = "ul";
  else if (trigger === "1.") action = "ol";
  else if (trigger === "[]" || trigger === "[ ]") action = "check-unchecked";
  else if (trigger === "[x]" || trigger === "[X]") action = "check-checked";
  else if (trigger === "#") action = "h1";
  else if (trigger === "##") action = "h2";
  else if (trigger === "---") action = "hr";
  else return false;

  e.preventDefault();
  onBeforeMutate?.();

  // Extract any remaining content after the caret on this line
  let trailingFrag = null;
  if (block.nodeType === 3) {
    const rest = block.nodeValue.slice(range.startOffset);
    trailingFrag = document.createDocumentFragment();
    if (rest) trailingFrag.appendChild(document.createTextNode(rest));
  } else {
    const afterR = document.createRange();
    afterR.setStart(range.startContainer, range.startOffset);
    afterR.setEnd(block, block.childNodes.length);
    trailingFrag = afterR.extractContents();
  }

  if (action === "hr") {
    const hr = document.createElement("hr");
    block.replaceWith(hr);
    if (nodeHasMeaningfulContent(trailingFrag)) {
      const nextDiv = document.createElement("div");
      nextDiv.appendChild(trailingFrag);
      hr.after(nextDiv);
      placeCaretInside(nextDiv, false);
    } else {
      placeCaretAfterDivider(hr);
    }
  } else if (action === "ul" || action === "ol") {
    const list = document.createElement(action);
    const li = document.createElement("li");
    li.appendChild(trailingFrag);
    ensureEditableNotEmpty(li);
    list.appendChild(li);
    block.replaceWith(list);
    mergeAdjacentListsInContainer(container);
    placeCaretInside(li, false);
  } else if (action === "check-unchecked" || action === "check-checked") {
    const row = createChecklistNode("", action === "check-checked", "", 0);
    const textEl = row.querySelector(".checklist-text");
    textEl.innerHTML = "";
    textEl.appendChild(trailingFrag);
    ensureEditableNotEmpty(textEl);
    block.replaceWith(row);
    placeCaretInside(textEl, false);
  } else if (action === "h1" || action === "h2") {
    const h = document.createElement(action);
    h.appendChild(trailingFrag);
    ensureEditableNotEmpty(h);
    block.replaceWith(h);
    placeCaretInside(h, false);
  }

  normalizeEditorDom(bodyEl, { isEditMode, preserveSelection: true });
  onAfterMutate?.();
  return true;
}
