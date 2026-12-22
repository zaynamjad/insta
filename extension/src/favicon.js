// The website's favicon (public/favicon.png) at 64 x 64 pixels, as a base64 PNG: the brand mark in the Download
// button on instagram.com (download-buttons.js). It is kept as data here, not as a file the page loads, so the
// extension needs no web-accessible resources and the picture can't be stopped by the page's content security policy.
//
// To refresh it after the favicon changes: resize public/favicon.png to 64 x 64 (transparent background, palette
// PNG), base64 it, and replace the string below. A test checks it is still a 64 x 64 PNG.
globalThis.InstaViewFavicon =
  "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" +
  "/h9k+EbAA7bBzQAAAABJRU5ErkJggg==";
