// Anonymous viewing on instagram.com: stops the page from reporting that a story has been watched.
//
// This runs inside the page itself, before Instagram's own scripts ("world": "MAIN" in the manifest). It has to: the
// report goes to the same address as many other requests and differs only by a name in its headers or form data,
// which the browser's blocking rules can't see. While anonymous viewing is on, that one report is answered here as
// if it had succeeded and is never sent. Every other request goes through unchanged. Nothing is kept or sent.
(() => {
  // Instagram's names for the report, e.g. PolarisStoriesV3SeenMutation and PolarisAPIReelSeenMutation ("reel" is
  // its word for a set of stories). Matched by shape, so a new version number doesn't let views through.
  const SEEN_NAME = /(?:Stories|Story|Reel)\w*Seen\w*Mutation/;
  // The older address made only for this report.
  const SEEN_PATH = /\/stories\/reel\/seen\/?$/;
  const NAME_HEADER = "x-fb-friendly-name";
  const REPLY = '{"data":{},"status":"ok"}';

  // On unless seen-setting.js says "off", so a view can't slip out while the setting is still loading.
  const active = () => document.documentElement.getAttribute("data-instaview-anonymous") !== "off";

  function nameInBody(body) {
    const form = typeof body === "string" ? new URLSearchParams(body) : body;
    return form instanceof URLSearchParams || form instanceof FormData ? form.get("fb_api_req_friendly_name") : null;
  }

  function isSeenReport(url, headerName, body) {
    try {
      if (SEEN_PATH.test(new URL(url, location.href).pathname)) return true;
      return [headerName, nameInBody(body)].some((name) => typeof name === "string" && SEEN_NAME.test(name));
    } catch {
      return false; // Never break a request this can't read.
    }
  }

  const realFetch = window.fetch;
  window.fetch = function fetch(input, init) {
    if (active()) {
      let seen = false;
      try {
        const request = input instanceof Request ? input : null;
        const headers = new Headers(init?.headers ?? request?.headers);
        seen = isSeenReport(request ? request.url : String(input), headers.get(NAME_HEADER), init?.body);
      } catch {
        // Unusual arguments: let the real fetch deal with them.
      }
      if (seen) {
        return Promise.resolve(new Response(REPLY, { status: 200, headers: { "content-type": "application/json" } }));
      }
    }
    return realFetch.apply(this, arguments);
  };

  // Instagram also uses XMLHttpRequest, where the address and headers arrive in separate calls before send().
  const details = new WeakMap();
  const FAKED = ["readyState", "status", "statusText", "responseText", "response"];
  const { open, setRequestHeader, send } = XMLHttpRequest.prototype;

  XMLHttpRequest.prototype.open = function (method, url) {
    for (const key of FAKED) delete this[key]; // Left by answer() if the page reuses the object.
    details.set(this, { url, name: null });
    return open.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (header, value) {
    const request = details.get(this);
    if (request && String(header).toLowerCase() === NAME_HEADER) request.name = String(value);
    return setRequestHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    const request = details.get(this);
    if (request && active() && isSeenReport(request.url, request.name, body)) return answer(this);
    return send.apply(this, arguments);
  };

  // Completes an XMLHttpRequest successfully without sending it, a moment later like a real reply.
  function answer(xhr) {
    setTimeout(() => {
      const response = xhr.responseType === "json" ? JSON.parse(REPLY) : REPLY;
      const values = { readyState: 4, status: 200, statusText: "OK", responseText: REPLY, response };
      for (const key of FAKED) Object.defineProperty(xhr, key, { configurable: true, value: values[key] });
      for (const type of ["readystatechange", "load", "loadend"]) xhr.dispatchEvent(new Event(type));
    }, 0);
  }
})();
