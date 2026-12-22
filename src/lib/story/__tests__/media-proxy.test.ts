import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as downloadRoute } from "@/app/api/download/route";
import { downloadUrl, fileStem, inlineMediaUrl, instagramMediaUrl } from "../media-proxy";

const cdn =
  "https://scontent-bru2-1.cdninstagram.com/v/t51.82787-19/720125401_n.jpg?stp=dst-jpg_e0_s150x150_tt6&efg=eyJ2ZW5jb2RlX3RhZyI6InByb2ZpbGVfcGljIn0&oh=00_AQTv&oe=6AEFE639&_nc_sid=8b3546";

describe("inlineMediaUrl", () => {
  it("points at our own proxy in inline mode", () => {
    const url = inlineMediaUrl(cdn);
    expect(url.startsWith("/api/download?url=")).toBe(true);
    expect(url.endsWith("&inline=1")).toBe(true);
  });

  it("carries the whole CDN URL, query string included, through encoding untouched", () => {
    const params = new URL(inlineMediaUrl(cdn), "https://instaviewstories.com").searchParams;
    expect(params.get("url")).toBe(cdn);
    expect(params.get("inline")).toBe("1");
  });
});

describe("downloadUrl", () => {
  it("carries the file and, when given, a clean name", () => {
    const params = new URL(downloadUrl(cdn, "nasa_37.mp4"), "https://instaviewstories.com").searchParams;
    expect([...params]).toEqual([
      ["url", cdn],
      ["name", "nasa_37"],
    ]);
    expect(downloadUrl(cdn)).toBe(`/api/download?url=${encodeURIComponent(cdn)}`);
    expect(downloadUrl(cdn, "...")).toBe(`/api/download?url=${encodeURIComponent(cdn)}`);
  });
});

describe("instagramMediaUrl and fileStem", () => {
  it("accepts only https files on Instagram's servers", () => {
    expect(instagramMediaUrl(cdn)?.href).toBe(cdn);
    expect(instagramMediaUrl("https://video.xx.fbcdn.net/v/a.mp4")?.hostname).toBe("video.xx.fbcdn.net");
    for (const url of ["http://scontent.cdninstagram.com/a.jpg", "https://cdninstagram.com.evil.example/a.jpg", "https://evilcdninstagram.com/a.jpg", "https://cdninstagram.com/a.jpg", "nonsense", "", null, undefined]) {
      expect(instagramMediaUrl(url)).toBeNull();
    }
  });

  it("keeps a name short and plain, without its type", () => {
    expect(fileStem("nasa_3700000000000000001.mp4")).toBe("nasa_3700000000000000001");
    expect(fileStem('..\\..\\a "b"/c.JPEG')).toBe("a_b_c");
    expect(fileStem(`${"x".repeat(300)}.webp`)).toBe("x".repeat(90));
    for (const empty of ["", ".jpg", "..", null, undefined]) expect(fileStem(empty)).toBeNull();
  });
});

