# Store listings

Copy each block into the matching dashboard field. The Chrome sections come first; [Edge](#microsoft-edge-add-ons) and
[Firefox](#firefox-add-ons) reuse their text and list what differs. Build the files to upload with `npm run extension`.

# Chrome Web Store

Upload `dist/instant-view-stories-chrome-<version>.zip`.

## Store listing tab

**Title** (read from the package)

```
Instant View Stories
```

**Summary** (read from the package)

```
View public stories, posts and highlights for Instagram on the web, anonymously. No login needed.
```

**Detailed description**

```
Look at public Instagram stories without signing in. Instant View Stories is a shortcut to our website, InstaView Stories: choose who you want to look at, and the site opens with that search already running. If you use instagram.com itself, it adds a Download button to stories, posts and reels that opens the photo or video on our website, ready to save, and its anonymous viewing switch stops the site from being told you watched a story.

WHAT YOU CAN DO
• Save a story, post or reel: a Download button appears on each photo and video on instagram.com and opens it on our download page.
• Watch stories on instagram.com without appearing as a viewer, while anonymous viewing is on.
• Click the icon, type a username or paste a link, and press View stories.
• On a profile or post? Open the extension to view it with one click.
• Right-click a link or page on instagram.com and choose to view it anonymously.
• Works with the profiles, posts, reels and highlights of public accounts.

WHY USE IT
• The website needs no Instagram login. The extension never asks for your password and never collects your cookies.
• Stories you watch on the website don't use your account, so you don't appear in a viewer list.
• Few permissions: the current tab's address when you open it, its right-click menu items, your on/off choice, and access to instagram.com for the Download button and anonymous viewing.
• No ads or analytics code inside the extension. The only thing stored is your on/off choice.

HOW IT WORKS
Search results are shown on instaviewstories.com, not inside the extension. The username or link you choose is sent to the website so that it can fetch the public content. When you press Download, the address of that one photo or video is sent to our download page, which shows it and saves it for you. Anonymous viewing works entirely in your browser: it stops the one request instagram.com uses to report a story as seen.

GOOD TO KNOW
• Website search covers public accounts only.
• Save only what you have the right to keep, and respect the people who posted it.
• Anonymous viewing covers instagram.com in this browser, not the Instagram app. Likes and replies still show your name. Reload Instagram tabs that were open during installation. A change by Instagram can stop it working until the extension is updated.
• Some content may be unavailable if it has expired or can't be retrieved.

Privacy policy: https://instaviewstories.com/privacy-policy/

This is an independent tool. It is not affiliated with, endorsed by or sponsored by Instagram or Meta.
```

| Field | Value |
| --- | --- |
| Category | Tools |
| Language | English |
| Store icon (128×128) | `extension/icons/icon128.png` |
| Homepage URL | `https://instaviewstories.com/` |
| Support URL | `https://instaviewstories.com/contact-us/` |
| Mature content | No |

**Images** (all in `extension/store/`; redraw them with `node scripts/store-images/render.mjs`, which takes the download page from the live site)

| Field | File |
| --- | --- |
| Screenshots (1 to 5; 1280×800) | `screenshot-1-download-button-1280x800.png`, `screenshot-2-download-page-1280x800.png`, `screenshot-3-anonymous-viewing-1280x800.png`, `screenshot-4-view-from-this-tab-1280x800.png`, `screenshot-5-search-1280x800.png` (a sixth, `screenshot-6-right-click-1280x800.png`, is for Edge) |
| Small promo tile (440×280) | `promo-small-440x280.png` |
| Marquee promo tile (1400×560) | `promo-large-1400x560.png` |

The popup in them is the extension's real popup. The Instagram pages are drawings of a made-up account, not captures of
instagram.com, so no real person appears. If a reviewer asks for plain captures, take them from the installed extension.

## Privacy practices tab

**Single purpose description**

```
Lets the user view and save Instagram stories, posts and reels anonymously: by opening the InstaView Stories website with a search for the public profile, post, reel or highlight they choose, by adding a Download button to stories, posts and reels on instagram.com, and by stopping instagram.com from reporting the stories they watch there as seen.
```

**Permission justification: activeTab**

```
When the user opens the popup, the extension reads the address of the current tab so it can offer a one-click button if that tab is an Instagram profile, post, reel or highlight. Nothing is read at any other time.
```

**Permission justification: contextMenus**

```
Adds two right-click items on instagram.com, "View this link anonymously" and "View this page anonymously". Choosing one opens our website for the address that was clicked.
```

**Permission justification: storage**

```
Remembers one setting: whether anonymous viewing is switched on.
```

**Permission justification: host permission** (asked because of the content scripts on `*://*.instagram.com/*`)

```
Content scripts on instagram.com do two things, inside the browser. They show a Download button on stories, posts and reels; to know which file is on screen, they read the photo and video details the page receives from Instagram. And while anonymous viewing is on, they stop the single request the page uses to report that the user has watched a story, identified by the address and name of the page's outgoing requests. No request or response is changed apart from that one, and nothing is collected or stored. Only when the user presses a Download button is the address of that one photo or video sent to our website's download page.
```

**Remote code:** "No, I am not using remote code."

**Data usage:** tick **Web history** and nothing else. The extension passes the Instagram address or username the user
chooses, or the address of the photo or video they press Download on, to our website. It collects nothing else. (Google's documentation doesn't print the checkbox list, so check
the wording on screen. If a reviewer treats the website's own handling of visitors as part of the extension, the
extra box would be **Location**, which includes the IP address.)

**Certifications:** tick all three statements (data is not sold or transferred outside the approved uses; not used for
purposes unrelated to the single purpose; not used for creditworthiness or lending).

**Privacy policy URL**

```
https://instaviewstories.com/privacy-policy/
```

## Test instructions for the reviewer

```
No account or login is needed.
1. Click the toolbar icon, type nasa and press "View stories". A tab opens on instaviewstories.com with the results.
2. Open https://www.instagram.com/nasa/ and click the toolbar icon. A button "View @nasa from this tab" appears.
3. On instagram.com, right-click a profile link and choose "View this link anonymously".
4. Sign in to instagram.com, open a public account's story, post or reel, and press the Download button on it. A tab opens on instaviewstories.com/download/ showing that photo or video; press Download there to save it.
5. Anonymous viewing needs two Instagram test accounts. With the switch in the popup on, sign in as the first, reload the tab and watch a story posted by the second. The second account's viewer list does not show the first. Turn the switch off and watch a new story: the view is listed.
```

## Distribution

Free, public, all regions.

## Before you press Submit

- The website's privacy policy with the "Browser Extension" section is live.
- The zip is freshly built (`npm run extension`) and its `version` is higher than any earlier upload.
- Your developer account is registered (one-time $5 fee) and has 2-step verification on.

# Microsoft Edge Add-ons

Upload `dist/instant-view-stories-edge-<version>.zip` in Partner Center (the same extension as Chrome's). The registration
terms are on Microsoft's sign-up page; review can take up to seven business days.

| Field | Value |
| --- | --- |
| Description | the Chrome "Detailed description" (Edge needs 250 to 10,000 characters) |
| Short description | read from the package |
| Extension logo | `extension/store/logo-300.png` |
| Screenshots | up to 6, 640×400 or 1280×800: the six `extension/store/screenshot-*.png` files |
| Small promotional tile | `extension/store/promo-small-440x280.png` (440×280) |
| Large promotional tile | `extension/store/promo-large-1400x560.png` (1400×560) |
| Category | the closest to "Social" |
| Website | `https://instaviewstories.com/` |
| Support contact | `https://instaviewstories.com/contact-us/` |
| Mature content | No |

**Search terms** (up to 7, 30 characters each, 21 words in all)

```
story viewer
anonymous story viewer
view stories anonymously
public profile viewer
story highlights
```

**Privacy page:** use Chrome's single purpose text, all the permission justifications, "No, I am not using remote code",
the same data choice (web browsing history only), the certification, and the privacy policy URL.

**Notes for certification:** Chrome's "Test instructions for the reviewer".

# Firefox Add-ons

Upload `dist/instant-view-stories-firefox-<version>.zip` at addons.mozilla.org (sign in with a Mozilla account).

| Field | Value |
| --- | --- |
| Compatibility | Firefox for desktop only. Leave Android unticked: the right-click menus don't exist there |
| Source code needed? | No. Nothing is minified or generated except the manifest changes made by `scripts/package-extension.mjs` |
| Name | Instant View Stories |
| Summary | the Chrome "Summary" |
| Description | the Chrome "Detailed description" |
| Category | Social & Communication |
| License | your choice; "All Rights Reserved" if others may not reuse the code |
| Support website | `https://instaviewstories.com/contact-us/` |
| Privacy policy | tick "This add-on has a privacy policy" and give the text of the website's "Browser Extension" section with a link to `https://instaviewstories.com/privacy-policy/` |

**Notes to reviewer:** Chrome's "Test instructions for the reviewer".

**Data collection** is declared inside the package (browsing activity and search terms), and Firefox shows it to the
user at install. It needs Firefox 140 or newer.

The add-on id, `storypeek@instaviewstories.com`, is permanent after the first upload. It comes from the extension's earlier name and users never see it; to have it match the new name, change `FIREFOX_ID` in `scripts/package-extension.mjs` before the first Firefox upload, not after.

