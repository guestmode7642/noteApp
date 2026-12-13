import { onUserChanged, logOut } from "./services/authService.js";
import { subscribeToFolders } from "./services/folderService.js";
import { subscribeToNotes } from "./services/noteService.js";
import { initPwa } from "./services/pwaService.js";
import { initTheme } from "./services/themeService.js";
import {
  store,
  subscribe,
  setUser,
  setFolders,
  setNotes,
  setCurrentFolder,
  setTrashMode,
  isEffectivelyTrashed,
  getBlockingLock,
  lockAllItems,
  resetStore
} from "./state/store.js";
import { initAuthView } from "./ui/authView.js";
import { initHomeView, closeHomeMenus, renderHomeIfNeeded, showToast } from "./ui/homeView.js";
import {
  initEditorView,
  openNoteInEditor,
  closeEditor,
  hasUnsavedEditorChanges,
  getActiveEditorNoteId,
  promptUnsavedChanges,
  clearAllLocalDrafts,
  clearLockedLocalDrafts
} from "./ui/editorView.js";
import { openUnlockModal } from "./ui/lockModal.js";

const loadingScreen = document.getElementById("loading-screen");
const authView = document.getElementById("auth-view");
const appView = document.getElementById("app-view");
const homeView = document.getElementById("home-view");
const editorView = document.getElementById("editor-view");
const userGreeting = document.getElementById("user-greeting");
const logoutBtn = document.getElementById("logout-btn");
const lockAllBtn = document.getElementById("lock-all-btn");
const syncBadge = document.getElementById("sync-badge");

let unsubFolders = null;
let unsubNotes = null;
let pendingInitialRoute = null;
let foldersReady = false;
let notesReady = false;
let popstateToken = 0;

function detachDataListeners() {
  if (unsubFolders) { unsubFolders(); unsubFolders = null; }
  if (unsubNotes) { unsubNotes(); unsubNotes = null; }
}

function showHomeScreen() {
  editorView.classList.add("hidden");
  homeView.classList.remove("hidden");
  renderHomeIfNeeded();
}

function showEditorScreen(note) {
  homeView.classList.add("hidden");
  editorView.classList.remove("hidden");
  openNoteInEditor(note);
}

function buildRouteHash(state) {
  const base = `${window.location.pathname}${window.location.search}`;
  if (state.view === "editor" && state.noteId) {
    return `${base}#note=${encodeURIComponent(state.noteId)}`;
  }
  if (state.view === "trash") {
    return `${base}#trash`;
  }
  if (state.folderId) {
    return `${base}#folder=${encodeURIComponent(state.folderId)}`;
  }
  return base;
}

function getRouteFromLocation() {
  const hash = window.location.hash || "";
  if (hash.startsWith("#note=")) {
    const noteId = decodeURIComponent(hash.slice(6));
    if (noteId) {
      return { view: "editor", folderId: history.state?.folderId || null, noteId };
    }
  }
  if (hash === "#trash") {
    return { view: "trash", folderId: history.state?.folderId || null, noteId: null };
  }
  if (hash.startsWith("#folder=")) {
    const folderId = decodeURIComponent(hash.slice(8));
    if (folderId) {
      return { view: "home", folderId, noteId: null };
    }
  }
  if (history.state?.view) {
    return history.state;
  }
  return { view: "home", folderId: null, noteId: null };
}

function resetNavHistory() {
  const baseState = { view: "home", folderId: null, noteId: null, depth: 0 };
  history.replaceState(baseState, "", buildRouteHash(baseState));
}

function replaceNavState(state) {
  const depth = history.state?.depth ?? 0;
  history.replaceState({ ...state, depth }, "", buildRouteHash(state));
}

function pushNavState(state) {
  const nextDepth = (history.state?.depth ?? 0) + 1;
  history.pushState({ ...state, depth: nextDepth }, "", buildRouteHash(state));
}

function unlockChainAndRun(item, isFolder, onUnlockedAll, onCancel) {
  const blocking = getBlockingLock(item, isFolder);
  if (!blocking) {
    onUnlockedAll();
    return;
  }
  openUnlockModal({
    item: blocking.item,
    type: blocking.type,
    onUnlocked: () => unlockChainAndRun(item, isFolder, onUnlockedAll, onCancel),
    onCancel
  });
}

