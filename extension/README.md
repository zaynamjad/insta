# InstaView Stories: browser extension

A small companion to instaviewstories.com. It does not talk to Instagram and needs no Instagram login: it takes a
username or an Instagram link and opens the website with that search already running.

The name is in `_locales/en/messages.json` (`name`, `shortName`, `brand`) with two fallback texts in
`popup/popup.html`. It matches the website's brand. Note that Meta lists "Insta" among its trademarks, so the Chrome
Web Store may reject the name or Meta may ask for it to be removed; if that happens, change it in those places.

## What it does

- **Toolbar popup:** type a username or paste a profile, post, reel or highlight link. When the current tab is one of
  those on Instagram, a one-click button offers it.
- **Right-click menu on instagram.com:** "View this link anonymously" / "View this page anonymously".
- Opens `https://instaviewstories.com/?utm_source=extension#q=<search>`. The search sits after `#`, so it never
  reaches the server's request logs. The website reads it (`src/lib/story/deep-link.ts`) and runs the search.

## Permissions, and why

| Permission | Why |
| --- | --- |
| `activeTab` | read the address of the current tab, only when the visitor opens the popup |
| `contextMenus` | the two right-click menu items |

No host permissions, no content scripts, no remote code, nothing stored, no analytics.

## Try it locally

1. Chrome → `chrome://extensions` → turn on **Developer mode**.
2. **Load unpacked** → choose this `extension` folder.
3. After changing a file, press the reload arrow on the extension's card.

The search link relies on the website's `#q=` support (`src/lib/story/deep-link.ts`), which has to be deployed.

## Package for the Chrome Web Store

From the project folder (PowerShell). Zip the folder's contents, without this README:

```powershell
New-Item -ItemType Directory -Force dist | Out-Null
& "$env:SystemRoot\System32\tar.exe" -a -cf dist\instaview-stories-1.0.0.zip -C extension manifest.json src popup icons _locales
```

Use this `tar`, not `Compress-Archive`: Windows PowerShell 5.1 writes the paths inside the zip with backslashes,
which the store can reject (for example "`_locales` subtree is missing").

Raise `version` in `manifest.json` for every upload. Tests: `npx vitest run src/lib/story/__tests__/extension.test.ts`.