describe("the download route", () => {
  afterEach(() => vi.unstubAllGlobals());

  let visitor = 0;
  async function download(query: string, contentType = "video/mp4") {
    const upstream = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": contentType } }));
    vi.stubGlobal("fetch", upstream);
    const reply = await downloadRoute(
      new NextRequest(`https://instaviewstories.com/api/download?${query}`, { headers: { "cf-connecting-ip": `203.0.113.${++visitor}` } }),
    );
    return { reply, upstream };
  }

  it("saves the file under the name it is given, typed by what Instagram sent", async () => {
    const { reply } = await download(`url=${encodeURIComponent(cdn)}&name=nasa_37`);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-disposition")).toBe('attachment; filename="nasa_37.mp4"');
    expect(new Uint8Array(await reply.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

    const webp = await download(`url=${encodeURIComponent(cdn)}&name=natgeo_1.jpg`, "image/webp");
    expect(webp.reply.headers.get("content-disposition")).toBe('attachment; filename="natgeo_1.webp"');
  });

  it("never lets a name break out of the header, and falls back to a generic one", async () => {
    const odd = await download(`url=${encodeURIComponent(cdn)}&name=${encodeURIComponent('a"; filename="evil.exe')}`, "image/jpeg");
    expect(odd.reply.headers.get("content-disposition")).toBe('attachment; filename="a_filename_evil.jpg"');
    const none = await download(`url=${encodeURIComponent(cdn)}`, "image/jpeg");
    expect(none.reply.headers.get("content-disposition")).toMatch(/^attachment; filename="instagram-\d+\.jpg"$/);
  });

  it("fetches nothing from outside Instagram's servers", async () => {
    for (const query of ["name=a", "inline=1"]) {
      const { reply, upstream } = await download(`url=${encodeURIComponent("https://evil.example/a.mp4")}&${query}`);
      expect(reply.status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
    }
  });
});

describe("showing a video through the route", () => {
  afterEach(() => vi.unstubAllGlobals());

  const video = "https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m69/reel.mp4?efg=2";
  let visitor = 0;

  /** The route's answer to a request for `video`, with Instagram answering `reply`. */
  async function show(reply: { status?: number; headers: Record<string, string> }, range?: string, query = "&inline=1") {
    const asked: unknown[] = [];
    const cancelled = vi.fn();
    vi.stubGlobal("fetch", async (_url: URL, init?: RequestInit) => {
      asked.push(init?.headers);
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            controller.close();
          },
          cancel: cancelled,
        },
        // Nothing is read until someone asks, so a cancelled stream really is cancelled, not already finished.
        { highWaterMark: 0 },
      );
      return new Response(body, reply);
    });
    const response = await downloadRoute(
      new NextRequest(`https://instaviewstories.com/api/download?url=${encodeURIComponent(video)}${query}`, {
        headers: { "cf-connecting-ip": `192.0.2.${++visitor}`, ...(range ? { range } : {}) },
      }),
    );
    return { response, asked, cancelled };
  }

  const part = { status: 206, headers: { "content-type": "video/mp4", "content-length": "4", "content-range": "bytes 0-3/5000" } };
  const whole = { headers: { "content-type": "video/mp4", "content-length": "4" } };

  it("passes on the part the player asks for, so it can play and seek", async () => {
    const { response, asked } = await show(part, "bytes=0-3");
    expect(asked).toEqual([{ Range: "bytes=0-3" }]);
    expect(response.status).toBe(206);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "video/mp4",
      "content-length": "4",
      "content-range": "bytes 0-3/5000",
      "accept-ranges": "bytes",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "private, max-age=3600",
    });
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it("serves the whole video when no part is asked for, and ignores a range it doesn't understand", async () => {
    for (const range of [undefined, "bytes=0-1,5-9", "items=0-3", "bytes=-"]) {
      const { response, asked } = await show(whole, range);
      expect(asked).toEqual([undefined]);
      expect(response.status).toBe(200);
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect(response.headers.get("content-range")).toBeNull();
    }
  });

  it("refuses a video over the size limit, or of unknown size", async () => {
    const tooBig: Record<string, string>[] = [
      { "content-type": "video/mp4", "content-range": "bytes 0-3/60000001" },
      { "content-type": "video/mp4", "content-length": "60000001" },
      { "content-type": "video/mp4", "content-range": "bytes 0-3/*" },
      { "content-type": "video/mp4" },
    ];
    for (const headers of tooBig) {
      const { response, cancelled } = await show({ headers });
      expect(response.status, JSON.stringify(headers)).toBe(502);
      expect(cancelled, JSON.stringify(headers)).toHaveBeenCalled();
    }
  });

  it("never asks for a part of a file being downloaded", async () => {
    const { response, asked } = await show(whole, "bytes=0-3", "&name=reel");
    expect(asked).toEqual([undefined]);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="reel.mp4"');
  });

  it("shows nothing but pictures and videos, and never a partial picture as a whole one", async () => {
    expect((await show({ headers: { "content-type": "text/html", "content-length": "4" } })).response.status).toBe(400);
    const partImage = await show({ ...part, headers: { ...part.headers, "content-type": "image/jpeg" } }, "bytes=0-3");
    expect(partImage.response.status).toBe(502);
    expect(partImage.response.headers.get("cache-control")).toBeNull();
  });
});
