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

function resetNavHistory() {
  history.replaceState(
    { view: "home", folderId: null, noteId: null, depth: 0 },
    ""
  );
}

function pushNavState(state) {
  const nextDepth = (history.state?.depth ?? 0) + 1;
  history.pushState({ ...state, depth: nextDepth }, "");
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
  }
}

// Handles Android/iPhone back swipe & browser Back/Forward buttons
window.addEventListener("popstate", async (event) => {
  const modalRoot = document.getElementById("modal-root");
  if (modalRoot) modalRoot.innerHTML = "";
  closeHomeMenus();

  if (!store.user) return;

  const state = event.state || { view: "home", folderId: null, noteId: null };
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
  resetStore();
  resetNavHistory();
  await logOut();
});

onUserChanged((user) => {
  loadingScreen.classList.add("hidden");
  detachDataListeners();

  if (user) {
    const label = user.displayName || user.email;
    userGreeting.textContent = `Hi, ${label}`;
    authView.classList.add("hidden");
    appView.classList.remove("hidden");
    showHomeScreen();
    resetNavHistory();

    setUser(user);
    unsubFolders = subscribeToFolders(user.uid, setFolders);
    unsubNotes = subscribeToNotes(user.uid, setNotes);
  } else {
    resetStore();
    showHomeScreen();
    resetNavHistory();
    appView.classList.add("hidden");
    authView.classList.remove("hidden");
  }
});
