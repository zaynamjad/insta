// Right-click menu on Instagram: open a profile, post, reel or highlight on the website.
// Needs only the "contextMenus" permission: Chrome hands over the clicked link's address with the click.
// Also carries out the Download button's requests from instagram.com (download-buttons.js).
import { SITE_URL, buildDownloadUrl, buildViewUrl, isInstagramPage, parseInput, parseInstagramUrl } from "./lib.js";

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

// The Download button: open the website's download page with that photo or video, or, when the file wasn't found,
// the website's search with that story or post. Each opens in a new tab next to Instagram's. Only our own scripts on
// instagram.com may ask, and only for Instagram's files.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !isInstagramPage(sender.url)) return false;

  let url = null;
  if (message?.type === "download") {
    url = buildDownloadUrl(message.url, message.kind, message.filename);
  } else if (message?.type === "view") {
    const target = parseInput(message.query);
    url = target ? buildViewUrl(target.query) : null;
  } else {
    return false;
  }

  if (url) chrome.tabs.create({ url, ...(sender.tab ? { index: sender.tab.index + 1 } : {}) });
  sendResponse({ ok: Boolean(url) });
  return false;
});
