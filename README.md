# God's Eye

Monarch's God's View: the live 3D globe for Jarvis, behind the Jarvis key and opened by voice
("go to Shibuya Crossing", "show me the radar over Phoenix").

It puts the world in one view: live aircraft, ships, satellites, earthquakes, fires, public cameras,
traffic, weather radar, satellite clouds, lightning, wind and cyclone tracks. Ask for a place or a layer
and the globe flies there. Street View and live camera windows open where they are available.

## What this copy adds

- **The Jarvis door** (`jarvis-gate.mjs`): God's View runs on `127.0.0.1` inside the container and the
  gate is the only thing the internet reaches. Jarvis posts the key to `/__jarvis`; the gate checks it
  with Jarvis, sets a signed 30-day session cookie bound to that key, and opens the view Jarvis asked
  for. `/__health` is open for Railway, `/__logout` clears the cookie.
- **Voice handoff** (`jarvis-go.js`): a Jarvis link can fly to a place, open Google Street View there,
  and open the live CCTV window when a public camera is within 25 km. The gate also adds the
  `← JARVIS` button, the "Open with Jarvis" door, and the correct http Origin for same-site camera frames.
- **Big-text layout fixes** in the left and right panel rails, so an open side panel takes the whole
  lane instead of squeezing between the corner readouts.
- **Railway packaging**: `Dockerfile` starts the gate, `railway.json` sets the health check and the
  first-start allowance, and the 68 MB of demo media in `docs/media/` is left out.

`JARVIS.md` has the detailed notes and the procedure for copying a newer upstream tree.

## Run it locally

Node.js 24.14+ or 26.x:

```bash
npm ci
npm run doctor
npm run dev
```

Open `http://localhost:4173`.

The Jarvis door instead of the plain dev server:

```bash
node jarvis-gate.mjs
```

Environment: `JARVIS_URL` (the Jarvis it asks), `GATE_SECRET` (a long random string), optional
`GATE_HOSTS`, and any God's View keys from `.env.example` (Google Maps / Cesium ion for photoreal 3D,
AISStream for ships, FIRMS for fires, OpenAI for the voice agent, TomTom for live traffic). No key is
required to start; keys can also be added in the app under **POWER UP → Provider Settings**.

## Deploy

Railway, built from the `Dockerfile`, health check `/__health`. Set `GODSVIEW_URL` in Jarvis to the
public URL. Rotating `JARVIS_KEY` in Jarvis ends every session the old key opened.

## Data and keys

Every layer is listed with its provider, terms and attribution in `DATA_SOURCES.md`.
Third-party software notices are in `THIRD_PARTY_NOTICES.md`.

## License

MIT. See [`LICENSE`](LICENSE). Third-party data and assets remain with their own owners and licenses.

© 2026 Nav
