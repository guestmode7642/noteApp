import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
  updateProfile,
  onAuthStateChanged,
  EmailAuthProvider,
  reauthenticateWithCredential
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { doc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { auth, db } from "../config/firebase.js";

export async function signUp(name, email, password) {
  const credential = await createUserWithEmailAndPassword(auth, email, password);
  const user = credential.user;

  if (name) {
    await updateProfile(user, { displayName: name });
    window.dispatchEvent(
      new CustomEvent("nv:profile-updated", { detail: { displayName: name } })
    );
  }

  // Create the user's profile document in Firestore
  await setDoc(doc(db, "users", user.uid), {
    displayName: name || email.split("@")[0],
    email: user.email,
    createdAt: serverTimestamp()
  });

  return user;
}

export async function signIn(email, password) {
  const credential = await signInWithEmailAndPassword(auth, email, password);
  return credential.user;
}

export async function logOut() {
  await signOut(auth);
}

export async function resetPassword(email) {
  await sendPasswordResetEmail(auth, email);
}

export async function verifyAccountPassword(password) {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error("No signed-in user.");
  }
  const credential = EmailAuthProvider.credential(user.email, password);
  await reauthenticateWithCredential(user, credential);
}

export function onUserChanged(callback) {
  return onAuthStateChanged(auth, callback);
}

export function getFriendlyAuthError(error) {
  console.error("Auth error:", error);
  const map = {
    "auth/invalid-email": "Please enter a valid email address.",
    "auth/user-not-found": "No account found with this email.",
    "auth/wrong-password": "Incorrect password. Try again.",
    "auth/invalid-credential": "Incorrect email or password.",
    "auth/email-already-in-use": "An account with this email already exists.",
    "auth/weak-password": "Password must be at least 6 characters.",
    "auth/operation-not-allowed": "Email/Password sign-in is not enabled in Firebase Console.",
    "auth/too-many-requests": "Too many attempts. Please wait a few minutes and try again.",
    "auth/requires-recent-login": "Please log out and sign back in to complete this action.",
    "auth/network-request-failed": "You appear to be offline. Connect to the internet to sign in."
  };
  return map[error?.code] || `Error: ${error?.code || error?.message || "Something went wrong."}`;
}
