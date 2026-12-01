// Right-click menu on Instagram: open a profile, post, reel or highlight on the website.
// Needs only the "contextMenus" permission: Chrome hands over the clicked link's address with the click.
// Also carries out the Download button's requests from instagram.com (download-buttons.js).
import { SITE_URL, buildViewUrl, downloadName, isInstagramPage, mediaUrl, parseInput, parseInstagramUrl } from "./lib.js";

const LINK_MENU = "view-link";
const PAGE_MENU = "view-page";
const INSTAGRAM = ["*://*.instagram.com/*"];

chrome.runtime.onInstalled.addListener(() => {
  // Start clean so an update never fails on an already-existing menu id.
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: LINK_MENU, title: chrome.i18n.getMessage("menuLink"), contexts: ["link"], targetUrlPatterns: INSTAGRAM });
    chrome.contextMenus.create({ id: PAGE_MENU, title: chrome.i18n.getMessage("menuPage"), contexts: ["page"], documentUrlPatterns: INSTAGRAM });
  });
});

chrome.contextMenus.onClicked.addListener((info) => {
  const target = parseInstagramUrl(info.menuItemId === LINK_MENU ? info.linkUrl : info.pageUrl);
  // Something that isn't a profile or a post (the feed, settings...) just opens the website's search box.
  chrome.tabs.create({ url: target ? buildViewUrl(target.query) : SITE_URL });
});

// The Download button: save a file from Instagram's servers, or, when the file wasn't found, open the website with
// that story or post. Only our own scripts on instagram.com may ask, and only for Instagram's files.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !isInstagramPage(sender.url)) return false;

  if (message?.type === "download") {
    const url = mediaUrl(message.url);
    if (!url) {
      sendResponse({ ok: false });
      return false;
    }
    chrome.downloads.download({ url, filename: downloadName(message.filename, url), conflictAction: "uniquify" }, (id) => {
      sendResponse({ ok: Boolean(id) && !chrome.runtime.lastError });
    });
    return true; // The answer comes later.
  }

  if (message?.type === "view") {
    const target = parseInput(message.query);
    if (target) chrome.tabs.create({ url: buildViewUrl(target.query), ...(sender.tab ? { index: sender.tab.index + 1 } : {}) });
    sendResponse({ ok: Boolean(target) });
  }
  return false;
});
