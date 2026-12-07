import {
  collection,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { db } from "../config/firebase.js";

function notesCol(uid) {
  return collection(db, "users", uid, "notes");
}

function noteDoc(uid, noteId) {
  return doc(db, "users", uid, "notes", noteId);
}

export function subscribeToNotes(uid, onData, onError) {
  return onSnapshot(
    notesCol(uid),
    (snapshot) => {
      const notes = snapshot.docs.map((d) => ({
        id: d.id,
        ...d.data()
      }));
      notes.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
      onData(notes);
    },
    (err) => {
      console.error("Notes listener error:", err);
      if (onError) onError(err);
    }
  );
}

export function createNote(uid, title, folderId = null) {
  const now = Date.now();
  const newRef = doc(notesCol(uid));

  setDoc(newRef, {
    title: title.trim() || "Untitled note",
    contentHtml: "",
    plainText: "",
    folderId,
    isPinned: false,
    isTrashed: false,
    trashedAt: null,
    lockHash: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    updatedAtMs: now
  }).catch((err) => console.error("Note sync error:", err));

  return Promise.resolve(newRef);
}

export async function renameNote(uid, noteId, newTitle) {
  return updateDoc(noteDoc(uid, noteId), {
    title: newTitle.trim() || "Untitled note",
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function moveNote(uid, noteId, newFolderId) {
  return updateDoc(noteDoc(uid, noteId), {
    folderId: newFolderId || null,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function togglePinNote(uid, noteId, currentPinned) {
  return updateDoc(noteDoc(uid, noteId), {
    isPinned: !currentPinned,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function trashNote(uid, noteId) {
  return updateDoc(noteDoc(uid, noteId), {
    isTrashed: true,
    isPinned: false,
    trashedAt: Date.now(),
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function restoreNote(uid, noteId, allFolders, noteFolderId) {
  const parent = noteFolderId
    ? allFolders.find((f) => f.id === noteFolderId)
    : null;
  const safeFolderId = parent && !parent.isTrashed ? parent.id : null;

  return updateDoc(noteDoc(uid, noteId), {
    isTrashed: false,
    trashedAt: null,
    folderId: safeFolderId,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function permanentlyDeleteNote(uid, noteId) {
  return deleteDoc(noteDoc(uid, noteId));
}

export async function updateNoteContent(uid, noteId, { title, contentHtml, plainText, fontSize = 16 }) {
  return updateDoc(noteDoc(uid, noteId), {
    title: title.trim() || "Untitled note",
    contentHtml,
    plainText,
    fontSize,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}

export async function setNoteLock(uid, noteId, lockHash) {
  return updateDoc(noteDoc(uid, noteId), {
    lockHash: lockHash || null,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });
}
