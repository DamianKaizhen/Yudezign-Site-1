# 3D gallery (home page)

The source of the site's home page gallery. Run python scripts/build-gallery.py to publish it to public/gallery.
node scripts/gallery-data.mjs (part of npm run build) fills its Portfolio and Finishes panels from src/data.

- index.html, style.css, main.js: the hall viewer (three.js, loaded from a CDN). exhibit.html, exhibit.js: one exhibit
  on its own.
- assets/models, assets/bake, assets/photos-sm, assets/gallery.json, assets/movables.json: one model per exhibit, baked
  lighting, wall textures, layout, and the doors, drawers and light strips.
- pipeline/: the Blender 5.3 scripts that place the exported Yukon designs in the hall, bake the lighting and
  export the models. They read design exports from a local work folder and are kept here for reference.

Rules: only real designs we have sold or built are shown, and no customer or street names appear on the page.
The folders assets/video, assets/photos, assets/portfolio, assets/swatches and assets/site.json are local only and
ignored by git; the published gallery uses the copies under public/.

## How the exhibits are built

1. Export each design from its Yukon `.mrs` file with the `yudezign-mrs-format` skill:
   `python mrs_export.py <scene.mrs> <sold>/<folder> --formats glb --room all --movables --leds --max-texture 1024`.
   `--movables` keeps every real door, lift-up flap and drawer as its own part and writes `<name>.movables.json` with the
   design's own hinge line or pull direction and its limit (90 degrees, 450 or 500 mm). Filler panels, exposed end panels
   and false fronts stay fixed. `--leds` places a light strip under each wall cabinet that has a hinged door. The designs
   do not draw their lighting, so the strips are placed, not read from the file.
   The exporter also treats a front as ONE door when the design builds it from several pieces: overlay panels move with
   the door or drawer they cover (the showroom pantry), and a framed glass door stored as two stiles gets its rails and
   glass (the master bath, the walk-in closet). The showroom kitchen needs `--keep-pictures 4772CFDC_10625,wa4925_calcutta`
   so its glazed uppers and marble splashback are not treated as a board finish.
2. `python pipeline/layout_v2.py` writes `pipeline/layout.json` and `assets/gallery.json` (exhibit order, stops, wings).
3. `blender -b -P pipeline/build_gallery2.py -- <sold> <out>` places the exhibits, bakes the hall, and writes one model per
   exhibit (`models/<sku>.glb`) plus `movables.json` (doors, drawers and light strips in hall coordinates). About two
   minutes with a GPU. Then `python pipeline/post_bake.py <out>/bake <out>/bake_post`.
4. Copy `models`, the post-processed `bake` and `movables.json` into `assets/`, then run `python scripts/build-gallery.py`.

Source scenes (2026-11-23): showroom designs under `Yukon Flooring Showroom/00 REVISED/` (Kichen 1v5, MasterBathv2,
GarageCabinetv2, Coffee Bar Area), the mudroom under `HoustonShow2026/BoothPlanV3/Mudroom`, and the two client designs in
`C:\yudezign-mrs-lab` (tg-office, tg-reception).

## The two viewers

- `index.html` + `main.js`: the hall. It loads one model per exhibit. Select a door or drawer to open it, or use "Open doors
  and drawers" on the exhibit's card. The Lighting panel dims the hall and sets its warmth, and switches, dims and sets the
  colour (2700 K to 6000 K) of the cabinet lights.
- `exhibit.html` + `exhibit.js`: one exhibit on its own, for a service page (`/gallery/exhibit.html?sku=<sku>`). Drag to
  turn it, open doors and drawers, and set the room and cabinet lighting. Nothing is baked there, so every control applies.
  A service shows its exhibit when it has an `exhibit` entry in `src/data/services.ts`.
- **Change finish** (exhibit viewer): shows the door and drawer fronts in any of the 20 standard colours, using the site's
  own swatch images (`site.json`). It recolours materials named "Door face ..." / "Drawer face ..." only; the pipeline
  keeps those apart from the carcass, and fronts named "Glass front" / "Fixed front" are left alone.
- **Change finish** (hall, 2026-12-03): each exhibit's card has a **Change finish** control that opens a swatch strip (the 20
  standard colours plus "As built"). It recolours every door/drawer front of that exhibit at once in place — the fronts stay
  live materials in the hall, only the hall shell is baked — leaving worktops, glass, fixed fronts, hardware and wood accents
  as built. One list of front materials per exhibit (`faceMatsBySku`/`collectFront` in `main.js`), the choice persists per
  exhibit, and the strip collapses when the stop changes. This is the quick, one-tone version; the deep per-part customiser
  stays on the service pages, one tap away via "Customize this design". `?dbg` exposes `window.__faceMats`.
  Kept as built: a flat horizontal "Door face" board (a bench top, counter or desk/transaction top — `isFlatTop`, every
  exhibit), and any board listed per exhibit in `KEEP_AS_BUILT`. The mudroom is two-tone "blue and oak": only the blue
  doors and cubby unit (`Door face board 3`) take the finish; the oak panelled back, bench top and niche (`Door face
  board 2`) and the birch open-shelf interior (`Door face board`) are in `KEEP_AS_BUILT`. To work out which material is
  which in a design, open `?dbg`, read `window.__faceMats[sku]`, and tint each `Door face`/`Drawer face` material a flat
  colour in the console to see where it lands.
