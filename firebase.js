import { initializeApp } from "firebase/app";
import {
  getDatabase, ref, set, get, onValue, off, remove, push as fbPush
} from "firebase/database";

const firebaseConfig = {
  apiKey:            "AIzaSyBsBMUoSst15wPGQvRHeInK3QLB09-m44U",
  authDomain:        "kingdom-of-games-d373a.firebaseapp.com",
  databaseURL:       "https://kingdom-of-games-d373a-default-rtdb.firebaseio.com",
  projectId:         "kingdom-of-games-d373a",
  storageBucket:     "kingdom-of-games-d373a.firebasestorage.app",
  messagingSenderId: "489717550865",
  appId:             "1:489717550865:web:7719e2eabdc32d5fb946b0",
};

const app = initializeApp(firebaseConfig);
export const db  = getDatabase(app);

export {
  ref   as dbRef,
  set   as dbSet,
  get   as dbGet,
  onValue,
  off   as dbOff,
  remove as dbRemove,
  fbPush,
};
