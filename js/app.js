import { onUserChanged, logOut } from "./services/authService.js";
import { subscribeToFolders } from "./services/folderService.js";
import { subscribeToNotes } from "./services/noteService.js";
import { initPwa } from "./services/pwaService.js";
import { initTheme } from "./services/themeService.js";
import {
  store,
  setUser,
  setFolders,
  setNotes,
  setCurrentFolder,
  setTrashMode,
  getBlockingLock,
  resetStore
} from "./state/store.js";
import { initAuthView } from "./ui/authView.js";
import { initHomeView, closeHomeMenus } from "./ui/homeView.js";
import { initEditorView, openNoteInEditor, closeEditor } from "./ui/editorView.js";
import { openUnlockModal } from "./ui/lockModal.js";

const loadingScreen = document.getElementById("loading-screen");
const authView = document.getElementById("auth-view");
const appView = document.getElementById("app-view");
const homeView = document.getElementById("home-view");
const editorView = document.getElementById("editor-view");
const userGreeting = document.getElementById("user-greeting");
const logoutBtn = document.getElementById("logout-btn");
const syncBadge = document.getElementById("sync-badge");

let unsubFolders = null;
let unsubNotes = null;
let pendingInitialRoute = null;
let foldersReady = false;
let notesReady = false;

function detachDataListeners() {
  if (unsubFolders) { unsubFolders(); unsubFolders = null; }
  if (unsubNotes) { unsubNotes(); unsubNotes = null; }
}

function showHomeScreen() {
  editorView.classList.add("hidden");
  homeView.classList.remove("hidden");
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

function unlockChainAndRun(item, isFolder, onUnlockedAll) {
  const blocking = getBlockingLock(item, isFolder);
  if (!blocking) {
    onUnlockedAll();
    return;
  }
  openUnlockModal({
    item: blocking.item,
    type: blocking.type,
    onUnlocked: () => unlockChainAndRun(item, isFolder, onUnlockedAll)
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
    const note = store.notes.find((n) => n.id === route.noteId && !n.isTrashed);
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
        unlockChainAndRun(note, false, openRestoredNote);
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
    const folder = store.folders.find((f) => f.id === route.folderId && !f.isTrashed);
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
        unlockChainAndRun(folder, true, openRestoredFolder);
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

// Handles Android/iPhone back swipe & browser Back/Forward buttons
window.addEventListener("popstate", async (event) => {
  const modalRoot = document.getElementById("modal-root");
  if (modalRoot) modalRoot.innerHTML = "";
  closeHomeMenus();

  if (!store.user) return;

  const state = event.state || getRouteFromLocation();
  const editorIsOpen = !editorView.classList.contains("hidden");

  if (editorIsOpen && state.view !== "editor") {
    await closeEditor({ notify: false });
  }

  if (state.view === "editor" && state.noteId) {
    const note = store.notes.find((n) => n.id === state.noteId && !n.isTrashed);
    if (note && !getBlockingLock(note, false)) {
      showEditorScreen(note);
      return;
    }
    showHomeScreen();
    setCurrentFolder(null);
    return;
  }

  showHomeScreen();

  if (state.view === "trash") {
    setTrashMode(true);
    return;
  }

  let targetFolderId = state.folderId || null;
  if (targetFolderId) {
    const folder = store.folders.find((f) => f.id === targetFolderId && !f.isTrashed);
    if (!folder || getBlockingLock(folder, true)) {
      targetFolderId = null;
    }
  }
  setCurrentFolder(targetFolderId);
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

    setUser(user);
    unsubFolders = subscribeToFolders(user.uid, (folders) => {
      setFolders(folders);
      foldersReady = true;
      tryRestoreInitialRoute();
    });
    unsubNotes = subscribeToNotes(user.uid, (notes) => {
      setNotes(notes);
      notesReady = true;
      tryRestoreInitialRoute();
    });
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
