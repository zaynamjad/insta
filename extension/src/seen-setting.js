// Passes the popup's "Anonymous viewing" switch to seen-blocker.js, which runs inside instagram.com's page and so
// can't read the extension's storage itself. The choice travels as an attribute on the page's root element.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const apply = (value) =>
    document.documentElement.setAttribute("data-instaview-anonymous", value === false ? "off" : "on");

  api.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.anonymousViewing) apply(changes.anonymousViewing.newValue);
  });
  api.storage.local.get("anonymousViewing").then((stored) => apply(stored.anonymousViewing));
})();
