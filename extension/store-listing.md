# Chrome Web Store listing

Copy each block into the matching field of the Developer Dashboard.

## Store listing tab

**Title** (read from the package)

```
InstaView Stories: Anonymous Story Viewer
```

**Summary** (read from the package)

```
View public stories, posts and highlights for Instagram on the web, anonymously. No login needed.
```

**Detailed description**

```
Look at public Instagram stories without signing in. InstaView Stories is a small shortcut to our website: choose who you want to look at, and the site opens with that search already running.

WHAT YOU CAN DO
• Click the icon, type a username or paste a link, and press View stories.
• On a profile or post? Open the extension to view it with one click.
• Right-click a link or page on instagram.com and choose to view it anonymously.
• Works with the profiles, posts, reels and highlights of public accounts.

WHY USE IT
• No Instagram login. The extension never asks for your password and never reads your cookies.
• You don't appear in anyone's viewer list, because you watch on the website and not through your own account.
• Only two permissions: it reads the current tab's address when you open it, and adds its right-click menu items.
• No ads or analytics code inside the extension, and nothing stored on your device.

HOW IT WORKS
Results are shown on instaviewstories.com, not inside the extension. The username or link you choose is sent to the website so that it can fetch the public content.

GOOD TO KNOW
• Public accounts only. Private accounts can't be viewed.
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

**Screenshots** (at least 1, up to 5; 1280×800 or 640×400, square corners, no padding). Suggested set:

1. The popup open over an Instagram profile, showing "View @… from this tab".
2. The popup with a username typed in.
3. The website showing the result for a large public account.
4. The right-click menu on a profile link.

Use only accounts that are public organisations, not private people. A small promo tile (440×280) is optional.

## Privacy practices tab

**Single purpose description**

```
Opens the InstaView Stories website with a search for the public Instagram profile, post, reel or highlight that the user types in or chooses.
```

**Permission justification: activeTab**

```
When the user opens the popup, the extension reads the address of the current tab so it can offer a one-click button if that tab is an Instagram profile, post, reel or highlight. Nothing is read at any other time.
```

**Permission justification: contextMenus**

```
Adds two right-click items on instagram.com, "View this link anonymously" and "View this page anonymously". Choosing one opens our website for the address that was clicked.
```

There are no host permissions and no content scripts.

**Remote code:** "No, I am not using remote code."

**Data usage:** tick **Web history** and nothing else. The extension passes the Instagram address or username the user
chooses to our website. It collects nothing else. (Google's documentation doesn't print the checkbox list, so check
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
```

## Distribution

Free, public, all regions.

## Before you press Submit

- The website's privacy policy with the "Browser Extension" section is live.
- The zip is freshly built (see `README.md`) and its `version` is higher than any earlier upload.
- Your developer account is registered (one-time $5 fee) and has 2-step verification on.
