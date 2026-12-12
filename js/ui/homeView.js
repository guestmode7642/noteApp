import {
  store,
  subscribe,
  setCurrentFolder,
  setSearchQuery,
  setViewMode,
  setTrashMode,
  getFolderPath,
  isEffectivelyTrashed,
  getBlockingLock,
  getDescendantFolderIds,
  getFolderItemCount
} from "../state/store.js";
import {
  createFolder,
  renameFolder,
  moveFolder,
  togglePinFolder,
  trashFolder,
  restoreFolder,
  permanentlyDeleteFolder,
  emptyTrash
} from "../services/folderService.js";
import {
  createNote,
  renameNote,
  moveNote,
  togglePinNote,
  trashNote,
  restoreNote,
  permanentlyDeleteNote
} from "../services/noteService.js";
import { openUnlockModal, openManageLockModal } from "./lockModal.js";

const SORT_STORAGE_KEY = "nv_sort_mode";

let sortMode = localStorage.getItem(SORT_STORAGE_KEY) || "recent"; // "recent" | "name"
let openMenuKey = null;
let fabOpen = false;
let pendingRender = false;
let toastTimer = null;
let onOpenNoteCallback = null;
let onNavigateFolderCallback = null;
let onToggleTrashCallback = null;

function escapeHtml(str = "") {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDate(ms) {
  if (!ms) return "Just now";
  return new Date(ms).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short"
  });
}

export function showToast(message, isError = false) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  if (toastTimer) clearTimeout(toastTimer);

  root.innerHTML = `<div class="toast ${isError ? "toast-error" : ""}">${escapeHtml(message)}</div>`;
  toastTimer = setTimeout(() => {
    root.innerHTML = "";
  }, 2600);
}

function fireWrite(promise, successMsg = "") {
  if (successMsg) showToast(successMsg);
  Promise.resolve(promise).catch((err) => {
    console.error("Workspace sync error:", err);
    showToast("Sync issue — changes are kept locally.", true);
  });
}

function sortItems(items, isFolder = false) {
  const copy = [...items];
  if (sortMode === "name") {
    copy.sort((a, b) =>
      (isFolder ? a.name || "" : a.title || "").localeCompare(
        isFolder ? b.name || "" : b.title || "",
        undefined,
        { sensitivity: "base" }
      )
    );
  } else {
    copy.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
  }
  return copy;
}

function buildFolderTreeOptions(excludeSet) {
  const activeFolders = store.folders.filter(
    (f) => !isEffectivelyTrashed(f, true) && !excludeSet.has(f.id)
  );
  const options = [{ id: null, label: "🏠 Home (Root)", depth: 0 }];

  function walk(parentId, depth) {
    const children = activeFolders
      .filter((f) => (f.parentId || null) === parentId)
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const child of children) {
      options.push({
        id: child.id,
        label: `${child.lockHash ? "🔒" : "📁"} ${child.name}`,
        depth
      });
      walk(child.id, depth + 1);
    }
  }

  walk(null, 1);
  return options;
}

