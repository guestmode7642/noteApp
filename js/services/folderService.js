import {
  collection,
  doc,
  addDoc,
  updateDoc,
  onSnapshot,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { db } from "../config/firebase.js";

function foldersCol(uid) {
  return collection(db, "users", uid, "folders");
}

function folderDoc(uid, folderId) {
  return doc(db, "users", uid, "folders", folderId);
}

export function subscribeToFolders(uid, onData) {
  return onSnapshot(foldersCol(uid), (snapshot) => {
    const folders = snapshot.docs.map((d) => ({
      id: d.id,
      ...d.data()
    }));
    folders.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    onData(folders);
  });
}

export async function createFolder(uid, name, parentId = null) {
  const now = Date.now();
  return addDoc(foldersCol(uid), {
    name: name.trim(),
    parentId,
    isPinned: false,
    isTrashed: false,
    trashedAt: null,
    lockHash: null, // Ready for Phase 3 PIN locks
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    updatedAtMs: now
  });
}

export async function renameFolder(uid, folderId, newName) {
  return updateDoc(folderDoc(uid, folderId), {
    name: newName.trim(),
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function moveFolder(uid, folderId, newParentId) {
  return updateDoc(folderDoc(uid, folderId), {
    parentId: newParentId || null,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function togglePinFolder(uid, folderId, currentPinned) {
  return updateDoc(folderDoc(uid, folderId), {
    isPinned: !currentPinned,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function trashFolder(uid, folderId) {
  return updateDoc(folderDoc(uid, folderId), {
    isTrashed: true,
    isPinned: false,
    trashedAt: Date.now(),
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function restoreFolder(uid, folderId, allFolders) {
  const folder = allFolders.find((f) => f.id === folderId);
  const parent = folder?.parentId
    ? allFolders.find((f) => f.id === folder.parentId)
    : null;

  // If the original parent folder was deleted/trashed, restore safely to Home
  const safeParentId = parent && !parent.isTrashed ? parent.id : null;

  return updateDoc(folderDoc(uid, folderId), {
    isTrashed: false,
    trashedAt: null,
    parentId: safeParentId,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

// Permanently removes a folder along with all nested subfolders and notes inside it
export async function permanentlyDeleteFolder(uid, folderId, allFolders, allNotes) {
  const folderIdsToDelete = new Set([folderId]);
  const queue = [folderId];

  while (queue.length > 0) {
    const id = queue.shift();
    for (const f of allFolders) {
      if (f.parentId === id && !folderIdsToDelete.has(f.id)) {
        folderIdsToDelete.add(f.id);
        queue.push(f.id);
      }
    }
  }

  const notesToDelete = allNotes.filter((n) => folderIdsToDelete.has(n.folderId));
  const refsToDelete = [];

  folderIdsToDelete.forEach((id) => {
    refsToDelete.push(doc(db, "users", uid, "folders", id));
  });
  notesToDelete.forEach((n) => {
    refsToDelete.push(doc(db, "users", uid, "notes", n.id));
  });

  const BATCH_LIMIT = 450;
  for (let i = 0; i < refsToDelete.length; i += BATCH_LIMIT) {
    const batch = writeBatch(db);
    refsToDelete.slice(i, i + BATCH_LIMIT).forEach((ref) => batch.delete(ref));
    const commitPromise = batch.commit();
    if (!navigator.onLine) {
      commitPromise.catch((err) => console.error("Offline delete sync error:", err));
    } else {
      await commitPromise;
    }
  }
}

export async function setFolderLock(uid, folderId, lockHash) {
  return updateDoc(folderDoc(uid, folderId), {
    lockHash: lockHash || null,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}
