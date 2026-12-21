# zoomwarp

One picture, house to planet. Type an address and get an image whose center is
rooftop scale and whose rim is the far side of the Earth — or two addresses,
joined conformally by everything between them.

**Live:** https://zoomwarp.zfargo.com

Everything runs in the visitor's browser (`docs/warp.js` in a Web Worker): it
works out which web-map tiles each output pixel needs at the zoom matching the
local scale there, fetches them straight from the tile server, and bilinearly
blends the two bracketing zoom levels so there are no seams. No backend, no
API keys.

Shapes: **disk / square** (power-law azimuthal zoom), **strip** (log-polar
unwrap = oblique Mercator with you at the pole), **bridge** (stereographic +
Möbius + complex log: both places are poles), **dumbbell** (two strips meeting
at the far side of the Earth).

Tiles © Esri, Maxar, Earthstar Geographics and the GIS User Community.
Geocoding: Photon (komoot) over OpenStreetMap, Nominatim as fallback.

`node tools/test.js` checks the JS geometry against the original Python
(`python/`, not published) and prints tile budgets.
