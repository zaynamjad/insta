# Insta View Stories: browser extension

One source folder for Chrome, Microsoft Edge and Firefox.

Insta View Stories is a small companion to instaviewstories.com (InstaView Stories). It takes a username or an Instagram link and opens the website with that
search already running (no Instagram login needed). For people who use instagram.com itself, it adds a **Download**
button to stories, posts and reels, which opens that photo or video on the website's download page, and an
**Anonymous viewing** switch. The extension makes no requests to Instagram of its own.

The name, **Insta View Stories**, is the website's own name. It is in `_locales/en/messages.json` (`name`, `shortName` =
"Insta View", `brand`) with two fallback texts in `popup/popup.html`. Be aware that Instagram asks other apps not to use
"Instagram", "Insta", "IG" or "Gram" in their names, and stores can reject or remove one that does. The extension was
called StoryPeek for that reason until the owner chose to use the website's name. If a store objects to "Insta", the name
is the one thing to change (the names above, the zip prefix in `scripts/package-extension.mjs`, and the images and video,
which `node scripts/store-images/render.mjs` and `node scripts/install-video/render.mjs` redraw). Instagram may appear in
descriptions, as in "for Instagram".

## What it does

- **Toolbar popup:** type a username or paste a profile, post, reel or highlight link. When the current tab is one of
  those on Instagram, a one-click button offers it.
- **Right-click menu on instagram.com:** "View this link anonymously" / "View this page anonymously".
- Opens `https://instaviewstories.com/?utm_source=extension#q=<search>`. The search sits after `#`, so it never
  reaches the server's request logs. The website reads it (`src/lib/story/deep-link.ts`) and runs the search.
- **Anonymous viewing** (popup switch, on until turned off): on instagram.com, the page's "story seen" report is
  answered inside the browser and never sent. See below.
- **Download button** on instagram.com: appears on every story, post and reel photo or video on screen, in the
  website's colours, and opens that file on `https://instaviewstories.com/download/`. See below.

## Download button

Shown on stories and highlights (top right, below the story's own controls; only on the story playing), on posts and
reels (top left), and on posts in the home feed. Not on profile grids, explore, messages, profile pictures or anything
smaller than 200 pixels. While a post is open over the feed, only the open post has one.

The button wears the website's gradient and its favicon. `src/favicon.js` holds `public/favicon.png` at 64 x 64 as base64;
`src/download-buttons.js` decodes it and draws it on a canvas in each button, instead of loading it as a picture, so
instagram.com's content security policy can't block it and no web-accessible resource is needed. To refresh it after the
favicon changes, replace the string (a test checks it is still a 64 x 64 PNG).

Which file to open:

1. `src/media-capture.js` runs inside the page and passes copies of Instagram's data responses (`/graphql/query`,
   `/api/graphql`, `/api/v1/`) that describe photos or videos to the extension's side of the page. Nothing is changed.
   `src/download-buttons.js` also reads the data embedded in the page (`<script type="application/json">`).
2. `src/media.js` matches what is on screen to that data: a photo by its file name; a video (which plays from an
   internal `blob:` address) by the story id in the address, the post's code (from the address or the post's own
   link) and `img_index` for carousel slides, or failing those by its length. It picks the largest version.
3. The background opens the website's download page in a new tab next to Instagram's:
   `https://instaviewstories.com/download/?utm_source=extension#media=<file>&kind=video&name=nasa_3700000000000000001.mp4`
   (`buildDownloadUrl` in `src/lib.js`), only for `*.cdninstagram.com` / `*.fbcdn.net` files over https. As with a
   search, the part after `#` never reaches the server with the page request. The page (`src/app/[locale]/download/`,
   reading `src/lib/story/media-link.ts`) shows the photo or video (through `/api/download?inline=1` when the
   browser can't load it from Instagram directly), and its Download button saves it through the
   website's `/api/download`, named like `nasa_3700000000000000001.mp4` or `natgeo_DfdAEEIA6oP_2.mp4`.
4. If no file is found (a video with no matching data, which is what an Instagram change would cause), the button
   opens the website's search with that story or post instead.

The button says "Opened in a new tab" either way. Instagram's file addresses expire after a while, so the download
page is for using right away; an old one says to press Download on Instagram again.

Limits: it relies on Instagram's page layout (`<article>` for feed posts, `role="dialog"` for an open post) and data
field names (`video_versions`, `image_versions2`, `carousel_media`, `items`), taken from public sources and tested only
against stand-in pages. Check it on the live site before each release: a story video, a photo story, a carousel post
with a video slide, a reel, and a feed post.

## Anonymous viewing

`src/seen-blocker.js` runs inside instagram.com's page and wraps `fetch` and `XMLHttpRequest`. It blocks a request
named like `PolarisStoriesV3SeenMutation` / `PolarisAPIReelSeenMutation` (in the `X-FB-Friendly-Name` header or the
`fb_api_req_friendly_name` form field), or sent to `/stories/reel/seen`. Everything else passes through.
`src/seen-setting.js` passes it the popup's choice.

- **It depends on Instagram's request names**, taken from public projects, and stops working if Instagram changes how
  the report is sent. Check it on the live site before each release: with the switch on, watch a story from one test
  account and confirm that a second test account doesn't list it as a viewer.
- A request sent from a web worker would not be caught.
- Only this browser's instagram.com is covered, not the Instagram app. Likes and replies still show the viewer.
- Tabs that were open when the extension was installed or reloaded need a reload.
- Blocked stories keep their "new" ring after a page reload, because Instagram wasn't told.

## Permissions, and why

| Permission | Why |
| --- | --- |
| `activeTab` | read the address of the current tab, only when the visitor opens the popup |
| `contextMenus` | the two right-click menu items |
| `storage` | remember whether anonymous viewing is on |
| scripts on `*://*.instagram.com/*` | stop the "story seen" report and show the Download buttons; the browser shows this as access to instagram.com |

No remote code and no analytics. The only thing stored is the on/off choice.

## Build the packages

```powershell
npm run extension
```

This writes, for each browser, an unpacked folder `dist/extension/<browser>/` and the upload file
`dist/insta-view-stories-<browser>-<version>.zip`. Chrome and Edge are identical. Firefox gets its own manifest: a
background script instead of a service worker, an add-on id, minimum version 140 and its data collection declaration
(see `scripts/package-extension.mjs`).

## Try it locally

| Browser | Steps |
| --- | --- |
| Chrome | `chrome://extensions` → **Developer mode** → **Load unpacked** → this `extension` folder |
| Edge | `edge://extensions` → **Developer mode** → **Load unpacked** → this `extension` folder |
| Firefox | run `npm run extension`, then `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → `dist/extension/firefox/manifest.json` (it is removed when Firefox closes) |

After changing a file, reload the extension (in Firefox, build again first).

The search link relies on the website's `#q=` support (`src/lib/story/deep-link.ts`), which has to be deployed.

## Publishing

Raise `version` in `manifest.json` for every upload, run `npm run extension`, and use the text in
[store-listing.md](store-listing.md).

Tests: `npx vitest run src/lib/story/__tests__/extension`.