function openInputModal({ title, label, placeholder, initialValue = "", submitText, onSubmit }) {
  const modalRoot = document.getElementById("modal-root");
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="active-modal">
      <div class="modal-card">
        <h3>${escapeHtml(title)}</h3>
        <form id="modal-input-form">
          <div class="field">
            <label for="modal-text-input">${escapeHtml(label)}</label>
            <input id="modal-text-input" type="text" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(initialValue)}" required />
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Cancel</button>
            <button type="submit" class="btn btn-primary">${escapeHtml(submitText)}</button>
          </div>
        </form>
      </div>
    </div>
  `;

  const input = document.getElementById("modal-text-input");
  input.focus();
  input.select();

  const close = () => { modalRoot.innerHTML = ""; };

  document.getElementById("modal-cancel-btn").addEventListener("click", close);
  document.getElementById("active-modal").addEventListener("click", (e) => {
    if (e.target.id === "active-modal") close();
  });

  document.getElementById("modal-input-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = input.value.trim();
    if (!val) return;
    close();
    await onSubmit(val);
  });
}

function openMoveModal({ itemTitle, currentParentId, excludeIds, onConfirm }) {
  const modalRoot = document.getElementById("modal-root");
  const options = buildFolderTreeOptions(excludeIds);
  let selectedId = currentParentId || null;

  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="active-modal">
      <div class="modal-card">
        <h3>Move "${escapeHtml(itemTitle)}"</h3>
        <div class="move-list" id="move-options-list">
          ${options
            .map(
              (opt) => `
            <button
              type="button"
              class="move-option ${opt.id === selectedId ? "selected" : ""}"
              data-folder-id="${opt.id ?? ""}"
              style="padding-left: ${10 + opt.depth * 18}px"
            >
              ${escapeHtml(opt.label)}
            </button>
          `
            )
            .join("")}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Cancel</button>
          <button type="button" class="btn btn-primary" id="modal-move-btn">Move Here</button>
        </div>
      </div>
    </div>
  `;

  const close = () => { modalRoot.innerHTML = ""; };

  document.getElementById("modal-cancel-btn").addEventListener("click", close);
  document.getElementById("active-modal").addEventListener("click", (e) => {
    if (e.target.id === "active-modal") close();
  });

  document.getElementById("move-options-list").addEventListener("click", (e) => {
    const btn = e.target.closest(".move-option");
    if (!btn) return;
    selectedId = btn.dataset.folderId || null;
    document.querySelectorAll(".move-option").forEach((el) => el.classList.remove("selected"));
    btn.classList.add("selected");
  });

  document.getElementById("modal-move-btn").addEventListener("click", async () => {
    close();
    await onConfirm(selectedId);
  });
}

