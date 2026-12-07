import { store, unlockItem, lockItem } from "../state/store.js";
import { verifyAccountPassword, getFriendlyAuthError } from "../services/authService.js";
import { setFolderLock } from "../services/folderService.js";
import { setNoteLock } from "../services/noteService.js";

function escapeHtml(str = "") {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function hashPinFallback(pin) {
  const input = `nv_lock_v1:${pin}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fb_${(hash >>> 0).toString(16)}`;
}

// Uses SHA-256 on HTTPS/localhost, with a safe fallback for local LAN testing
export async function hashPin(pin) {
  const input = `nv_lock_v1:${pin}`;
  if (window.crypto?.subtle) {
    const data = new TextEncoder().encode(input);
    const buf = await window.crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return hashPinFallback(pin);
}

// Matches both SHA-256 hashes and any legacy/LAN fallback (fb_) hashes seamlessly
async function verifyPinHash(pin, expectedHash) {
  if (!expectedHash) return false;
  if (expectedHash.startsWith("fb_")) {
    return hashPinFallback(pin) === expectedHash;
  }
  const enteredHash = await hashPin(pin);
  return enteredHash === expectedHash;
}

// Non-blocking write: Firestore commits locally immediately and syncs in background
function saveLockHash(type, itemId, lockHash) {
  const uid = store.user.uid;
  const writePromise =
    type === "folder"
      ? setFolderLock(uid, itemId, lockHash)
      : setNoteLock(uid, itemId, lockHash);

  writePromise.catch((err) => console.error("Lock sync error:", err));
}

function getItemLabel(item, type) {
  return type === "folder" ? item.name : item.title;
}

// Opens the Reset Lock modal (requires main account login password)
export function openResetLockModal({ item, type, onResetDone, onCancel }) {
  const modalRoot = document.getElementById("modal-root");
  const label = getItemLabel(item, type);

  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="active-modal">
      <div class="modal-card">
        <h3>Reset lock for "${escapeHtml(label)}"</h3>
        <p class="modal-subtext">
          Enter your main NoteVault account password to remove this ${type}'s lock.
        </p>
        <div id="lock-error" class="alert alert-error hidden"></div>
        <form id="reset-lock-form" class="auth-form">
          <div class="field">
            <label for="account-password-input">Account password</label>
            <input id="account-password-input" type="password" placeholder="Your login password" required autocomplete="current-password" />
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Cancel</button>
            <button type="submit" class="btn btn-primary" id="reset-submit-btn">Verify &amp; Remove Lock</button>
          </div>
        </form>
      </div>
    </div>
  `;

  const close = () => { modalRoot.innerHTML = ""; };
  const cancel = () => {
    close();
    if (onCancel) onCancel();
  };

  const input = document.getElementById("account-password-input");
  const errorBox = document.getElementById("lock-error");
  const submitBtn = document.getElementById("reset-submit-btn");
  input.focus();

  document.getElementById("modal-cancel-btn").addEventListener("click", cancel);
  document.getElementById("active-modal").addEventListener("click", (e) => {
    if (e.target.id === "active-modal") cancel();
  });

  document.getElementById("reset-lock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.classList.add("hidden");

    if (!navigator.onLine) {
      errorBox.textContent = "Connect to the internet to verify your account password and reset this lock.";
      errorBox.classList.remove("hidden");
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = "Verifying...";

    try {
      await verifyAccountPassword(input.value);
      saveLockHash(type, item.id, null);
      unlockItem(item.id);
      close();
      if (onResetDone) onResetDone();
    } catch (err) {
      errorBox.textContent = getFriendlyAuthError(err);
      errorBox.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Verify & Remove Lock";
    }
  });
}

// Prompts for PIN/password to unlock a locked folder or note
export function openUnlockModal({ item, type, onUnlocked, onCancel }) {
  const modalRoot = document.getElementById("modal-root");
  const label = getItemLabel(item, type);

  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="active-modal">
      <div class="modal-card">
        <h3>🔒 Unlock "${escapeHtml(label)}"</h3>
        <p class="modal-subtext">This ${type} is protected. Enter its PIN or password to continue.</p>
        <div id="lock-error" class="alert alert-error hidden"></div>
        <form id="unlock-form" class="auth-form">
          <div class="field">
            <label for="unlock-pin-input">PIN / Password</label>
            <input id="unlock-pin-input" type="password" placeholder="Enter PIN or password" required />
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Cancel</button>
            <button type="submit" class="btn btn-primary" id="unlock-submit-btn">Unlock</button>
          </div>
        </form>
        <div class="modal-footer-link">
          <button type="button" class="link-btn" id="forgot-pin-btn">Forgot PIN? Reset with account password</button>
        </div>
      </div>
    </div>
  `;

  const close = () => { modalRoot.innerHTML = ""; };
  const cancel = () => {
    close();
    if (onCancel) onCancel();
  };

  const input = document.getElementById("unlock-pin-input");
  const errorBox = document.getElementById("lock-error");
  const submitBtn = document.getElementById("unlock-submit-btn");
  input.focus();

  document.getElementById("modal-cancel-btn").addEventListener("click", cancel);
  document.getElementById("active-modal").addEventListener("click", (e) => {
    if (e.target.id === "active-modal") cancel();
  });

  document.getElementById("forgot-pin-btn").addEventListener("click", () => {
    openResetLockModal({ item, type, onResetDone: onUnlocked, onCancel });
  });

  document.getElementById("unlock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.classList.add("hidden");
    submitBtn.disabled = true;

    try {
      const ok = await verifyPinHash(input.value, item.lockHash);
      if (!ok) {
        errorBox.textContent = "Incorrect PIN or password. Try again.";
        errorBox.classList.remove("hidden");
        input.select();
        return;
      }

      unlockItem(item.id);
      close();
      if (onUnlocked) onUnlocked();
    } catch (err) {
      console.error("Unlock error:", err);
      errorBox.textContent = "Could not verify PIN. Try again.";
      errorBox.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  });
}

// Set a new lock, or Change / Remove an existing lock
export function openManageLockModal({ item, type, onChanged }) {
  const modalRoot = document.getElementById("modal-root");
  const label = getItemLabel(item, type);
  const alreadyLocked = Boolean(item.lockHash);

  if (!alreadyLocked) {
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="active-modal">
        <div class="modal-card">
          <h3>🔒 Lock "${escapeHtml(label)}"</h3>
          <p class="modal-subtext">
            Set a PIN or password (at least 4 characters). You can reset it anytime using your account password.
          </p>
          <div id="lock-error" class="alert alert-error hidden"></div>
          <form id="set-lock-form" class="auth-form">
            <div class="field">
              <label for="new-pin-input">PIN / Password</label>
              <input id="new-pin-input" type="password" placeholder="e.g. 1234 or secret" required />
            </div>
            <div class="field">
              <label for="confirm-pin-input">Confirm PIN / Password</label>
              <input id="confirm-pin-input" type="password" placeholder="Re-enter to confirm" required />
            </div>
            <div class="modal-actions">
              <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Cancel</button>
              <button type="submit" class="btn btn-primary" id="set-lock-submit-btn">Set Lock</button>
            </div>
          </form>
        </div>
      </div>
    `;

    const close = () => { modalRoot.innerHTML = ""; };
    const pinInput = document.getElementById("new-pin-input");
    const confirmInput = document.getElementById("confirm-pin-input");
    const errorBox = document.getElementById("lock-error");
    const submitBtn = document.getElementById("set-lock-submit-btn");
    pinInput.focus();

    document.getElementById("modal-cancel-btn").addEventListener("click", close);
    document.getElementById("active-modal").addEventListener("click", (e) => {
      if (e.target.id === "active-modal") close();
    });

    document.getElementById("set-lock-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      errorBox.classList.add("hidden");

      const pin = pinInput.value;
      if (pin.length < 4) {
        errorBox.textContent = "Use at least 4 characters for the PIN/password.";
        errorBox.classList.remove("hidden");
        return;
      }
      if (pin !== confirmInput.value) {
        errorBox.textContent = "PINs do not match.";
        errorBox.classList.remove("hidden");
        return;
      }

      submitBtn.disabled = true;
      try {
        const hash = await hashPin(pin);
        saveLockHash(type, item.id, hash);
        lockItem(item.id);
        close();
        if (onChanged) onChanged();
      } catch (err) {
        console.error("Set lock error:", err);
        errorBox.textContent = "Could not set lock. Please try again.";
        errorBox.classList.remove("hidden");
      } finally {
        submitBtn.disabled = false;
      }
    });
    return;
  }

  // Already locked -> let user Change PIN or Remove Lock
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="active-modal">
      <div class="modal-card">
        <h3>Manage lock for "${escapeHtml(label)}"</h3>
        <p class="modal-subtext">Verify the current PIN to change or remove the lock.</p>
        <div id="lock-error" class="alert alert-error hidden"></div>
        <form id="manage-lock-form" class="auth-form">
          <div class="field">
            <label for="current-pin-input">Current PIN / Password</label>
            <input id="current-pin-input" type="password" placeholder="Enter current PIN" required />
          </div>
          <div class="field">
            <label for="replace-pin-input">New PIN / Password (leave blank to remove lock)</label>
            <input id="replace-pin-input" type="password" placeholder="Optional new PIN" />
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-ghost" id="modal-cancel-btn">Cancel</button>
            <button type="button" class="btn btn-ghost" id="remove-lock-btn" style="color: var(--danger-text);">Remove Lock</button>
            <button type="submit" class="btn btn-primary" id="update-lock-submit-btn">Update PIN</button>
          </div>
        </form>
        <div class="modal-footer-link">
          <button type="button" class="link-btn" id="forgot-pin-btn">Forgot PIN? Reset with account password</button>
        </div>
      </div>
    </div>
  `;

  const close = () => { modalRoot.innerHTML = ""; };
  const currentInput = document.getElementById("current-pin-input");
  const replaceInput = document.getElementById("replace-pin-input");
  const errorBox = document.getElementById("lock-error");
  const removeBtn = document.getElementById("remove-lock-btn");
  const updateBtn = document.getElementById("update-lock-submit-btn");
  currentInput.focus();

  document.getElementById("modal-cancel-btn").addEventListener("click", close);
  document.getElementById("active-modal").addEventListener("click", (e) => {
    if (e.target.id === "active-modal") close();
  });

  document.getElementById("forgot-pin-btn").addEventListener("click", () => {
    openResetLockModal({ item, type, onResetDone: onChanged });
  });

  removeBtn.addEventListener("click", async () => {
    errorBox.classList.add("hidden");
    removeBtn.disabled = true;
    updateBtn.disabled = true;
    try {
      const ok = await verifyPinHash(currentInput.value, item.lockHash);
      if (!ok) {
        errorBox.textContent = "Current PIN is incorrect.";
        errorBox.classList.remove("hidden");
        return;
      }
      saveLockHash(type, item.id, null);
      unlockItem(item.id);
      close();
      if (onChanged) onChanged();
    } catch (err) {
      console.error("Remove lock error:", err);
      errorBox.textContent = "Could not remove lock. Try again.";
      errorBox.classList.remove("hidden");
    } finally {
      removeBtn.disabled = false;
      updateBtn.disabled = false;
    }
  });

  document.getElementById("manage-lock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.classList.add("hidden");
    removeBtn.disabled = true;
    updateBtn.disabled = true;

    try {
      const ok = await verifyPinHash(currentInput.value, item.lockHash);
      if (!ok) {
        errorBox.textContent = "Current PIN is incorrect.";
        errorBox.classList.remove("hidden");
        return;
      }

      const newPin = replaceInput.value;
      if (!newPin) {
        saveLockHash(type, item.id, null);
        unlockItem(item.id);
        close();
        if (onChanged) onChanged();
        return;
      }
      if (newPin.length < 4) {
        errorBox.textContent = "New PIN must be at least 4 characters.";
        errorBox.classList.remove("hidden");
        return;
      }

      const newHash = await hashPin(newPin);
      saveLockHash(type, item.id, newHash);
      lockItem(item.id);
      close();
      if (onChanged) onChanged();
    } catch (err) {
      console.error("Update lock error:", err);
      errorBox.textContent = "Could not update lock. Try again.";
      errorBox.classList.remove("hidden");
    } finally {
      removeBtn.disabled = false;
      updateBtn.disabled = false;
    }
  });
}
