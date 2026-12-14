# Segmentation Review

**Open it:** <https://bbsanti.github.io/seg-review/>

Check segmentation output frame by frame. Each original frame is laid over its segmentation visualization, and the
**Original opacity** slider fades between the two. Zoom in to check the edges. Everything runs in your browser: no image
is uploaded anywhere.

This is the browser version of the desktop `seg_review.py` tool, with the same opacity, zoom, issue-box and delete
controls.

## What it opens

- **Fabinator output.** A session folder with `imgs/frame_N.png` and `visualizations/viz_N.jpg` (plus `masks/`,
  `tracking/` and the rest), or the exported `.zip` itself.
- **Review Tool output.** A folder of `N.bmp` frames next to their overlays, named either `segmneted_N.bmp` or
  `segmneted_N_1_<model>_<size>.bmp`. The overlay already holds the darkened frame, so at 0% you see exactly what the
  Review Tool showed.
- **A parent folder**, local or on the NAS, full of unzipped exports and game folders. Every session inside it is found,
  up to six levels down. Step through all of them, or pick one from the list at the top left.

Use **Open folder…** or **Open zip…**, or drag a folder or zip onto the page. Browsers can't open a typed path. The
folder picker reopens where you were last time, and Chrome and Edge also list your recent folders on the start screen.

Zips are read in place. Only the frames and visualizations you look at are read; the masks are never loaded, so 8 GB
exports open in a second or two.

Fabinator assets are matched by the trailing number of each file name (`frame_000740.png`, `viz_000740.jpg`,
`frame_000740.npy`). Folders whose name starts with `_` or `.` are skipped, for example `_DELETED_FRAMES`.

## Keys

| Key | Action |
|---|---|
| ← / → | previous / next frame (or click a frame in the list) |
| Home / End, PgUp / PgDn | first / last frame, 10 back / forward |
| ↑ / ↓ | original opacity +10% / −10% |
| Space | flip between 0% (segmentation only) and 100% (original only) |
| Mouse wheel | zoom at the cursor, up to 800%. Pixels stay sharp from 200%. |
| Drag | pan while zoomed in |
| F / double-click | fit to the window. The zoom is kept while you step through frames. |
| H | show or hide the issue boxes from the session's `issues.json` (yellow GAP, cyan LIMB, magenta MISS) |
| Z | zoom to the next issue of this frame |
| Delete | folder: move every file of this frame, in every subfolder, to `_DELETED_FRAMES`. Zip: mark the frame for removal (again to unmark). |
| Ctrl+Z | undo the last delete or mark |

## Deleting frames

In a folder, Delete needs **Chrome or Edge** and a folder opened with **Open folder**. The browser asks once for
permission to edit that folder. Folders opened in other browsers are read-only.

Deleted files are moved, not erased, into `_DELETED_FRAMES/<session>/<subfolder>/` in the folder you opened, so Ctrl+Z
can put them back. That matches the desktop tool when you open the folder above the sessions. If you open a session
folder itself, `_DELETED_FRAMES` lands inside it, so empty it before zipping the session.

## Removing frames from a zip

In a zip, Delete **marks** the frame instead (struck through in the list, with a red badge on the frame). Press Delete
again to unmark it, or Ctrl+Z. The menu at the top of the list can show only the marked frames, so you can check them
before saving. Marks are remembered in this browser, so a reload or reopening the same zip loses nothing.

**Save cleaned zip…** then writes a new zip without every file of the marked frames, matched the same way as a folder
delete (`imgs`, `visualizations`, `masks`, `tracking`, ... for Fabinator; `N.bmp` and its overlays for the Review Tool).

- The zip you opened is never changed, and the tool refuses to save over it.
- Kept files are copied byte for byte and nothing is recompressed, so it takes one straight copy of the zip: a few minutes
  for a 7 GB export on a local disk, longer to or from the NAS. Save to a local disk when you can.
- Nothing else is edited. `session_metadata.json` and `image_index.json` describe the source video or folder, which still
  has every frame, so the cleaned zip is exactly what zipping the folder after a Delete would give.
- After saving, the tool reads the new zip back (size, every file name, every entry header) and says so.
- Chrome and Edge ask where to save. Other browsers download it.
