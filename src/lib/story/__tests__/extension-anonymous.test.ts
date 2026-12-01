import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = path.resolve(__dirname, "../../../../extension");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const PAGE = "https://www.instagram.com/stories/nasa/";
const GRAPHQL = "https://www.instagram.com/graphql/query";
const form = (name: string) => `av=1&fb_api_req_friendly_name=${name}&variables=%7B%7D`;

/** Just enough of XMLHttpRequest: records what really goes out. */
function fakeXhr(sent: string[]) {
  return class extends EventTarget {
    responseType = "";
    url = "";
    open(_method: string, url: string) {
      this.url = url;
    }
    setRequestHeader() {}
    send() {
      sent.push(this.url);
    }
  } as unknown as typeof XMLHttpRequest;
}

/** Runs the content script as the page would, with a fake network. `setting` is the root element's attribute. */
function load(setting: string | null = "on") {
  const state = { setting };
  const sent: string[] = [];
  const window = {
    fetch: vi.fn(async (input: RequestInfo | URL) => {
      sent.push(input instanceof Request ? input.url : String(input));
      return new Response("real");
    }) as unknown as typeof fetch,
  };
  const document = { documentElement: { getAttribute: () => state.setting } };
  const XHR = fakeXhr(sent);
  new Function("window", "document", "location", "XMLHttpRequest", read("src/seen-blocker.js"))(window, document, new URL(PAGE), XHR);
  return { window, XHR, sent, state };
}

const REPORTS: [string, RequestInfo, RequestInit?][] = [
  ["the form data name", GRAPHQL, { method: "POST", body: form("PolarisStoriesV3SeenMutation") }],
  ["URLSearchParams form data", "/api/graphql", { method: "POST", body: new URLSearchParams(form("PolarisAPIReelSeenMutation")) }],
  ["a newer version of the name", GRAPHQL, { method: "POST", body: form("PolarisStoriesV4SeenMutation") }],
  ["the name header", GRAPHQL, { method: "POST", headers: { "X-FB-Friendly-Name": "PolarisStoriesV3SeenMutation" } }],
  ["a Request object", new Request(GRAPHQL, { method: "POST", headers: { "x-fb-friendly-name": "usePolarisStoriesV3SeenMutation" } })],
  ["the old address", "/api/v1/stories/reel/seen", { method: "POST" }],
  ["the older address", "https://www.instagram.com/stories/reel/seen/", { method: "POST" }],
];

const OTHERS: [string, string, RequestInit?][] = [
  ["loading the stories themselves", GRAPHQL, { method: "POST", body: form("PolarisStoriesV3ReelPageGalleryQuery") }],
  ["liking a story", GRAPHQL, { method: "POST", body: form("usePolarisStoriesV3LikeMutation") }],
  ["reading a direct message", GRAPHQL, { method: "POST", body: form("useIGDMarkThreadAsReadMutation") }],
  ["a message that only mentions the name", GRAPHQL, { method: "POST", body: "text=PolarisStoriesV3SeenMutation" }],
  ["the story tray", "/api/v1/feed/reels_tray/"],
  ["a JSON body", GRAPHQL, { method: "POST", body: '{"a":1}' }],
];

describe("anonymous viewing: fetch", () => {
  it.each(REPORTS)("answers the seen report itself, recognised by %s", async (_label, input, init) => {
    const { window, sent } = load();
    const reply = await window.fetch(input, init);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ data: {}, status: "ok" });
    expect(sent).toEqual([]);
  });

  it.each(OTHERS)("leaves other requests alone: %s", async (_label, input, init) => {
    const { window, sent } = load();
    expect(await (await window.fetch(input, init)).text()).toBe("real");
    expect(sent).toHaveLength(1);
  });

  it("blocks while the setting is still loading, and sends everything once switched off", async () => {
    const { window, sent, state } = load(null);
    const report = () => window.fetch(GRAPHQL, { method: "POST", body: form("PolarisStoriesV3SeenMutation") });
    await report();
    expect(sent).toEqual([]);
    state.setting = "off";
    await report();
    expect(sent).toEqual([GRAPHQL]);
    state.setting = "on";
    await report();
    expect(sent).toEqual([GRAPHQL]);
  });
});

describe("anonymous viewing: XMLHttpRequest", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["form data", GRAPHQL, null, form("PolarisStoriesV3SeenMutation")],
    ["header", GRAPHQL, "PolarisStoriesV3SeenMutation", null],
    ["address", "/api/v1/stories/reel/seen", null, null],
  ])("completes the seen report without sending it (%s)", (_label, url, header, body) => {
    vi.useFakeTimers();
    const { XHR, sent } = load();
    const xhr = new XHR();
    const events: string[] = [];
    for (const type of ["readystatechange", "load", "loadend"]) xhr.addEventListener(type, () => events.push(type));
    xhr.open("POST", url);
    if (header) xhr.setRequestHeader("X-FB-Friendly-Name", header);
    xhr.send(body);
    expect(events).toEqual([]); // Not before send() has returned.
    vi.runAllTimers();
    expect(events).toEqual(["readystatechange", "load", "loadend"]);
    expect([xhr.readyState, xhr.status, JSON.parse(xhr.responseText)]).toEqual([4, 200, { data: {}, status: "ok" }]);
    expect(sent).toEqual([]);
  });

  it("sends other requests, including a later one on the same object", () => {
    vi.useFakeTimers();
    const { XHR, sent } = load();
    const xhr = new XHR();
    xhr.open("POST", GRAPHQL);
    xhr.send(form("PolarisStoriesV3SeenMutation"));
    vi.runAllTimers();
    xhr.open("POST", GRAPHQL);
    expect(xhr.readyState).toBeUndefined(); // The made-up reply is gone.
    xhr.send(form("PolarisStoriesV3ReelPageGalleryQuery"));
    expect(sent).toEqual([GRAPHQL]);
  });

  it("sends the seen report when switched off", () => {
    const { XHR, sent } = load("off");
    const xhr = new XHR();
    xhr.open("POST", GRAPHQL);
    xhr.send(form("PolarisStoriesV3SeenMutation"));
    expect(sent).toEqual([GRAPHQL]);
  });
});

describe("anonymous viewing: the setting", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function run(stored: Record<string, unknown>) {
    const attributes: Record<string, string> = {};
    let changed: (changes: Record<string, { newValue?: unknown }>, area: string) => void = () => {};
    vi.stubGlobal("document", { documentElement: { setAttribute: (name: string, value: string) => (attributes[name] = value) } });
    vi.stubGlobal("chrome", {
      storage: {
        local: { get: async () => stored },
        onChanged: { addListener: (fn: typeof changed) => (changed = fn) },
      },
    });
    new Function(read("src/seen-setting.js"))();
    await Promise.resolve();
    return { value: () => attributes["data-instaview-anonymous"], change: (c: Parameters<typeof changed>[0], a = "local") => changed(c, a) };
  }

  it("is on until the visitor turns it off", async () => {
    expect((await run({})).value()).toBe("on");
    expect((await run({ anonymousViewing: false })).value()).toBe("off");
  });

  it("follows the switch without a page reload", async () => {
    const setting = await run({});
    setting.change({ anonymousViewing: { newValue: false } });
    expect(setting.value()).toBe("off");
    setting.change({ anonymousViewing: { newValue: true } }, "sync");
    expect(setting.value()).toBe("off");
    setting.change({ anonymousViewing: { newValue: true } });
    expect(setting.value()).toBe("on");
  });
});