- **Part colours** (exhibit viewer): a design is divided into parts, one per as-built board finish (body, fronts, slat wall, desktop...), and a finish used both above and below 1.1 m is divided into Upper and Lower (fixed fronts come merged into one mesh, so `exhibit.js` divides a spanning mesh board by board). The Finish panel shows a chip per part with its as-built picture; picking one flashes that part on the model, and the next swatch colours only it. Up to six parts get a chip (the largest); small trims follow All. Chrome rods, the hamper and the slat wall are never recoloured. What takes a finish (2026-11-24, after Damian found toe kicks and a tower left out): the fronts plus every other board that shows a finish, i.e. toe kicks, end and top panels, open shelving, fillers and edges (`BoardEdgeMat`, `Plinth`, `Top Panel`, `Shelf Panel`... the pipeline merges boards by picture, so the name is only that of the first board). Boards of one as-built finish in one zone form one part, so a toe kick goes with the fronts it matches and gets its own `Toe kick` chip only when it was built in a different finish. Two more cases Damian asked for: a plain back panel that shows (the bath tower's back; the board behind a mirror comes in the same mesh and is left alone, found by the mirror's outline), and the outer face of a cabinet box that stands at the end of a run with no end panel over it (the garage's right side: faces flat on the design's left or right extreme). Left as built: the cabinet interiors (`uv_birch`, `texture_03`), worktops, mirrors, glass and fixed fronts. Check link: `?part=<n>:<name>` (repeatable).
- **Acoustic slat panels** (exhibit viewer): a stocked product with four finishes only (Royal Walnut DGM53, Walnut DGM109, Oak DGM197, White Oak DGM717; black DGM501 is left out until stock is confirmed). A slat part (`slatKind` in `exhibit.js`: the kitchen's `sw_dgm*` boards, the office's slat wall) has its own Slats chip, offers only those finishes, and is skipped when a board colour is applied to All. Textures in `assets/slat/` (made from the UFS catalogue band photos: `-band` for a flat board carrying the slat picture, `-wood` for modelled slats).
- **Cabinet lights:** each strip in `assets/movables.json` (`leds`) is drawn as a glowing bar plus a `RectAreaLight` as long as the strip (the worktop and the wall under it are lit along the run, and a polished top mirrors the line); the exhibit viewer adds a small point light per strip for the spill, and the hall lights the four strips nearest the camera. The kitchen and coffee bar strips come from the exporter (`mrs_export.py --leds`). The garage and both closets were placed with `exhibit.html?sku=<sku>&findleds`, which prints a strip under each run of upper doors with open space below (`findStrips` in `exhibit.js`); paste its output into `leds`. A re-run of `build_gallery2.py` rewrites `movables.json` from the exporter's data, so add those strips again afterwards. Every design has cabinet lighting since 2026-11-24 (Damian: each one needs some, kept moderate). Placed by hand in `leds`, in hall coordinates: the showroom closet (under-shelf strips on the left wing and vertical strips on the uprights, besides the strip under its top cabinets), the mudroom (in the open niche and under it), the master bath (open tower, floating shelves, glass cabinet), the office (under the three floating shelves) and the reception desk (a glow at the foot of its front). A strip shines down unless its `out` says which way it faces: an upright's strip is vertical and faces into its bay. These hand-placed strips are lost when `build_gallery2.py` rewrites `movables.json`; keep a copy and put them back.
- **Half walls and props:** `EXTRAS` in `pipeline/layout_v2.py` lists them per exhibit; `site_extras` in `build_gallery2.py` builds them in the hall's coordinates and joins them into the exhibit's model, so the single-exhibit viewer shows them too. A half wall hides an exposed flank (the reception desk's right side). Plants, vases and the basket are real models from Poly Haven (CC0) kept in `pipeline/props/` (see its README) and slimmed at build: `snake` (floor plant, 1.35 m), `bush`, `plant` (small succulent), `vase`, `tallvase`, `whitevase` (a jug), `basket`, `frame` and `blackframe` (standing picture frames; the picture faces +x, so `yaw=-1.57` turns it to the hall); `books` and `bowl` are still made in the script. Do not use script-made shapes for plants: Damian rejected them on sight (2026-11-24). `rel` places a prop across the design's footprint (0..1 = left..right, front..back; outside that range = beside it) and `m` places it in metres from the footprint's left front corner (for a shelf); `drop=True` stands it on whatever surface is under that point, looking down from the height `from` (1.35 m unless given; set it just above the shelf you mean), and the log prints `PROP SKIPPED` when there is none; `yaw` turns it (random when left out); and `swaps` replaces a stand-in box in the design (found by its picture's name, e.g. the closet's `sc_hamper`) with a model.
- **Customize this design** (hall): a card link to the service page that shows the same exhibit (`PAGE` in `main.js`; `scripts/build-gallery.py` fails if it disagrees with `src/data/services.ts`). The page scrolls to `#exhibit-3d` and opens the viewer's Finish panel.
- **Light and dark theme (2026-11-25):** the visitor's choice is stored as `yz-theme` (`light` or `dark`; dark is the default) and shown as `data-theme="light"` on `<html>`. The site, the hall and the viewer are on one origin, so they share the key: the site's switch is `ThemeToggle` in `GalleryLayout` (`src/lib/theme.ts`, colours in `src/index.css` under `:root[data-theme="light"]`), the hall has its own switch in the bar, and the viewer has none: it follows the page that frames it through the `storage` event. The hall's light is baked for the dark room, so the light theme does not swap textures: `lightShade` in `main.js` repaints each baked surface as a pale one that keeps the bake's shading (`uLift`, `uMode`), and `setLighting` also sets the fog, ceiling, sky light and bloom for the theme. The viewer swaps its floor, wall and background colours (`ROOM` in `exhibit.js`). Photos (lightbox, portfolio tiles) stay on a dark ground in both themes. Check link: `?theme=light`.
- Check links: `?finish=<name>` and `?view=<turn>,<tilt>,<distance>` in the exhibit viewer; `?stop=<n>` jumps to a stop, `?open` opens everything, `?led=<on>,<level>,<kelvin>` sets the cabinet lights.

## Done 2026-11-23

- Doors, flaps and drawers open on all seven exhibits (92 moving parts). Cabinet lights on the kitchen and the coffee bar.
- The island kitchen is out; the showroom garage cabinet is in.
- Service pages for kitchens, vanities, home office, garage and laundry / mudroom show their exhibit in 3D.
- Every public page uses the gallery style (`GalleryLayout`), with the full menu and footer. Only `/classic` keeps the old one.
- The Areas Served links in the Resources panel are on.

## Still to do

- **Showroom closet.** In the hall as `showroom-closet` (2026-11-24). The showroom closet exists only as a KD Lite drawing, so
  it was rebuilt as a Yukon scene in the design lab (`C:/yudezign-mrs-lab/showroom-closet`, its README lists what is a
  stand-in). The hall uses the `--hall` build (SC1h: the L without the dresser, which would stand with its back to
  visitors); SC1 is the whole room.
- **Closet Systems page (2026-11-24):** shows `showroom-closet`, the same closet as the hall; Damian found the walk-in master closet too big there. The `master-closet` model is still built but no page shows it.
- **Closets.** The sold walk-in master closet is in (`master-closet`, exported from the scene submitted to the factory, in the
  job's `Master Closet/To Submit` folder). It is a whole room, so it is built with `hall=False` in `layout_v2.py`: it gets a
  model for the Closet Systems page (`exhibit.html?sku=master-closet&room`, viewed from inside) and does not stand in the hall.
  Still to do: the Yukon showroom closet (`00 REVISED/New Closet`, PDF only, needs rebuilding in Yukon with the design lab),
  and deciding whether a closet stands in the hall.
- **Props:** the showroom closet's shelves are dressed (baskets, vases, picture frames, small plants; 2026-11-24). Clothes and shoes (Damian asked for some, not too many): pairs of shirts on hangers in four colourways on two rods, three pairs of shoes, a handbag and a straw hat. Poly Haven has none, so these come from Sketchfab models licensed CC BY 4.0 (found through the Objaverse index), slimmed by `pipeline/prep_wardrobe.py` into `pipeline/props/<name>/<name>.glb`. CC BY needs a public credit: `credits.txt` is published to `/gallery/credits.txt` and linked from the hall's last screen and under each service page's viewer; add a line there for any new CC BY model. A prop that hangs takes `z` (its foot) instead of `drop`. Tried and left out: a white sneaker and a boot scan (worn or broken once slimmed), a rack of jackets (flat), an open wicker tray, an encyclopedia row and a square vase. A floor plant stands beside a design's flank against the wall, never out in the room.
- **Stocked RTA page:** photos and finishes only for now; a 3D RTA kitchen is undecided.
- The entertainment-centre service has no exhibit.
- Still to verify on the live site: a real quote submission, and the phone experience.
