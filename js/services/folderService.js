import {
  collection,
  doc,
  setDoc,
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

export function subscribeToFolders(uid, onData, onError) {
  return onSnapshot(
    foldersCol(uid),
    (snapshot) => {
      const folders = snapshot.docs.map((d) => ({
        id: d.id,
        ...d.data()
      }));
      folders.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
      onData(folders);
    },
    (err) => {
      console.error("Folders listener error:", err);
      if (onError) onError(err);
    }
  );
}

export function createFolder(uid, name, parentId = null) {
  const now = Date.now();
  const newRef = doc(foldersCol(uid));

  setDoc(newRef, {
    name: name.trim() || "Untitled folder",
    parentId,
    isPinned: false,
    isTrashed: false,
    trashedAt: null,
    lockHash: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    updatedAtMs: now
  }).catch((err) => console.error("Folder sync error:", err));

  return Promise.resolve(newRef);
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

  commitDeletesInChunks(refsToDelete);
}

export function emptyTrash(uid, allFolders, allNotes) {
  const folderIdsToDelete = new Set();
  const queue = [];

  for (const f of allFolders) {
    if (f.isTrashed && !folderIdsToDelete.has(f.id)) {
      folderIdsToDelete.add(f.id);
      queue.push(f.id);
    }
  }

  while (queue.length > 0) {
    const id = queue.shift();
    for (const f of allFolders) {
      if (f.parentId === id && !folderIdsToDelete.has(f.id)) {
        folderIdsToDelete.add(f.id);
        queue.push(f.id);
      }
    }
  }

  const refsToDelete = [];
  folderIdsToDelete.forEach((id) => {
    refsToDelete.push(doc(db, "users", uid, "folders", id));
  });

  for (const n of allNotes) {
    if (n.isTrashed || (n.folderId && folderIdsToDelete.has(n.folderId))) {
      refsToDelete.push(doc(db, "users", uid, "notes", n.id));
    }
  }

  commitDeletesInChunks(refsToDelete);
}

function commitDeletesInChunks(refsToDelete) {
  const BATCH_LIMIT = 450;
  for (let i = 0; i < refsToDelete.length; i += BATCH_LIMIT) {
    const batch = writeBatch(db);
    refsToDelete.slice(i, i + BATCH_LIMIT).forEach((ref) => batch.delete(ref));
    batch.commit().catch((err) => console.error("Delete sync error:", err));
  }
}

export async function setFolderLock(uid, folderId, lockHash) {
  return updateDoc(folderDoc(uid, folderId), {
    lockHash: lockHash || null,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}
