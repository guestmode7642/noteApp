import { initTheme } from "./services/themeService.js";
import { initPwa } from "./services/pwaService.js";
import { onUserChanged, logOut } from "./services/authService.js";
import { subscribeToFolders } from "./services/folderService.js";
import { subscribeToNotes } from "./services/noteService.js";
import { setUser, setFolders, setNotes, resetStore } from "./state/store.js";
import { initAuthView } from "./ui/authView.js";
import { initHomeView } from "./ui/homeView.js";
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
  onOpenNote: (note) => showEditorScreen(note)
});
initEditorView({
  onClose: () => showHomeScreen()
});

logoutBtn.addEventListener("click", async () => {
  await closeEditor();
  detachDataListeners();
  resetStore();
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

    setUser(user);
    unsubFolders = subscribeToFolders(user.uid, setFolders);
    unsubNotes = subscribeToNotes(user.uid, setNotes);
  } else {
    resetStore();
    showHomeScreen();
    appView.classList.add("hidden");
    authView.classList.remove("hidden");
  }
});
