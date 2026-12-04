// The Download button on instagram.com. Every story, post and reel photo or video on screen gets one; pressing it
// opens that file on the website's download page (instaviewstories.com/download/) in a new tab, where it plays and
// downloads. The button wears the website's colours and its favicon (favicon.js).
//
// To know which file is shown, this reads the media details the page loads: media-capture.js passes on Instagram's
// responses, and the data embedded in the page is read here. media.js does the matching. When the file can't be
// found (Instagram changed something), the button opens the website's search with that story or post instead.
//
// The buttons sit in a layer of their own over the page, so Instagram's page code never sees their clicks.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const { Library, bestFromSrcset, cdnUrl, codeFromHref, fileOf, pageOf, resolve, srcsetUrls } = globalThis.InstaViewMedia;
  const library = new Library();
  // Smaller pictures are avatars, thumbnails and icons.
  const MIN_SIZE = 200;
  // The website's download icon and brand gradient (its --brand-start, --brand-mid and --brand-end colours).
  const ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 19h16"/></svg>';
  const STYLE = `
    button {
      position: fixed; top: 0; left: 0; display: inline-flex; align-items: center; gap: 6px; box-sizing: border-box;
      height: 32px; margin: 0; padding: 0 13px 0 4px; border: 0; border-radius: 999px;
      background: linear-gradient(135deg, #6d28d9, #c026d3, #f97316); color: #fff;
      box-shadow: 0 2px 10px rgba(109, 40, 217, 0.45), 0 1px 3px rgba(0, 0, 0, 0.3);
      font: 600 13px/1 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; letter-spacing: 0;
      cursor: pointer; pointer-events: auto; transition: filter 0.15s, transform 0.15s;
    }
    button:hover { filter: brightness(1.1); transform: translateY(-1px); }
    button:active { transform: none; }
    button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    button[data-state="busy"] { cursor: progress; opacity: 0.85; }
    button[data-state="error"] { background: #b91c1c; }
    svg { width: 16px; height: 16px; flex: none; }
    .mark { width: 24px; height: 24px; flex: none; border-radius: 50%; background: #fff; }
  `;

  // The website's favicon, decoded here and drawn on a canvas for each button. It isn't loaded as a picture, so the page's
  // content security policy (which says which images instagram.com may show) has no say over it.
  const favicon = (() => {
    try {
      const bytes = Uint8Array.from(atob(globalThis.InstaViewFavicon ?? ""), (char) => char.charCodeAt(0));
      return bytes.length ? createImageBitmap(new Blob([bytes], { type: "image/png" })).catch(() => null) : null;
    } catch {
      return null;
    }
  })();

  const text = (key, fallback) => {
    try {
      return api.i18n.getMessage(key) || fallback;
    } catch {
      return fallback;
    }
  };

  // --- What the page has loaded -----------------------------------------------------------------------------------

  document.addEventListener("instaview:media", (event) => {
    if (typeof event.detail === "string") library.add(event.detail);
  });

  const readScripts = new WeakSet();
  function readEmbedded() {
    if (document.readyState === "loading") return; // Blocks may still be arriving.
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      if (readScripts.has(script)) continue;
      readScripts.add(script);
      library.add(script.textContent);
    }
  }
  document.addEventListener("DOMContentLoaded", readEmbedded);

  // --- Which photos and videos are on screen ---------------------------------------------------------------------

  const watched = new Set();
  const onScreen = new Set();
  const added = [];
  // Clipped parts don't count, so a carousel's hidden slides drop out.
  const intersection = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio >= 0.3) onScreen.add(entry.target);
        else onScreen.delete(entry.target);
      }
    },
    { threshold: [0, 0.3, 0.6, 1] },
  );

  function watch(node) {
    if (node.nodeType !== 1) return;
    if (node.tagName === "SCRIPT") readEmbedded();
    const found = node.matches("img, video") ? [node] : node.querySelectorAll("img, video");
    for (const element of found) {
      if (watched.has(element)) continue;
      watched.add(element);
      intersection.observe(element);
    }
  }

  new MutationObserver((mutations) => {
    for (const mutation of mutations) for (const node of mutation.addedNodes) added.push(node);
  }).observe(document, { childList: true, subtree: true });

  function forgetRemoved() {
    for (const element of watched) {
      if (element.isConnected) continue;
      intersection.unobserve(element);
      watched.delete(element);
      onScreen.delete(element);
    }
  }

  const imageSource = (img) => bestFromSrcset(img.srcset, img.currentSrc || img.src);

  function overlap(a, b) {
    const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return width > 0 && height > 0 ? (width * height) / Math.max(1, Math.min(a.width * a.height, b.width * b.height)) : 0;
  }

  // While a post is open over the feed (or a menu is), only what is inside it counts.
  function openDialogs() {
    return [...document.querySelectorAll('[role="dialog"]')].filter((dialog) => {
      const box = dialog.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    });
  }

  function candidates(page) {
    const width = document.documentElement.clientWidth;
    const height = window.innerHeight;
    const dialogs = openDialogs();
    const found = [];
    for (const element of onScreen) {
      if (!element.isConnected) continue;
      const isVideo = element.tagName === "VIDEO";
      if (!isVideo && !imageSource(element)) continue;
      // Grid thumbnails are links to the post, and profile pictures sit in headers.
      if (element.closest("a[href], header")) continue;
      if (dialogs.length && !dialogs.some((dialog) => dialog.contains(element))) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < MIN_SIZE || rect.height < MIN_SIZE) continue;
      const shownWidth = Math.min(rect.right, width) - Math.max(rect.left, 0);
      const shownHeight = Math.min(rect.bottom, height) - Math.max(rect.top, 0);
      if (shownWidth < MIN_SIZE / 2 || shownHeight < MIN_SIZE / 2) continue;
      found.push({ element, rect, isVideo, area: rect.width * rect.height });
    }
    // A picture under a video is its cover: one button, on the video.
    let list = found.filter((item) => item.isVideo || !found.some((other) => other.isVideo && overlap(item.rect, other.rect) > 0.5));
    list = list.filter((item, i) => !list.some((other, j) => j < i && overlap(item.rect, other.rect) > 0.8));
    // The story viewer also shows the next people's stories, smaller, at the sides: only the one playing counts.
    if (page.kind === "story" || page.kind === "highlight") list = list.sort((a, b) => b.area - a.area || b.isVideo - a.isVideo).slice(0, 1);
    return list;
  }

  // --- The buttons ------------------------------------------------------------------------------------------------

  let host = null;
  let layer = null;
  const buttons = new Map();
  const placed = new WeakMap();
  const timers = new WeakMap();

  function ensureLayer() {
    if (host?.isConnected) return;
    buttons.clear();
    host = document.createElement("instaview-downloads");
    host.setAttribute("style", "all: initial; display: block; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;");
    layer = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    layer.append(style);
    // Keep the clicks and key presses for ourselves (a story would otherwise pause or skip).
    for (const type of ["click", "dblclick", "pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "keydown", "keyup"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    document.documentElement.append(host);
  }

  function buttonFor(element) {
    let button = buttons.get(element);
    if (button) return button;
    button = document.createElement("button");
    button.type = "button";
    button.title = text("downloadHint", "Open this photo or video on instaviewstories.com to download it");
    button.innerHTML = ICON;
    if (favicon) {
      const mark = document.createElement("canvas");
      mark.className = "mark";
      // Twice the size it is shown at, to stay sharp on high-density screens.
      mark.width = mark.height = 48;
      mark.setAttribute("aria-hidden", "true");
      button.prepend(mark);
      favicon.then((picture) => (picture ? mark.getContext("2d").drawImage(picture, 4, 4, 40, 40) : mark.remove()));
    }
    const label = document.createElement("span");
    label.textContent = text("download", "Download");
    button.append(label);
    button.addEventListener("click", () => save(button, element));
    layer.append(button);
    buttons.set(element, button);
    return button;
  }

  function show(button, state, message) {
    clearTimeout(timers.get(button));
    button.dataset.state = state;
    button.lastChild.textContent = message;
    if (state === "busy") return;
    timers.set(
      button,
      setTimeout(() => {
        delete button.dataset.state;
        button.lastChild.textContent = text("download", "Download");
      }, 2500),
    );
  }

  function place(button, rect, story) {
    const width = document.documentElement.clientWidth;
    const height = window.innerHeight;
    // Stories carry their own controls at the top; posts have nothing over the top-left corner.
    const top = Math.max(rect.top, 0) + (story ? 64 : 12);
    const style = {
      display: top + 40 > Math.min(rect.bottom, height) ? "none" : "",
      top: `${Math.round(top)}px`,
      left: story ? "auto" : `${Math.round(Math.max(rect.left, 0) + 12)}px`,
      right: story ? `${Math.round(Math.max(width - rect.right, 0) + 12)}px` : "auto",
    };
    const last = placed.get(button) ?? {};
    for (const key of Object.keys(style)) if (last[key] !== style[key]) button.style[key] = style[key];
    placed.set(button, style);
  }

  function update() {
    for (const node of added.splice(0)) if (node.isConnected) watch(node);
    const page = pageOf(location.href);
    const wanted = page ? candidates(page) : [];
    for (const [element, button] of buttons) {
      if (wanted.some((item) => item.element === element)) continue;
      button.remove();
      buttons.delete(element);
    }
    if (!wanted.length) return;
    ensureLayer();
    const story = page.kind === "story" || page.kind === "highlight";
    for (const item of wanted) place(buttonFor(item.element), item.rect, story);
  }

  let frames = 0;
  function frame() {
    requestAnimationFrame(frame);
    try {
      update();
      if (++frames % 120 === 0) forgetRemoved();
    } catch {
      // A page we don't understand gets no buttons rather than errors.
    }
  }
  requestAnimationFrame(frame);

  // --- Opening the download page ----------------------------------------------------------------------------------

  function filesOf(element, isVideo) {
    const urls = [];
    const add = (img) => urls.push(img.currentSrc, img.src, ...srcsetUrls(img.srcset).map((item) => item.url));
    if (isVideo) {
      urls.push(element.poster, element.currentSrc, element.src);
      // The cover picture Instagram shows under a video until it plays.
      const box = element.getBoundingClientRect();
      let scope = element.parentElement;
      for (let i = 0; i < 3 && scope?.parentElement; i++) scope = scope.parentElement;
      for (const img of scope?.querySelectorAll("img") ?? []) if (overlap(img.getBoundingClientRect(), box) > 0.5) add(img);
    } else {
      add(element);
    }
    return [...new Set(urls.map(cdnUrl).filter(Boolean).map(fileOf).filter(Boolean))];
  }

  // In the feed, each post links to itself (its date, its comments).
  function articleCodeOf(element) {
    for (const link of element.closest("article")?.querySelectorAll("a[href]") ?? []) {
      const code = codeFromHref(link.getAttribute("href"));
      if (code) return code;
    }
    return null;
  }

  async function save(button, element) {
    if (button.dataset.state === "busy") return;
    readEmbedded();
    const isVideo = element.tagName === "VIDEO";
    const choice = resolve(library, {
      page: pageOf(location.href),
      isVideo,
      files: filesOf(element, isVideo),
      duration: isVideo ? element.duration : Number.NaN,
      articleCode: articleCodeOf(element),
      src: isVideo ? element.currentSrc || element.src : imageSource(element),
    });
    if (!choice) return show(button, "error", text("downloadMissing", "File not found"));
    show(button, "busy", text("downloadOpening", "Opening…"));
    let reply = null;
    try {
      reply = await api.runtime.sendMessage(
        choice.url ? { type: "download", url: choice.url, kind: choice.kind, filename: choice.filename } : { type: "view", query: choice.view },
      );
    } catch {
      // The extension was reloaded or updated since this tab opened.
    }
    if (!reply?.ok) return show(button, "error", text("downloadFailed", "Couldn't open it"));
    show(button, "done", text("downloadOpened", "Opened in a new tab"));
  }
})();
