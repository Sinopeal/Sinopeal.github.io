# Vendored graph dependencies

These files are checked in so the knowledge-graph page has no runtime CDN
dependency. Load order matters (see `../index.html`):

1. `cytoscape.min.js` — graph rendering, hit-testing, zoom/pan
2. `d3.min.js` — `d3-force` simulation in `../app.js`

Versions:

| Package | Version | License | Source |
| --- | --- | --- | --- |
| cytoscape | 3.34.4 | MIT | https://www.npmjs.com/package/cytoscape |
| d3 | 7.9.0 | ISC | https://www.npmjs.com/package/d3 |

The license files are included next to the bundles. Do not edit the vendored
files; update them by re-copying the matching npm dist files and bumping the
versions above.
