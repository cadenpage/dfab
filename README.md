# DFAB sewing workbench

Draft made-to-measure Shale shorts or an Albert apron and make modular tracing frames for a Bambu Lab P1S.

Choose **Add a person** and save the body measurements you have. The local workbench can fill empty shorts fields from a private `local-designs/starter-estimates.json` file if one is configured. Measurements default to inches, with centimeters available. Each browser and address stores profiles, imports, and fit adjustments separately.

## Make your own project

1. Download the **Circle skirt** from [OpenSloper’s example patterns](https://docs.opensloper.com/getting-started/examples/). In DFAB, choose **Add pattern**, name the project, and import the `.sloper` file.
2. Select your profile. The circle skirt needs **Waist** and **Waist to knee**. When its pieces appear, choose **Download STL ZIP**.
3. To edit it, choose **Download editable design** and **Export OpenSloper measurements (.slm)**. Open the pattern in [OpenSloper Design](https://www.opensloper.com/design/) and load your `.slm` with **Measurements…**.
4. In **Variables**, change the formula for `length` to `@waist_to_knee - #band_width - 5cm`. Choose **Save as…** to save a new `.sloper`.
5. In DFAB, open the same project and choose **Replace design**. Select the edited file. Switch profiles to check the same edit against different measurements. Choose **Download STL ZIP** again for the updated parts.

DFAB runs OpenSloper’s browser engine locally. The design holds the formulas and DFAB supplies saved profile values under the design’s measurement keys. The project lists any missing values and any measurement keys without a DFAB field. For a fixed-size project you can also import a full-scale OpenSloper SVG.

The built-in Shale project redraws as you change its inseam, ease, leg fit, crotch seam ease, or crotch drop. Save body measurements in the person’s profile and adjust fit on the project. FreeSewing owns the built-in Shale drafting rules. For custom projects, OpenSloper’s `.sloper` file holds the drafting rules, the `.slm` holds the body measurements, and the full-scale SVG holds the resulting paths for one person and fit.

Open [Shorts](public/elastic-shorts.sloper) and choose a saved profile. Adjust **Inseam length**, **Seat ease**, **Crotch rise**, **Front crotch room**, and **Leg opening** in quarter-inch steps. The starter adds 4.25 in of seat ease, 0.5 in of front crotch extension, and 2 in to each leg opening. Crotch rise lowers both front and back when increased. DFAB saves slider adjustments per project and profile and uses them for the preview and the next STL ZIP. The baseline values and their formulas are editable in OpenSloper.

### Edit the linked shorts file

1. Run DFAB through the local Vite dev or preview server. Use the same browser and address where you saved your profile.
2. Put a copy of your current Shorts design in `local-designs/elastic-shorts.sloper`. DFAB adds it to the project picker in a new browser. If you previously imported the Shorts design, open it and choose **Link local file**.
3. Choose **Edit in OpenSloper** in Shorts. The local editor opens the linked pattern with your selected profile. Edit the design and click **Save** or press **Ctrl/Cmd+S**.
4. Refresh DFAB. It rereads the file and drafts for the selected profile and its fit settings. Choose **Download STL ZIP** to regenerate the frames. **Unlink local file** keeps the last loaded design as an ordinary import.

To use a folder synced by Google Drive for desktop, put the Shorts file in that folder. Add `DFAB_SHORTS_FILE="/absolute/path/to/elastic-shorts.sloper"` to `.env.local` and restart the local server at the same address. In Finder, mark the synced file as available offline if you edit without a connection. DFAB reads and saves this file directly. The measurement profile stays in your browser.

### Build for a hosted site

Run `npm run build:hosted` and serve `dist-hosted` over HTTPS. The hosted workspace opens with **Connect Google Drive** and shows the account’s projects and profiles after connection. **New project** creates a blank `.sloper` and opens the editor. Use **Import pattern** for an existing file or **Browse pattern templates** for Shorts, Circle skirt, or Tote bag. Imported SVG outlines retain their cut size and become editable geometry. **Download editable design** exports the current `.sloper`.

### Connect Google Drive

Choose **Connect Google Drive** on the home screen. New projects and people you save are written as `.sloper` pattern and `.slm` profile files. DFAB creates a private **DFAB Sewing Patterns** folder the first time you save if this account has no linked workspace folder. To bring in an existing design or measurement file, download it from Drive once and use **Import pattern** or **Import OpenSloper profile**. To resume on another device, connect the same Google account. DFAB lists the files it has permission to use. Fit sliders are stored per browser. The local workbench also supports projects and profiles stored on this device.

The browser uses Google Identity Services and the Drive API with the `drive.file` permission. Register the exact local and hosted origins on the OAuth web client. Use `VITE_DFAB_GOOGLE_CLIENT_ID` for the public OAuth client ID and `VITE_DFAB_GOOGLE_HOSTED_ORIGIN` for the hosted origin. The hosted build uses no Google API key. For local development only, `DFAB_LOCAL_GOOGLE_PICKER_KEY` and `VITE_DFAB_GOOGLE_PROJECT_NUMBER` can enable optional file and folder pickers with a key restricted to localhost and the Picker API.

The standalone GitHub Pages repository uses `gh-pages` as its publishing branch. Build with the hosted configuration, publish the contents of `dist-hosted` at the root of that branch, and retain the `.nojekyll` file so Pages serves the `_dfab` editor folder. Use the matching origin and homepage/privacy URLs in Google Cloud. The `local-designs` folder is private and excluded from the repository and hosted build.

Open the built `dist/index.html` to use the workbench directly. It includes its scripts and styles in the same file. To rebuild it from a fresh checkout, run:

```sh
cd sewing-workbench
npm ci
npm run build
```

For a local URL you can return to with the same profiles, use:

```sh
npm run preview -- --host 127.0.0.1 --port 5174
```

Run `npm run dev` while editing and `npm test` to check profiles, drafting, and print geometry.

## Follow the geometry

- `src/draft.ts` reads the required measurement keys and actual cut paths from FreeSewing. `src/profiles.ts` stores dimensions in millimeters and determines which values a given project still needs.
- `src/geometry.ts` turns the cubic cut curves into polylines using adaptive subdivision. `src/frame.ts` builds the rail, splits it on a grid, and fits mating dovetails within the rail. DFAB compares intact turns, cuts across one arm, and separate corner links to find compact layouts with fewer joints.
- `src/engraving.ts` places IDs inside the rails. `src/mesh.ts` builds the recessed lettering, and `src/export.ts` writes the STL files and PNG and SVG assembly maps.
- `src/plates.ts` rotates and arranges the exported meshes flat on P1S plates and writes one 3MF per plate. The ZIP’s `assembly.txt` lists the pieces on each plate and which tabs fit which sockets.

## First print

1. Download **Joint tests** in P1S print setup and import the arranged 3MF. Match the numbered tab and socket pairs. The four fits range from 0.10 mm interference to 0.05 mm clearance per side. The tracing frames and test pieces are 1.5 mm thick.
2. Choose the fit that presses together by hand, lies flat, and stays aligned while tracing. DFAB remembers your selection. Use **Layout priority** to compare plate count and link count.
3. For a P1S with a 0.4 mm nozzle, try **0.28 mm Extra Draft** in Bambu Studio. Compare slice times with the stock line widths and with a moderate increase to inner-wall and solid-infill widths. Keep the outer-wall width and filament flow limit at their preset values. Print the test and frames with the same slicer settings.
3. In Bambu Studio, select your P1S profile and use **File → Import → Import File**. Import one 3MF from the ZIP’s `plates/` folder per empty plate to load the parts in position. Confirm the layout after setting material and brim. Use the loose STLs if you want to arrange the parts yourself.
4. Place the parts with their engraved IDs facing up and lower each tab into the socket shown on the assembly map. Print one leg panel first and compare its chalk outline and corners to the full-scale SVG before printing the full set.

Align the indicated waistband edge with the fold in the fabric. Use the assembly map to transfer the grainline and any pattern markings. Keep the cutting pieces mirrored for the front and back legs.