function openConfirmModal({ title, message, confirmText = "Delete", onConfirm }) {
  const modalRoot = document.getElementById("modal-root");
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="active-modal">
      <div class="modal-card">
        <h3>${escapeHtml(title)}</h3>
        <p class="muted">${escapeHtml(message)}</p>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Cancel</button>
          <button type="button" class="btn btn-primary" style="background:#dc2626;" id="modal-confirm-btn">${escapeHtml(confirmText)}</button>
        </div>
      </div>
    </div>
  `;

  const close = () => { modalRoot.innerHTML = ""; };

  document.getElementById("modal-cancel-btn").addEventListener("click", close);
  document.getElementById("active-modal").addEventListener("click", (e) => {
    if (e.target.id === "active-modal") close();
  });
  document.getElementById("modal-confirm-btn").addEventListener("click", async () => {
    close();
    await onConfirm();
  });
}

function runWithUnlockCheck(item, type, callback) {
  const blocker = getBlockingLock(item, type === "folder");
  if (!blocker) {
    callback();
    return;
  }
  openUnlockModal({
    item: blocker.item,
    type: blocker.type,
    onUnlocked: () => runWithUnlockCheck(item, type, callback)
  });
}

function goToFolder(folderId) {
  if (onNavigateFolderCallback) {
    onNavigateFolderCallback(folderId);
  } else {
    setCurrentFolder(folderId);
  }
}

function triggerTrashToggle() {
  if (onToggleTrashCallback) {
    onToggleTrashCallback();
  } else {
    setTrashMode(!store.showTrash);
  }
}

export function closeHomeMenus() {
  if (!openMenuKey && !fabOpen) return;
  openMenuKey = null;
  fabOpen = false;
  renderWorkspace();
}

export function renderHomeIfNeeded() {
  if (pendingRender) {
    renderWorkspace();
  }
}

function renderCardHtml(item, type, { isTrashView = false, showLocation = false } = {}) {
  const key = `${type}:${item.id}`;
  const isMenuOpen = openMenuKey === key;
  const title = type === "folder" ? item.name : item.title;
  const icon = type === "folder" ? "📁" : "📝";
  const blocker = getBlockingLock(item, type === "folder");
  const lockBadge = item.lockHash ? (store.unlockedIds.has(item.id) ? "🔓 " : "🔒 ") : "";
  const pinTag = item.isPinned && !isTrashView ? `<span class="badge-tag pin">Pinned</span>` : "";

  let locationTag = "";
  if (showLocation) {
    const parentId = type === "folder" ? item.parentId : item.folderId;
    const loc = parentId
      ? getFolderPath(parentId)
          .map((f) => f.name)
          .join(" / ") || "Home"
      : "Home";
    locationTag = `<span class="badge-tag folder-loc" title="${escapeHtml(loc)}">📁 ${escapeHtml(loc)}</span>`;
  }

  let metaText = "";
  if (isTrashView) {
    metaText = `Trashed ${formatDate(item.trashedAt || item.updatedAtMs)}`;
  } else if (type === "folder") {
    const count = getFolderItemCount(item.id);
    metaText = `${count} ${count === 1 ? "item" : "items"}`;
  } else {
    metaText = formatDate(item.updatedAtMs);
  }

  const previewHtml =
    type === "note"
      ? `<p class="item-preview">${
          blocker
            ? "🔒 Locked content"
            : escapeHtml(item.plainText || "Empty note — tap to start writing")
        }</p>`
      : "";

  const menuItems = isTrashView
    ? `
      <button type="button" class="dropdown-item" data-action="restore" data-type="${type}" data-id="${item.id}">Restore</button>
      <button type="button" class="dropdown-item danger" data-action="delete-forever" data-type="${type}" data-id="${item.id}">Delete forever</button>
    `
    : `
      <button type="button" class="dropdown-item" data-action="pin" data-type="${type}" data-id="${item.id}">
        ${item.isPinned ? "Unpin" : "Pin to top"}
      </button>
      <button type="button" class="dropdown-item" data-action="lock" data-type="${type}" data-id="${item.id}">
        ${item.lockHash ? "Manage lock" : "Lock with PIN"}
      </button>
      <button type="button" class="dropdown-item" data-action="rename" data-type="${type}" data-id="${item.id}">Rename</button>
      <button type="button" class="dropdown-item" data-action="move" data-type="${type}" data-id="${item.id}">Move to...</button>
      <button type="button" class="dropdown-item danger" data-action="trash" data-type="${type}" data-id="${item.id}">Move to Trash</button>
    `;

  const cardClasses = [
    "item-card",
    isMenuOpen ? "menu-open" : "",
    isTrashView ? "is-trash-card" : ""
  ]
    .filter(Boolean)
    .join(" ");

  return `
    <article class="${cardClasses}" data-open-type="${type}" data-open-id="${item.id}">
      <div class="item-card-top">
        <div class="item-title-wrap">
          <span class="item-icon">${icon}</span>
          <span class="item-title">${lockBadge}${escapeHtml(title)}</span>
        </div>
        <button type="button" class="menu-btn" data-menu-toggle="${key}" aria-label="Options">⋮</button>
      </div>
      ${previewHtml}
      <div class="item-meta">
        <span>${metaText}</span>
        ${locationTag}
        ${pinTag}
      </div>
      ${isMenuOpen ? `<div class="card-dropdown">${menuItems}</div>` : ""}
    </article>
  `;
}

function adjustOpenDropdownPosition(contentEl) {
  if (!openMenuKey || !contentEl) return;
  const dropdown = contentEl.querySelector(".card-dropdown");
  if (!dropdown) return;
  const rect = dropdown.getBoundingClientRect();
  if (rect.bottom > window.innerHeight - 16) {
    dropdown.classList.add("drop-up");
  }
}

function renderWorkspace() {
  const container = document.getElementById("home-view");
  if (!container) return;

  if (!store.user) {
    pendingRender = false;
    container.innerHTML = "";
    return;
  }

  // Skip rebuilding Home DOM while hidden behind the editor
  if (container.classList.contains("hidden")) {
    pendingRender = true;
    return;
  }
  pendingRender = false;

  const query = store.searchQuery.trim().toLowerCase();
  const isSearching = query.length > 0 && !store.showTrash;
  const viewClass = store.viewMode;

  const path = getFolderPath(store.currentFolderId);
  const breadcrumbHtml = store.showTrash
    ? `<div class="breadcrumbs"><button type="button" class="crumb-btn" data-go-home="true">🏠 Home</button><span class="crumb-sep">/</span><span class="crumb-btn current">🗑️ Trash</span></div>`
    : `
      <nav class="breadcrumbs" aria-label="Folder path">
        <button type="button" class="crumb-btn ${!store.currentFolderId ? "current" : ""}" data-nav-folder="">🏠 Home</button>
        ${path
          .map(
            (folder, idx) => `
          <span class="crumb-sep">/</span>
          <button type="button" class="crumb-btn ${idx === path.length - 1 ? "current" : ""}" data-nav-folder="${folder.id}">
            ${escapeHtml(folder.name)}
          </button>
        `
          )
          .join("")}
      </nav>
    `;

  let bodyHtml = "";

  if (store.showTrash) {
    const trashedFolders = sortItems(
      store.folders.filter((f) => f.isTrashed),
      true
    );
    const trashedNotes = sortItems(
      store.notes.filter((n) => n.isTrashed),
      false
    );
    const hasTrashed = trashedFolders.length > 0 || trashedNotes.length > 0;

    bodyHtml += `
      <div class="trash-banner">
        <span>Items in Trash can be restored or permanently deleted.</span>
        ${
          hasTrashed
            ? `<button type="button" id="empty-trash-btn" class="btn btn-ghost btn-pill danger-pill">Empty Trash</button>`
            : ""
        }
      </div>
    `;

    if (!hasTrashed) {
      bodyHtml += `
        <div class="empty-state">
          <h3>Trash is empty</h3>
          <p class="muted">Deleted folders and notes will appear here.</p>
        </div>
      `;
    } else {
      if (trashedFolders.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Trashed Folders</h2>
            <div class="items-container ${viewClass}">
              ${trashedFolders.map((f) => renderCardHtml(f, "folder", { isTrashView: true })).join("")}
            </div>
          </section>
        `;
      }
      if (trashedNotes.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Trashed Notes</h2>
            <div class="items-container ${viewClass}">
              ${trashedNotes.map((n) => renderCardHtml(n, "note", { isTrashView: true })).join("")}
            </div>
          </section>
        `;
      }
    }
  } else if (isSearching) {
    const matchedFolders = sortItems(
      store.folders.filter(
        (f) => !isEffectivelyTrashed(f, true) && f.name.toLowerCase().includes(query)
      ),
      true
    );
    const matchedNotes = sortItems(
      store.notes.filter((n) => {
        if (isEffectivelyTrashed(n, false)) return false;
        const titleMatch = n.title.toLowerCase().includes(query);
        if (titleMatch) return true;
        if (getBlockingLock(n, false)) return false;
        return (n.plainText || "").toLowerCase().includes(query);
      }),
      false
    );

    if (matchedFolders.length === 0 && matchedNotes.length === 0) {
      bodyHtml = `
        <div class="empty-state">
          <h3>No matches found</h3>
          <p class="muted">Nothing matched "${escapeHtml(store.searchQuery)}".</p>
        </div>
      `;
    } else {
      if (matchedFolders.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Matching Folders</h2>
            <div class="items-container ${viewClass}">
              ${matchedFolders.map((f) => renderCardHtml(f, "folder", { showLocation: true })).join("")}
            </div>
          </section>
        `;
      }
      if (matchedNotes.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Matching Notes</h2>
            <div class="items-container ${viewClass}">
              ${matchedNotes.map((n) => renderCardHtml(n, "note", { showLocation: true })).join("")}
            </div>
          </section>
        `;
      }
    }
  } else {
    const isHomeRoot = store.currentFolderId === null;

    const pinnedFolders = isHomeRoot
      ? sortItems(
          store.folders.filter((f) => f.isPinned && !isEffectivelyTrashed(f, true)),
          true
        )
      : [];
    const pinnedNotes = isHomeRoot
      ? sortItems(
          store.notes.filter((n) => n.isPinned && !isEffectivelyTrashed(n, false)),
          false
        )
      : [];

    if (pinnedFolders.length > 0 || pinnedNotes.length > 0) {
      bodyHtml += `
        <section class="section-block">
          <h2 class="section-heading">📌 Pinned</h2>
          <div class="items-container ${viewClass}">
            ${pinnedFolders.map((f) => renderCardHtml(f, "folder")).join("")}
            ${pinnedNotes.map((n) => renderCardHtml(n, "note")).join("")}
          </div>
        </section>
      `;
    }

    // Avoid duplicating pinned root items in both Pinned and Folders/Notes sections
    const currentFolders = sortItems(
      store.folders.filter(
        (f) =>
          (f.parentId || null) === store.currentFolderId &&
          !f.isTrashed &&
          (!isHomeRoot || !f.isPinned)
      ),
      true
    );
    const currentNotes = sortItems(
      store.notes.filter(
        (n) =>
          (n.folderId || null) === store.currentFolderId &&
          !n.isTrashed &&
          (!isHomeRoot || !n.isPinned)
      ),
      false
    );

    if (
      currentFolders.length === 0 &&
      currentNotes.length === 0 &&
      pinnedFolders.length === 0 &&
      pinnedNotes.length === 0
    ) {
      bodyHtml += `
        <div class="empty-state">
          <h3>${isHomeRoot ? "Your vault is empty" : "This folder is empty"}</h3>
          <p class="muted">Tap the <strong>+</strong> button below to create a folder or note.</p>
        </div>
      `;
    } else {
      if (currentFolders.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Folders</h2>
            <div class="items-container ${viewClass}">
              ${currentFolders.map((f) => renderCardHtml(f, "folder")).join("")}
            </div>
          </section>
        `;
      }
      if (currentNotes.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Notes</h2>
            <div class="items-container ${viewClass}">
              ${currentNotes.map((n) => renderCardHtml(n, "note")).join("")}
            </div>
          </section>
        `;
      }
    }
  }

  if (!document.getElementById("home-toolbar")) {
    container.innerHTML = `
      <div id="home-toolbar" class="workspace-toolbar">
        <div class="search-box">
          <input
            id="workspace-search-input"
            type="search"
            placeholder="Search notes and folders..."
          />
        </div>
        <div class="toolbar-actions">
          <button type="button" id="toggle-sort-btn" class="btn btn-ghost btn-pill" title="Change sort order"></button>
          <button type="button" id="toggle-view-btn" class="btn btn-ghost btn-pill"></button>
          <button type="button" id="toggle-trash-btn" class="btn btn-ghost btn-pill">🗑️ Trash</button>
        </div>
      </div>
      <div id="home-content"></div>
    `;
  }

  const searchInput = document.getElementById("workspace-search-input");
  if (searchInput) {
    searchInput.disabled = store.showTrash;
    if (document.activeElement !== searchInput && searchInput.value !== store.searchQuery) {
      searchInput.value = store.searchQuery;
    }
  }

  const sortBtn = document.getElementById("toggle-sort-btn");
  if (sortBtn) {
    sortBtn.textContent = sortMode === "recent" ? "🕒 Recent" : "🔤 A–Z";
  }

  const viewBtn = document.getElementById("toggle-view-btn");
  if (viewBtn) {
    viewBtn.textContent = store.viewMode === "grid" ? "☰ List" : "▦ Grid";
  }

  const trashBtn = document.getElementById("toggle-trash-btn");
  if (trashBtn) {
    trashBtn.classList.toggle("active", store.showTrash);
  }

  const contentEl = document.getElementById("home-content");
  if (contentEl) {
    contentEl.innerHTML = `
      ${breadcrumbHtml}
      ${bodyHtml}

      ${
        !store.showTrash
          ? `
        <div class="fab-wrapper">
          ${
            fabOpen
              ? `
            <div class="fab-menu">
              <button type="button" class="fab-option" id="fab-new-folder">📁 New Folder</button>
              <button type="button" class="fab-option" id="fab-new-note">📝 New Note</button>
            </div>
          `
              : ""
          }
          <button type="button" class="fab-main ${fabOpen ? "open" : ""}" id="fab-toggle-btn" aria-label="Create new">+</button>
        </div>
      `
          : ""
      }
    `;
    adjustOpenDropdownPosition(contentEl);
  }
}

async function handleAction(action, type, id) {
  const uid = store.user.uid;
  openMenuKey = null;
  renderWorkspace();

  const item =
    type === "folder"
      ? store.folders.find((f) => f.id === id)
      : store.notes.find((n) => n.id === id);
  if (!item) return;

  if (action === "lock") {
    const blocker = getBlockingLock(item, type === "folder");
    if (blocker && blocker.item.id !== item.id) {
      runWithUnlockCheck(item, type, () => openManageLockModal({ item, type }));
    } else {
      openManageLockModal({ item, type });
    }
    return;
  }

  if (action === "restore") {
    runWithUnlockCheck(item, type, () => {
      if (type === "folder") {
        fireWrite(restoreFolder(uid, id, store.folders), "Folder restored");
      } else {
        fireWrite(restoreNote(uid, id, store.folders, item.folderId), "Note restored");
      }
    });
    return;
  }

  const execute = () => {
    if (type === "folder") {
      if (action === "pin") {
        fireWrite(
          togglePinFolder(uid, id, item.isPinned),
          item.isPinned ? "Unpinned" : "Pinned to top"
        );
      } else if (action === "rename") {
        openInputModal({
          title: "Rename folder",
          label: "Folder name",
          placeholder: "Enter folder name",
          initialValue: item.name,
          submitText: "Save",
          onSubmit: (newName) => fireWrite(renameFolder(uid, id, newName), "Folder renamed")
        });
        } else if (action === "move") {
        const excludeIds = getDescendantFolderIds(id);
        excludeIds.add(id);
        openMoveModal({
          itemTitle: item.name,
          currentParentId: item.parentId,
          excludeIds,
          onConfirm: (targetId) => {
            if ((targetId || null) === (item.parentId || null)) return;
            fireWrite(moveFolder(uid, id, targetId), "Folder moved");
          }
        });
      } else if (action === "trash") {
        fireWrite(trashFolder(uid, id), "Moved to Trash");
      } else if (action === "delete-forever") {
        const descendantIds = getDescendantFolderIds(id);
        const hasLockedChild =
          store.folders.some((f) => descendantIds.has(f.id) && f.lockHash && !store.unlockedIds.has(f.id)) ||
          store.notes.some(
            (n) =>
              (n.folderId === id || descendantIds.has(n.folderId)) &&
              n.lockHash &&
              !store.unlockedIds.has(n.id)
          );
        if (hasLockedChild) {
          showToast("This folder contains locked items — unlock them before deleting forever.", true);
          return;
        }
        openConfirmModal({
          title: "Delete folder permanently?",
          message: `"${item.name}" and everything inside it will be erased forever.`,
          confirmText: "Delete forever",
          onConfirm: () => {
            permanentlyDeleteFolder(uid, id, store.folders, store.notes);
            showToast("Folder deleted forever");
          }
        });
      }
    } else {
      if (action === "pin") {
        fireWrite(
          togglePinNote(uid, id, item.isPinned),
          item.isPinned ? "Unpinned" : "Pinned to top"
        );
      } else if (action === "rename") {
        openInputModal({
          title: "Rename note",
          label: "Note title",
          placeholder: "Enter note title",
          initialValue: item.title,
          submitText: "Save",
          onSubmit: (newTitle) => fireWrite(renameNote(uid, id, newTitle), "Note renamed")
        });
        } else if (action === "move") {
        openMoveModal({
          itemTitle: item.title,
          currentParentId: item.folderId,
          excludeIds: new Set(),
          onConfirm: (targetId) => {
            if ((targetId || null) === (item.folderId || null)) return;
            fireWrite(moveNote(uid, id, targetId), "Note moved");
          }
        });
      } else if (action === "trash") {
        fireWrite(trashNote(uid, id), "Moved to Trash");
      } else if (action === "delete-forever") {
        openConfirmModal({
          title: "Delete note permanently?",
          message: `"${item.title}" cannot be recovered after deletion.`,
          confirmText: "Delete forever",
          onConfirm: () => fireWrite(permanentlyDeleteNote(uid, id), "Note deleted forever")
        });
      }
    }
  };

  runWithUnlockCheck(item, type, execute);
}

function handleEmptyTrash() {
  const lockedFolder = store.folders.find(
    (f) => isEffectivelyTrashed(f, true) && getBlockingLock(f, true)
  );
  const lockedNote = store.notes.find(
    (n) => isEffectivelyTrashed(n, false) && getBlockingLock(n, false)
  );

  if (lockedFolder || lockedNote) {
    showToast("Trash contains locked items — delete or unlock them individually.", true);
    return;
  }

  openConfirmModal({
    title: "Empty Trash?",
    message: "All folders and notes in Trash will be permanently erased and cannot be recovered.",
    confirmText: "Empty Trash",
    onConfirm: () => {
      emptyTrash(store.user.uid, store.folders, store.notes);
      showToast("Trash emptied");
    }
  });
}

export function initHomeView({ onOpenNote, onNavigateFolder, onToggleTrash }) {
  onOpenNoteCallback = onOpenNote;
  onNavigateFolderCallback = onNavigateFolder;
  onToggleTrashCallback = onToggleTrash;

  const container = document.getElementById("home-view");
  subscribe(renderWorkspace);

  // Close open 3-dots popup or FAB menu when clicking anywhere outside them
  document.addEventListener("click", (e) => {
    if (!openMenuKey && !fabOpen) return;
    if (
      e.target.closest(".card-dropdown") ||
      e.target.closest("[data-menu-toggle]") ||
      e.target.closest(".fab-wrapper")
    ) {
      return;
    }
    closeHomeMenus();
  });

  // Escape key closes open popups or triggers active modal's cancel handler cleanly
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    closeHomeMenus();
    const cancelBtn = document.querySelector("#modal-root #modal-cancel-btn");
    if (cancelBtn) {
      cancelBtn.click();
      return;
    }
    const modalRoot = document.getElementById("modal-root");
    if (modalRoot && modalRoot.innerHTML !== "") {
      modalRoot.innerHTML = "";
    }
  });

  container.addEventListener("input", (e) => {
    if (e.target.id === "workspace-search-input") {
      setSearchQuery(e.target.value);
    }
  });

  container.addEventListener("click", async (e) => {
    const target = e.target;

    if (target.closest("#toggle-sort-btn")) {
      openMenuKey = null;
      fabOpen = false;
      sortMode = sortMode === "recent" ? "name" : "recent";
      localStorage.setItem(SORT_STORAGE_KEY, sortMode);
      renderWorkspace();
      return;
    }

    if (target.closest("#toggle-view-btn")) {
      openMenuKey = null;
      fabOpen = false;
      setViewMode(store.viewMode === "grid" ? "list" : "grid");
      return;
    }

    if (target.closest("#toggle-trash-btn")) {
      openMenuKey = null;
      fabOpen = false;
      triggerTrashToggle();
      return;
    }

    if (target.closest("#empty-trash-btn")) {
      openMenuKey = null;
      fabOpen = false;
      handleEmptyTrash();
      return;
    }

    const navBtn = target.closest("[data-nav-folder]");
    if (navBtn) {
      openMenuKey = null;
      fabOpen = false;
      goToFolder(navBtn.dataset.navFolder || null);
      return;
    }

    if (target.closest("[data-go-home]")) {
      openMenuKey = null;
      fabOpen = false;
      goToFolder(null);
      return;
    }

    if (target.closest("#fab-toggle-btn")) {
      e.stopPropagation();
      fabOpen = !fabOpen;
      openMenuKey = null;
      renderWorkspace();
      return;
    }

    if (target.closest("#fab-new-folder")) {
      e.stopPropagation();
      fabOpen = false;
      renderWorkspace();
      openInputModal({
        title: "Create new folder",
        label: "Folder name",
        placeholder: "e.g. Work, Personal, Ideas",
        submitText: "Create",
        onSubmit: (name) => fireWrite(createFolder(store.user.uid, name, store.currentFolderId))
      });
      return;
    }

    if (target.closest("#fab-new-note")) {
      e.stopPropagation();
      fabOpen = false;
      renderWorkspace();
      openInputModal({
        title: "Create new note",
        label: "Note title",
        placeholder: "e.g. Grocery checklist",
        submitText: "Create",
        onSubmit: async (title) => {
          const docRef = await createNote(store.user.uid, title, store.currentFolderId);
          if (onOpenNoteCallback) {
            onOpenNoteCallback({ id: docRef.id, title });
          }
        }
      });
      return;
    }

    const menuBtn = target.closest("[data-menu-toggle]");
    if (menuBtn) {
      e.stopPropagation();
      const key = menuBtn.dataset.menuToggle;
      openMenuKey = openMenuKey === key ? null : key;
      fabOpen = false;
      renderWorkspace();
      return;
    }

    const actionBtn = target.closest("[data-action]");
    if (actionBtn) {
      e.stopPropagation();
      const { action, type, id } = actionBtn.dataset;
      await handleAction(action, type, id);
      return;
    }

    if (target.closest(".card-dropdown")) {
      e.stopPropagation();
      return;
    }

    if (openMenuKey || fabOpen) {
      closeHomeMenus();
      return;
    }

    const card = target.closest("[data-open-type]");
    if (card && !store.showTrash) {
      const { openType, openId } = card.dataset;
      if (openType === "folder") {
        const folder = store.folders.find((f) => f.id === openId);
        if (folder) {
          runWithUnlockCheck(folder, "folder", () => goToFolder(openId));
        }
      } else if (openType === "note") {
        const note = store.notes.find((n) => n.id === openId);
        if (note && onOpenNoteCallback) {
          runWithUnlockCheck(note, "note", () => onOpenNoteCallback(note));
        }
      }
    }
  });
}