function tryRestoreInitialRoute() {
  if (!pendingInitialRoute || !foldersReady || !notesReady || !store.user) return;

  const route = pendingInitialRoute;
  pendingInitialRoute = null;

  const label = store.user.displayName || store.user.email;
  userGreeting.textContent = `Hi, ${label}`;
  loadingScreen.classList.add("hidden");
  authView.classList.add("hidden");
  appView.classList.remove("hidden");
  syncTopbarHeight();

  const depth = history.state?.depth ?? 0;

  if (route.view === "editor" && route.noteId) {
    const note = store.notes.find((n) => n.id === route.noteId && !isEffectivelyTrashed(n, false));
    if (note) {
      const parentFolder = note.folderId
        ? store.folders.find((f) => f.id === note.folderId && !f.isTrashed)
        : null;
      const safeFolderId = parentFolder ? parentFolder.id : null;

      const openRestoredNote = () => {
        setCurrentFolder(safeFolderId);
        history.replaceState(
          { view: "editor", folderId: safeFolderId, noteId: note.id, depth },
          "",
          buildRouteHash({ view: "editor", noteId: note.id })
        );
        showEditorScreen(note);
      };

      if (getBlockingLock(note, false)) {
        showHomeScreen();
        setCurrentFolder(null);
        unlockChainAndRun(note, false, openRestoredNote, () => {
          showHomeScreen();
          setCurrentFolder(null);
          resetNavHistory();
        });
      } else {
        openRestoredNote();
      }
      return;
    }
  }

  if (route.view === "trash") {
    showHomeScreen();
    history.replaceState(
      { view: "trash", folderId: route.folderId || null, noteId: null, depth },
      "",
      buildRouteHash({ view: "trash" })
    );
    setTrashMode(true);
    return;
  }

  if (route.folderId) {
    const folder = store.folders.find((f) => f.id === route.folderId && !isEffectivelyTrashed(f, true));
    if (folder) {
      const openRestoredFolder = () => {
        showHomeScreen();
        history.replaceState(
          { view: "home", folderId: folder.id, noteId: null, depth },
          "",
          buildRouteHash({ view: "home", folderId: folder.id })
        );
        setCurrentFolder(folder.id);
      };

      if (getBlockingLock(folder, true)) {
        showHomeScreen();
        setCurrentFolder(null);
        unlockChainAndRun(folder, true, openRestoredFolder, () => {
          showHomeScreen();
          setCurrentFolder(null);
          resetNavHistory();
        });
      } else {
        openRestoredFolder();
      }
      return;
    }
  }

  showHomeScreen();
  setCurrentFolder(null);
  resetNavHistory();
}

function navigateToFolder(folderId) {
  const targetId = folderId || null;
  const alreadyHere =
    editorView.classList.contains("hidden") &&
    !store.showTrash &&
    store.currentFolderId === targetId;

  if (alreadyHere) return;

  pushNavState({ view: "home", folderId: targetId, noteId: null });
  setCurrentFolder(targetId);
}

function toggleTrashView() {
  if (store.showTrash) {
    if (history.state?.view === "trash" && (history.state?.depth ?? 0) > 0) {
      history.back();
    } else {
      setTrashMode(false);
      replaceNavState({ view: "home", folderId: store.currentFolderId, noteId: null });
    }
  } else {
    pushNavState({ view: "trash", folderId: store.currentFolderId, noteId: null });
    setTrashMode(true);
  }
}

function openNoteWithHistory(note) {
  pushNavState({
    view: "editor",
    folderId: store.currentFolderId,
    noteId: note.id
  });
  showEditorScreen(note);
}

function handleEditorCloseButton() {
  showHomeScreen();
  if (history.state?.view === "editor" && (history.state?.depth ?? 0) > 0) {
    history.back();
  } else {
    replaceNavState({ view: "home", folderId: store.currentFolderId, noteId: null });
  }
}

// Handles Android/iPhone back swipe & browser Back/Forward buttons cleanly without races
window.addEventListener("popstate", async (event) => {
  const myToken = ++popstateToken;
  closeHomeMenus();

  if (!store.user) return;

  const state = event.state || getRouteFromLocation();
  const editorIsOpen = !editorView.classList.contains("hidden");

  if (editorIsOpen && state.view !== "editor" && hasUnsavedEditorChanges()) {
    const noteId = getActiveEditorNoteId();
    const editorState = {
      view: "editor",
      folderId: store.currentFolderId,
      noteId,
      depth: (state.depth ?? 0) + 1
    };
    history.pushState(editorState, "", buildRouteHash(editorState));

    promptUnsavedChanges({
      onDiscard: async () => {
        await closeEditor({ notify: false, save: false });
        history.back();
      },
      onSaveAndLeave: async () => {
        await closeEditor({ notify: false, save: true });
        history.back();
      }
    });
    return;
  }

  const modalRoot = document.getElementById("modal-root");
  if (modalRoot) modalRoot.innerHTML = "";

  if (editorIsOpen && state.view !== "editor") {
    await closeEditor({ notify: false, save: false });
    if (myToken !== popstateToken) return;
  }

  if (state.view === "editor" && state.noteId) {
    const note = store.notes.find((n) => n.id === state.noteId && !isEffectivelyTrashed(n, false));
    if (note && !getBlockingLock(note, false)) {
      showEditorScreen(note);
      return;
    }
    showHomeScreen();
    setCurrentFolder(null);
    replaceNavState({ view: "home", folderId: null, noteId: null });
    return;
  }

  showHomeScreen();

  if (state.view === "trash") {
    setTrashMode(true);
    return;
  }

  let targetFolderId = state.folderId || null;
  if (targetFolderId) {
    const folder = store.folders.find((f) => f.id === targetFolderId && !isEffectivelyTrashed(f, true));
    if (!folder || getBlockingLock(folder, true)) {
      targetFolderId = null;
      replaceNavState({ view: "home", folderId: null, noteId: null });
    }
  }
  setCurrentFolder(targetFolderId);
});

