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
  permanentlyDeleteFolder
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

let openMenuKey = null;
let fabOpen = false;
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

function renderCardHtml(item, type, isTrashView) {
  const key = `${type}:${item.id}`;
  const isMenuOpen = openMenuKey === key;
  const title = type === "folder" ? item.name : item.title;
  const icon = type === "folder" ? "📁" : "📝";
  const blocker = getBlockingLock(item, type === "folder");
  const lockBadge = item.lockHash ? (store.unlockedIds.has(item.id) ? "🔓 " : "🔒 ") : "";
  const pinTag = item.isPinned && !isTrashView ? `<span class="badge-tag pin">Pinned</span>` : "";

  let metaText = "";
  if (type === "folder") {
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

  return `
    <article class="item-card" data-open-type="${type}" data-open-id="${item.id}">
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
        ${pinTag}
      </div>
      ${isMenuOpen ? `<div class="card-dropdown">${menuItems}</div>` : ""}
    </article>
  `;
}

function renderWorkspace() {
  const container = document.getElementById("home-view");
  if (!container) return;
  if (!store.user) {
    container.innerHTML = "";
    return;
  }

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
    const trashedFolders = store.folders.filter((f) => f.isTrashed);
    const trashedNotes = store.notes.filter((n) => n.isTrashed);

    bodyHtml += `
      <div class="trash-banner">
        <span>Items in Trash can be restored or permanently deleted.</span>
      </div>
    `;

    if (trashedFolders.length === 0 && trashedNotes.length === 0) {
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
              ${trashedFolders.map((f) => renderCardHtml(f, "folder", true)).join("")}
            </div>
          </section>
        `;
      }
      if (trashedNotes.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Trashed Notes</h2>
            <div class="items-container ${viewClass}">
              ${trashedNotes.map((n) => renderCardHtml(n, "note", true)).join("")}
            </div>
          </section>
        `;
      }
    }
  } else if (isSearching) {
    const matchedFolders = store.folders.filter(
      (f) => !isEffectivelyTrashed(f, true) && f.name.toLowerCase().includes(query)
    );
    const matchedNotes = store.notes.filter((n) => {
      if (isEffectivelyTrashed(n, false)) return false;
      const titleMatch = n.title.toLowerCase().includes(query);
      if (titleMatch) return true;
      if (getBlockingLock(n, false)) return false;
      return (n.plainText || "").toLowerCase().includes(query);
    });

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
              ${matchedFolders.map((f) => renderCardHtml(f, "folder", false)).join("")}
            </div>
          </section>
        `;
      }
      if (matchedNotes.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Matching Notes</h2>
            <div class="items-container ${viewClass}">
              ${matchedNotes.map((n) => renderCardHtml(n, "note", false)).join("")}
            </div>
          </section>
        `;
      }
    }
  } else {
    const isHomeRoot = store.currentFolderId === null;

    const pinnedFolders = isHomeRoot
      ? store.folders.filter((f) => f.isPinned && !isEffectivelyTrashed(f, true))
      : [];
    const pinnedNotes = isHomeRoot
      ? store.notes.filter((n) => n.isPinned && !isEffectivelyTrashed(n, false))
      : [];

    if (pinnedFolders.length > 0 || pinnedNotes.length > 0) {
      bodyHtml += `
        <section class="section-block">
          <h2 class="section-heading">📌 Pinned</h2>
          <div class="items-container ${viewClass}">
            ${pinnedFolders.map((f) => renderCardHtml(f, "folder", false)).join("")}
            ${pinnedNotes.map((n) => renderCardHtml(n, "note", false)).join("")}
          </div>
        </section>
      `;
    }

    const currentFolders = store.folders.filter(
      (f) => (f.parentId || null) === store.currentFolderId && !f.isTrashed
    );
    const currentNotes = store.notes.filter(
      (n) => (n.folderId || null) === store.currentFolderId && !n.isTrashed
    );

    if (currentFolders.length === 0 && currentNotes.length === 0 && pinnedFolders.length === 0 && pinnedNotes.length === 0) {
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
              ${currentFolders.map((f) => renderCardHtml(f, "folder", false)).join("")}
            </div>
          </section>
        `;
      }
      if (currentNotes.length > 0) {
        bodyHtml += `
          <section class="section-block">
            <h2 class="section-heading">Notes</h2>
            <div class="items-container ${viewClass}">
              ${currentNotes.map((n) => renderCardHtml(n, "note", false)).join("")}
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
    if (type === "folder") {
      await restoreFolder(uid, id, store.folders);
    } else {
      await restoreNote(uid, id, store.folders, item.folderId);
    }
    return;
  }

  const execute = async () => {
    if (type === "folder") {
      if (action === "pin") {
        await togglePinFolder(uid, id, item.isPinned);
      } else if (action === "rename") {
        openInputModal({
          title: "Rename folder",
          label: "Folder name",
          placeholder: "Enter folder name",
          initialValue: item.name,
          submitText: "Save",
          onSubmit: (newName) => renameFolder(uid, id, newName)
        });
      } else if (action === "move") {
        const excludeIds = getDescendantFolderIds(id);
        excludeIds.add(id);
        openMoveModal({
          itemTitle: item.name,
          currentParentId: item.parentId,
          excludeIds,
          onConfirm: (targetId) => moveFolder(uid, id, targetId)
        });
      } else if (action === "trash") {
        await trashFolder(uid, id);
      } else if (action === "delete-forever") {
        openConfirmModal({
          title: "Delete folder permanently?",
          message: `"${item.name}" and everything inside it will be erased forever.`,
          confirmText: "Delete forever",
          onConfirm: () => permanentlyDeleteFolder(uid, id, store.folders, store.notes)
        });
      }
    } else {
      if (action === "pin") {
        await togglePinNote(uid, id, item.isPinned);
      } else if (action === "rename") {
        openInputModal({
          title: "Rename note",
          label: "Note title",
          placeholder: "Enter note title",
          initialValue: item.title,
          submitText: "Save",
          onSubmit: (newTitle) => renameNote(uid, id, newTitle)
        });
      } else if (action === "move") {
        openMoveModal({
          itemTitle: item.title,
          currentParentId: item.folderId,
          excludeIds: new Set(),
          onConfirm: (targetId) => moveNote(uid, id, targetId)
        });
      } else if (action === "trash") {
        await trashNote(uid, id);
      } else if (action === "delete-forever") {
        openConfirmModal({
          title: "Delete note permanently?",
          message: `"${item.title}" cannot be recovered after deletion.`,
          confirmText: "Delete forever",
          onConfirm: () => permanentlyDeleteNote(uid, id)
        });
      }
    }
  };

  runWithUnlockCheck(item, type, execute);
}

export function initHomeView({ onOpenNote, onNavigateFolder, onToggleTrash }) {
  onOpenNoteCallback = onOpenNote;
  onNavigateFolderCallback = onNavigateFolder;
  onToggleTrashCallback = onToggleTrash;

  const container = document.getElementById("home-view");
  subscribe(renderWorkspace);

  // Close open 3-dots popup or FAB menu when clicking anywhere outside them (body, topbar, margins)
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

  // Escape key closes open popups or modals on laptop
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    closeHomeMenus();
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
        onSubmit: (name) => createFolder(store.user.uid, name, store.currentFolderId)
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

    // If a popup menu is open, clicking any card or area closes it first instead of opening the item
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
