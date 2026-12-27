# Video display spelling: Chrome proof

Real `/usr/bin/google-chrome`, 26 December 2026. Before is production Video; after is the changed local server with the `video-pages.test.js` feed/identity fixtures. This is not a production deployment.

Both home and person routes were checked at 390 and 1280 px, in frost/dark and daylight/light: 16 page visits total. All returned 200 with no JavaScript errors or horizontal overflow. Before cards show `@alex`; after fixture cards show `@Streamer`, with `/@streamer` unchanged in addresses. The first-HTML assertions run without browser decoration.

Local fixture avatars/thumbnails have no image bodies, and the loopback hostname makes the Frame label itself Network. These are fixture limitations, not name failures.

[Before measurements](name-display-proof/chrome-before.json) · [After measurements](name-display-proof/chrome-after.json)

| Mode | Production before | Local fixture after |
| --- | --- | --- |
| Dark, 390 px | ![Before dark](name-display-proof/before-home-390-dark.png) | ![After dark](name-display-proof/after-home-390-dark.png) |
| Light, 390 px | ![Before light](name-display-proof/before-home-390-light.png) | ![After light](name-display-proof/after-home-390-light.png) |

The Shared real-Chrome regression separately verifies `@alex` becoming `@Alex` while equipment remains applied.
