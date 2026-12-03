const STORAGE_KEY = "nv_theme";
const THEME_COLORS = {
  light: "#ffffff",
  dark: "#1e293b"
};

export function getActiveTheme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function applyTheme(theme, persist = false) {
  document.documentElement.dataset.theme = theme;

  if (persist) {
    localStorage.setItem(STORAGE_KEY, theme);
  }

  // Keep Android/iOS PWA status bar synced with the theme
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", THEME_COLORS[theme]);
  }

  // Update every theme toggle button on screen
  document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
    const isDark = theme === "dark";
    btn.textContent = isDark ? "☀️" : "🌙";
    btn.title = isDark ? "Switch to light mode" : "Switch to dark mode";
    btn.setAttribute("aria-label", btn.title);
  });
}

export function toggleTheme() {
  const next = getActiveTheme() === "dark" ? "light" : "dark";
  applyTheme(next, true);
}

export function initTheme() {
  const saved = localStorage.getItem(STORAGE_KEY);
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const initial = saved || (media.matches ? "dark" : "light");

  applyTheme(initial, false);

  document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
    btn.addEventListener("click", toggleTheme);
  });

  // Follow OS theme changes if the user hasn't manually overridden it
  media.addEventListener("change", (e) => {
    if (!localStorage.getItem(STORAGE_KEY)) {
      applyTheme(e.matches ? "dark" : "light", false);
    }
  });
}
