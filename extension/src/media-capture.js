// Passes the photo and video details that instagram.com receives on to the download button (download-buttons.js).
//
// This runs inside the page ("world": "MAIN" in the manifest), the only place that can see the page's own responses.
// For Instagram's data requests it reads a copy of the response and, when it describes photos or videos, hands the
// text to the extension's side of the page as an "instaview:media" event. Requests and responses are not changed,
// and nothing is kept or sent anywhere.
(() => {
  const DATA_PATH = /^\/(?:graphql\/query|api\/graphql|api\/v1\/)/;
  const HAS_MEDIA = /"(?:video_versions|image_versions2|display_url|video_url|display_resources)"/;

  function isData(url) {
    try {
      return DATA_PATH.test(new URL(url, location.href).pathname);
    } catch {
      return false;
    }
  }

  function share(text) {
    if (typeof text === "string" && HAS_MEDIA.test(text)) {
      document.dispatchEvent(new CustomEvent("instaview:media", { detail: text }));
    }
  }

  const realFetch = window.fetch;
  window.fetch = function fetch(input) {
    const reply = realFetch.apply(this, arguments);
    try {
      if (isData(input instanceof Request ? input.url : String(input))) {
        // Registered before the page's own handlers, so the copy is taken before the page reads the body.
        reply.then((response) => response.clone().text()).then(share, () => {});
      }
    } catch {
      // Never get in the page's way.
    }
    return reply;
  };

  const urls = new WeakMap();
  const listening = new WeakSet();
  const { open, send } = XMLHttpRequest.prototype;

  XMLHttpRequest.prototype.open = function (method, url) {
    urls.set(this, String(url));
    return open.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    if (isData(urls.get(this)) && !listening.has(this)) {
      listening.add(this);
      this.addEventListener("load", () => {
        if (isData(urls.get(this))) share(textOf(this));
      });
    }
    return send.apply(this, arguments);
  };

  function textOf(xhr) {
    try {
      if (xhr.responseType === "" || xhr.responseType === "text") return xhr.responseText;
      if (xhr.responseType === "json") return JSON.stringify(xhr.response);
    } catch {
      // An unreadable response is skipped.
    }
    return null;
  }
})();