function updateLockAllButton() {
  if (!lockAllBtn) return;
  lockAllBtn.classList.toggle("hidden", store.unlockedIds.size === 0);
}

subscribe(updateLockAllButton);

if (lockAllBtn) {
  lockAllBtn.addEventListener("click", async () => {
    lockAllItems();
    const editorIsOpen = !editorView.classList.contains("hidden");
    if (editorIsOpen) {
      const hash = window.location.hash || "";
      const noteId = hash.startsWith("#note=") ? decodeURIComponent(hash.slice(6)) : null;
      const openNote = noteId ? store.notes.find((n) => n.id === noteId) : null;
      if (openNote && getBlockingLock(openNote, false)) {
        await closeEditor({ notify: false });
        showHomeScreen();
        setCurrentFolder(null);
        replaceNavState({ view: "home", folderId: null, noteId: null });
      }
    } else if (store.currentFolderId) {
      const activeFolder = store.folders.find((f) => f.id === store.currentFolderId);
      if (activeFolder && getBlockingLock(activeFolder, true)) {
        setCurrentFolder(null);
        replaceNavState({ view: "home", folderId: null, noteId: null });
      }
    }
    showToast("All locked items re-locked");
  });
}

window.addEventListener("nv:profile-updated", (e) => {
  const name = e.detail?.displayName;
  if (name && userGreeting) {
    userGreeting.textContent = `Hi, ${name}`;
  }
});

function updateNetworkBadge() {
  if (navigator.onLine) {
    syncBadge.textContent = "Online";
    syncBadge.className = "sync-badge online";
  } else {
    syncBadge.textContent = "Offline";
    syncBadge.className = "sync-badge offline";
  }
}

function syncTopbarHeight() {
  const topbar = document.querySelector(".topbar");
  if (!topbar) return;
  const h = topbar.getBoundingClientRect().height;
  if (h > 0) {
    document.documentElement.style.setProperty("--topbar-height", `${h}px`);
  }
}

const topbarEl = document.querySelector(".topbar");
if (topbarEl && typeof ResizeObserver !== "undefined") {
  new ResizeObserver(syncTopbarHeight).observe(topbarEl);
}
window.addEventListener("resize", syncTopbarHeight);
syncTopbarHeight();

window.addEventListener("online", updateNetworkBadge);
window.addEventListener("offline", updateNetworkBadge);
updateNetworkBadge();
initTheme();
initPwa();

initAuthView();
initHomeView({
  onOpenNote: openNoteWithHistory,
  onNavigateFolder: navigateToFolder,
  onToggleTrash: toggleTrashView
});
initEditorView({
  onClose: handleEditorCloseButton
});

logoutBtn.addEventListener("click", async () => {
  await closeEditor({ notify: false });
  detachDataListeners();
  pendingInitialRoute = null;
  resetStore();
  resetNavHistory();
  await logOut();
});

onUserChanged((user) => {
  detachDataListeners();

  if (user) {
    loadingScreen.classList.remove("hidden");
    authView.classList.add("hidden");
    pendingInitialRoute = getRouteFromLocation();
    foldersReady = false;
    notesReady = false;

    let showedSyncError = false;
    const handleBootError = () => {
      foldersReady = true;
      notesReady = true;
      tryRestoreInitialRoute();
      if (!showedSyncError) {
        showedSyncError = true;
        showToast("Could not sync from cloud — check your connection or permissions.", true);
      }
    };

    setUser(user);
    unsubFolders = subscribeToFolders(
      user.uid,
      (folders) => {
        setFolders(folders);
        foldersReady = true;
        tryRestoreInitialRoute();
      },
      handleBootError
    );
    unsubNotes = subscribeToNotes(
      user.uid,
      (notes) => {
        setNotes(notes);
        notesReady = true;
        tryRestoreInitialRoute();
      },
      handleBootError
    );
  } else {
    pendingInitialRoute = null;
    loadingScreen.classList.add("hidden");
    resetStore();
    showHomeScreen();
    resetNavHistory();
    appView.classList.add("hidden");
    authView.classList.remove("hidden");
  }
});
