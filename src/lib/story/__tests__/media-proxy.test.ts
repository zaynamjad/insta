import { describe, expect, it } from "vitest";
import { inlineImageUrl } from "../media-proxy";

describe("inlineImageUrl", () => {
  const cdn =
    "https://scontent-bru2-1.cdninstagram.com/v/t51.82787-19/720125401_n.jpg?stp=dst-jpg_e0_s150x150_tt6&efg=eyJ2ZW5jb2RlX3RhZyI6InByb2ZpbGVfcGljIn0&oh=00_AQTv&oe=6AEFE639&_nc_sid=8b3546";

  it("points at our own proxy in inline mode", () => {
    const url = inlineImageUrl(cdn);
    expect(url.startsWith("/api/download?url=")).toBe(true);
    expect(url.endsWith("&inline=1")).toBe(true);
  });

  it("carries the whole CDN URL, query string included, through encoding untouched", () => {
    const params = new URL(inlineImageUrl(cdn), "https://instaviewstories.com").searchParams;
    expect(params.get("url")).toBe(cdn);
    expect(params.get("inline")).toBe("1");
  });
});
