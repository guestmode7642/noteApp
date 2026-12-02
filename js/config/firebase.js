import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

// Paste your own Firebase project config here
const firebaseConfig = {

    apiKey: "AIzaSyCOCAbj_AhQ1jBi4l0pPUY2w7fDZDLXjCU",

    authDomain: "noteapp7642.firebaseapp.com",

    projectId: "noteapp7642",

    storageBucket: "noteapp7642.firebasestorage.app",

    messagingSenderId: "1018593819736",

    appId: "1:1018593819736:web:835a83c7d1e871c30b1e2d"
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);

// Enables local offline storage + automatic background sync across tabs
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: persistentMultipleTabManager()
  })
});

