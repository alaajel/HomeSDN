// SPDX-License-Identifier: AGPL-3.0-only

// Dark or light: dark unless this browser chose light (kept in the browser
// only). Loaded in <head> so the page is drawn in the right colours at once.
(function () {
  let theme = "dark";
  try { theme = localStorage.getItem("theme") === "light" ? "light" : "dark"; } catch (e) { /* no storage */ }
  document.documentElement.dataset.theme = theme;
})();

window.setTheme = function (theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("theme", theme); } catch (e) { /* no storage: just this visit */ }
};
