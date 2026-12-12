const listeners = new Set();

export const store = {
  user: null,
  folders: [],
  notes: [],
  currentFolderId: null,
  searchQuery: "",
  viewMode: localStorage.getItem("nv_view_mode") || "grid",
  showTrash: false,
  unlockedIds: new Set() // Session-only unlocked folder/note IDs
};

function notify() {
  listeners.forEach((fn) => fn(store));
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setUser(user) {
  store.user = user;
  notify();
}

export function setFolders(folders) {
  store.folders = folders;
  if (store.currentFolderId) {
    const active = folders.find((f) => f.id === store.currentFolderId);
    if (!active || isEffectivelyTrashed(active, true)) {
      store.currentFolderId = null;
    }
  }
  notify();
}

export function setNotes(notes) {
  store.notes = notes;
  notify();
}

export function setCurrentFolder(folderId) {
  store.currentFolderId = folderId;
  store.showTrash = false;
  store.searchQuery = "";
  notify();
}

export function setSearchQuery(query) {
  store.searchQuery = query;
  notify();
}

export function setViewMode(mode) {
  store.viewMode = mode;
  localStorage.setItem("nv_view_mode", mode);
  notify();
}

export function setTrashMode(enabled) {
  store.showTrash = enabled;
  if (enabled) {
    store.searchQuery = "";
  }
  notify();
}

export function unlockItem(id) {
  store.unlockedIds.add(id);
  notify();
}

export function lockItem(id) {
  store.unlockedIds.delete(id);
  notify();
}

export function lockAllItems() {
  store.unlockedIds.clear();
  notify();
}

export function resetStore() {
  store.user = null;
  store.folders = [];
  store.notes = [];
  store.currentFolderId = null;
  store.searchQuery = "";
  store.showTrash = false;
  store.unlockedIds.clear();
  notify();
}

export function getFolderPath(folderId) {
  const path = [];
  let currentId = folderId;
  const visited = new Set();

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const folder = store.folders.find((f) => f.id === currentId);
    if (!folder) break;
    path.unshift(folder);
    currentId = folder.parentId;
  }
  return path;
}

export function isEffectivelyTrashed(item, isFolder = false) {
  if (item.isTrashed) return true;
  let parentId = isFolder ? item.parentId : item.folderId;
  const visited = new Set();

  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = store.folders.find((f) => f.id === parentId);
    if (!parent) return false;
    if (parent.isTrashed) return true;
    parentId = parent.parentId;
  }
  return false;
}

// Checks if the item or any ancestor folder has a lock that hasn't been unlocked yet this session
export function getBlockingLock(item, isFolder = false) {
  const chain = [];
  let parentId = isFolder ? item.parentId : item.folderId;
  const visited = new Set();

  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = store.folders.find((f) => f.id === parentId);
    if (!parent) break;
    chain.unshift({ type: "folder", item: parent });
    parentId = parent.parentId;
  }

  chain.push({ type: isFolder ? "folder" : "note", item });

  for (const entry of chain) {
    if (entry.item.lockHash && !store.unlockedIds.has(entry.item.id)) {
      return entry;
    }
  }
  return null;
}

export function getDescendantFolderIds(folderId) {
  const result = new Set();
  const queue = [folderId];

  while (queue.length > 0) {
    const id = queue.shift();
    for (const f of store.folders) {
      if (f.parentId === id && !result.has(f.id)) {
        result.add(f.id);
        queue.push(f.id);
      }
    }
  }
  return result;
}

export function getFolderItemCount(folderId) {
  const subFolders = store.folders.filter(
    (f) => f.parentId === folderId && !f.isTrashed
  ).length;
  const childNotes = store.notes.filter(
    (n) => n.folderId === folderId && !n.isTrashed
  ).length;
  return subFolders + childNotes;
}
