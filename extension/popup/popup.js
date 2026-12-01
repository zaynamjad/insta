import { buildViewUrl, parseInput, parseInstagramUrl } from "../src/lib.js";

// Firefox's promise-returning namespace is `browser`; Chrome and Edge return promises from `chrome` (Manifest V3).
const api = globalThis.browser ?? globalThis.chrome;

for (const element of document.querySelectorAll("[data-i18n]")) {
  const text = api.i18n.getMessage(element.dataset.i18n);
  if (text) element.textContent = text;
}

const form = document.getElementById("search");
const input = document.getElementById("query");
const error = document.getElementById("error");
const current = document.getElementById("current");

async function view(query) {
  await api.tabs.create({ url: buildViewUrl(query) });
  window.close();
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const target = parseInput(input.value);
  error.hidden = Boolean(target);
  if (target) view(target.query);
  else input.focus();
});

input.addEventListener("input", () => {
  error.hidden = true;
});

// If the tab being looked at is an Instagram profile or post, offer it in one click. Opening the popup grants
// "activeTab", which is what lets us read that one tab's address; no other page is ever read.
async function offerCurrentTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  const target = tab?.url ? parseInstagramUrl(tab.url) : null;
  if (!target) return;
  current.textContent = api.i18n.getMessage("viewCurrent", [target.label]) || `View ${target.label}`;
  current.addEventListener("click", () => view(target.query));
  current.hidden = false;
}

// The "Anonymous viewing" switch. The scripts on instagram.com follow this stored choice; it is on until turned off.
const toggle = document.getElementById("anonymous");
const state = document.getElementById("anonymous-state");

function showAnonymous(on) {
  toggle.setAttribute("aria-checked", String(on));
  state.textContent = on ? api.i18n.getMessage("enabled") : api.i18n.getMessage("disabled");
  state.classList.toggle("on", on);
  toggle.disabled = false;
}

toggle.addEventListener("click", async () => {
  const on = toggle.getAttribute("aria-checked") !== "true";
  await api.storage.local.set({ anonymousViewing: on });
  showAnonymous(on);
});

// If the setting can't be read, the switch stays greyed out rather than showing a state that may be wrong.
api.storage.local
  .get("anonymousViewing")
  .then((stored) => showAnonymous(stored.anonymousViewing !== false))
  .catch(() => {});

offerCurrentTab().catch(() => {});
input.focus();
