import {
  signUp,
  signIn,
  resetPassword,
  getFriendlyAuthError
} from "../services/authService.js";

export function initAuthView() {
  const form = document.getElementById("auth-form");
  const titleEl = document.getElementById("auth-title");
  const subtitleEl = document.getElementById("auth-subtitle");
  const nameGroup = document.getElementById("name-group");
  const nameInput = document.getElementById("auth-name");
  const emailInput = document.getElementById("auth-email");
  const passwordInput = document.getElementById("auth-password");
  const submitBtn = document.getElementById("auth-submit-btn");
  const toggleBtn = document.getElementById("toggle-auth-mode-btn");
  const toggleText = document.getElementById("toggle-auth-text");
  const forgotBtn = document.getElementById("forgot-password-btn");
  const errorBox = document.getElementById("auth-error");
  const successBox = document.getElementById("auth-success");

  let isSignUpMode = false;

  function clearMessages() {
    errorBox.classList.add("hidden");
    successBox.classList.add("hidden");
  }

  function showError(msg) {
    successBox.classList.add("hidden");
    errorBox.textContent = msg;
    errorBox.classList.remove("hidden");
  }

  function showSuccess(msg) {
    errorBox.classList.add("hidden");
    successBox.textContent = msg;
    successBox.classList.remove("hidden");
  }

  function updateModeUI() {
    clearMessages();
    if (isSignUpMode) {
      titleEl.textContent = "Create your account";
      subtitleEl.textContent = "Start your private, offline-ready notes space";
      nameGroup.classList.remove("hidden");
      submitBtn.textContent = "Create Account";
      toggleText.textContent = "Already have an account?";
      toggleBtn.textContent = "Sign in";
      forgotBtn.classList.add("hidden");
      passwordInput.setAttribute("autocomplete", "new-password");
    } else {
      titleEl.textContent = "Welcome back";
      subtitleEl.textContent = "Sign in to access your private notes";
      nameGroup.classList.add("hidden");
      submitBtn.textContent = "Sign In";
      toggleText.textContent = "New here?";
      toggleBtn.textContent = "Create an account";
      forgotBtn.classList.remove("hidden");
      passwordInput.setAttribute("autocomplete", "current-password");
    }
  }

  toggleBtn.addEventListener("click", () => {
    isSignUpMode = !isSignUpMode;
    updateModeUI();
  });

  forgotBtn.addEventListener("click", async () => {
    clearMessages();
    const email = emailInput.value.trim();
    if (!email) {
      showError("Enter your email address above first, then click Forgot password.");
      return;
    }
    try {
      await resetPassword(email);
      showSuccess("Password reset link sent. Check your inbox or spam folder.");
    } catch (err) {
      showError(getFriendlyAuthError(err));
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearMessages();

    const name = nameInput.value.trim();
    const email = emailInput.value.trim();
    const password = passwordInput.value;

    if (!email || !password) {
      showError("Please enter both email and password.");
      return;
    }
    if (isSignUpMode && password.length < 6) {
      showError("Password must be at least 6 characters.");
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = isSignUpMode ? "Creating account..." : "Signing in...";

    try {
      if (isSignUpMode) {
        await signUp(name, email, password);
      } else {
        await signIn(email, password);
      }
      form.reset();
    } catch (err) {
      showError(getFriendlyAuthError(err));
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = isSignUpMode ? "Create Account" : "Sign In";
    }
  });
}
