// Right-click menu on Instagram: open a profile, post, reel or highlight on the website.
// Needs only the "contextMenus" permission: Chrome hands over the clicked link's address with the click.
import { SITE_URL, buildViewUrl, parseInstagramUrl } from "./lib.js";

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
