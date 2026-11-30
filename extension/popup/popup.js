import { buildViewUrl, parseInput, parseInstagramUrl } from "../src/lib.js";

for (const element of document.querySelectorAll("[data-i18n]")) {
  const text = chrome.i18n.getMessage(element.dataset.i18n);
  if (text) element.textContent = text;
}

const form = document.getElementById("search");
const input = document.getElementById("query");
const error = document.getElementById("error");
const current = document.getElementById("current");

async function view(query) {
  await chrome.tabs.create({ url: buildViewUrl(query) });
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
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const target = tab?.url ? parseInstagramUrl(tab.url) : null;
  if (!target) return;
  current.textContent = chrome.i18n.getMessage("viewCurrent", [target.label]) || `View ${target.label}`;
  current.addEventListener("click", () => view(target.query));
  current.hidden = false;
}

offerCurrentTab().catch(() => {});
input.focus();
