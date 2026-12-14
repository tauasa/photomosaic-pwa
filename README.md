# Photomosaic PWA

A browser-based **photomosaic generator** — recreate one picture out of a grid of your own photos. It's a Progressive Web App: installable, works offline, and **everything runs locally**. Your images are never uploaded; all the decoding and drawing happens on your device with Canvas.

This is the web counterpart of the JavaFX desktop app. The mosaic algorithm is the same; the browser's file/photo picker takes the place of the desktop `PhotoProvider`.

[You can try it out here](https://tauasa.org/photomosaic/) &#x1F517;
![Mosaic image](screenshot.png)

---

## Run it

Service workers and installability need the app to be **served over HTTP(S)** — opening `index.html` from `file://` won't work. Any static server does:

```bash
cd photomosaic-pwa
python3 -m http.server 8080
# then open http://localhost:8080
```

`localhost` counts as a secure context, so the service worker and the **Install** button work there. To deploy, drop the folder on any static host (GitHub Pages, Netlify, Cloudflare Pages,…) over HTTPS.

---

## Use it

1. **Choose target image** — the picture to recreate. (You can also drag an image onto the canvas.)
2. **Add photos** or **Add a folder** — the tiles to build it from. On a phone, *Add photos*
   opens your photo library or camera. Where it's set up, **Add from Google Photos** picks
   them from your Google Photos library instead.
3. Tune the **grid**: columns × rows, cell size, colour blend, and anti-repeat.
4. **Generate mosaic**, then **Download PNG**.
5. **Compare** — drag the divider across the picture to see the original on the left and the
   mosaic on the right. The arrow keys move it too.

Tip: more tiles and a higher *blend* both improve how faithful the result looks; *anti-repeat* trades a little colour accuracy for more variety in which photos get used.

---

## Google Photos

*Add from Google Photos* opens Google's photo picker, the same way the desktop app does. You sign in to Google in a popup, choose photos in Google's own window, and select **Done**. Each pick is downloaded from Google straight to your browser at 256 px and becomes a tile. Nothing goes to any other server. The sign-in token stays in the page's memory and is gone when you close or reload it. Picks aren't saved between visits.

The button only appears when `index.html` carries a Google OAuth client ID. The one in this repo works when the app is served from `http://localhost:8765`, so run it with `python3 -m http.server 8765` and open `http://localhost:8765`. To serve it from anywhere else, add that origin to the client or use your own:

1. In the [Google Cloud Console](https://console.cloud.google.com), enable the **Google Photos Picker API** for your project and configure its OAuth consent screen.
2. Create an **OAuth client ID** of type **Web application**. Under *Authorized JavaScript origins*, add every origin the app is served from, such as `http://localhost:8080` and your HTTPS host.
3. Put the client ID in `index.html`:

   ```html
   <meta name="google-client-id" content="1234-abc.apps.googleusercontent.com" />
   ```

A client ID isn't a secret: browsers see it whenever someone signs in. It only works from the origins you listed. The requested scope is read-only (`photospicker.mediaitems.readonly`), and Google handles the sign-in.

---

## What's in here

```
photomosaic-pwa/
├── index.html              app shell + layout
├── styles.css              design tokens + responsive UI
├── app.js                  mosaic engine + UI wiring + SW registration
├── manifest.webmanifest    installable-app metadata
├── sw.js                   offline-first service worker (caches the shell)
├── icons/                  192 / 512 / maskable / favicon
└── README.md
```

---

## How it works

- **Tile signatures** — each tile photo is downscaled to 8×8 and averaged to a single RGB.
- **Per-cell colours** — the target is drawn into a `columns × rows` offscreen canvas, so each pixel is the average colour of one cell.
- **Matching** — every cell picks the nearest tile by a *redmean-weighted* colour distance (a cheap perceptual approximation), with an optional penalty that discourages reusing the same photo too often.
- **Compositing** — the chosen tile is drawn scaled into the cell, then optionally washed with a translucent layer of the cell's true colour (the *blend* control).

Generation runs in row-sized chunks with a frame yield between rows, so the progress bar updates and the UI stays responsive even on large grids.

### Ideas for later
- A **Web Worker + OffscreenCanvas** path for very large outputs.
- **Lab / CIEDE2000** matching for more faithful colour.
- A **k-d tree** over tile signatures for big libraries.
- **File System Access API** to remember a chosen tile folder between sessions.

---

## Versions

Two numbers, kept apart:

- **The app version** is `APP_VERSION` at the top of `app.js`, shown in the About dialog. It matches the desktop app's version, `<version>` in [tauasa/photomosaic](https://github.com/tauasa/photomosaic)'s `pom.xml`, and is changed by hand when that changes.
- **The cache number** is `CACHE` in `sw.js` and the `?v=` on both links in `index.html`. It goes up on every release that changes `app.js` or `styles.css`, all three together, so browsers drop their cached copies.
