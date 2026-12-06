# IGC Skew-T

IGC Skew-T turns paraglider and glider flight logs (`.igc`) into skew-T log-P diagrams of the air your vario
measured on the way up or down. Drop in one or more flights to see the temperature and dewpoint profile,
layer lapse rates, inversions, freezing level, condensation level (LCL) and trigger temperature. Each flight is
overlaid in its own colour, so you can watch the day's profile change from morning to afternoon.

Everything runs in your browser. Your files are never uploaded.

**Live app:** <https://jessecrocker.github.io/IGC-skewT/>

![Skew-T of the four sample Leaf flights from 3 December 2026, with the flight list and the hover readout](docs/screenshot.png)

## Using it

1. Open the app and drop one or more `.igc` files anywhere on the page, or use **Open IGC files**. To try it
   first, click **Load sample flights** (four short Leaf-vario descents from 3 December 2026).
2. The skew-T zooms to your data (**Fit data**). Switch to **Context** to see the profile against a wider slice
   of the atmosphere. The chart's right axis, and its `LCL … m ISA` label, give ISA pressure altitude (height
   in the standard atmosphere). That can differ from GNSS height by 100–200 m depending on QNH and
   temperature. The readout, **Stats** and **Parcel** give GNSS-based altitudes.
3. Hover over or touch the chart to read time, pressure, altitude, T, Td, RH, spread, θ, mixing ratio, local
   lapse rate, vario and the vario's wind estimate at the nearest measured level of each flight. On a phone,
   tap to read a level, or touch and hold, then drag to scan up and down; a plain swipe scrolls the page. The
   time-series panel below the chart follows the flight under the cursor. You can hover the time series too.
4. In the **Flights** list, click a flight to show only that flight and click it again to show all. Use the
   checkbox to hide a flight and **×** to remove it. **Remove all** clears the list and offers **Undo** for a
   few seconds.
5. **Stats** summarises each visible flight. **Processing** controls how the raw samples become a profile.
   **Display** controls what is drawn and the altitude and wind units. **Parcel** lifts a surface temperature
   you enter (for example a forecast maximum) to estimate the thermal top and whether, and where, cumulus
   would form. The **LCL** in Stats is for the air measured at the lowest level, unheated, so it is the cloud
   base only if thermals from there reach it.
6. Use **Export** to save the skew-T as SVG or PNG. Your display, processing, parcel and theme settings are
   remembered in this browser. Flight files are not stored.

## Supported loggers

The app accepts any IGC file that logs outside air temperature (`OAT`), and optionally relative humidity
(`HUM`), either in K records declared in the J record (Leaf) or as B-record extensions declared in the I
record (for example LXNAV). When the logged temperatures are whole degrees, Stats says so and raises its
thresholds: one 1 °C step across a thin layer is not evidence of an inversion. Without humidity there is no
dewpoint, but the temperature profile and lapse rates still work.

Pressure altitude in the B records is preferred, because it converts exactly to the static pressure. A file
without a barometer (pressure altitude `00000` throughout, or `HFALP` declared `NIL`) falls back to GNSS
altitude, and Stats warns that the pressures are estimated.

It is tuned for the [Leaf](https://github.com/DangerMonkeys/leaf) vario (firmware v0.2.5 and later). A file is
recognised as Leaf when its A record starts with `XLV` or its `HFFTY` header mentions Leaf.

### Leaf specifics

- **Units.** OAT is in °C and HUM in %RH, both with 0.1 resolution, logged about every 20 s. B-record pressure
  altitude is referenced to ISA (1013.25 hPa), so it converts exactly to the static pressure the vario
  measured. GNSS altitude is height above mean sea level. Wind (`WDI`/`WSP`) is the vario's own circling-based
  estimate. It is coarse and persists once set, so treat the barbs as a hint. The app averages it per 100 m and
  skips the first 30 s after an estimate appears.
- **RH sensor offset.** The temperature/humidity chip sits inside the case. The firmware subtracts 3 °C from the
  temperature to correct for self-heating, but it does not correct the humidity, so the logged RH refers to the
  warmer chip (OAT + 3 °C). With the **RH sensor offset** on *Auto*, dewpoint for Leaf files is computed from
  RH at OAT + 3 °C. This avoids a dewpoint about 3 °C too low. Other loggers use an offset of 0. You can
  override the setting in **Processing**.
- **Heat soak and sensor lag.** The sensor warms up in your pocket and harness. Right after launch the logged
  temperature drops 1–2 °C in the first 20–40 s, faster than the air can change, and a vario that was kept
  somewhere warm can read too warm for a minute or two. **Trim after takeoff** (default 60 s) drops the start
  of the flight, and **Stats** warns about heat soak when a longer trim looks necessary. The sensor also lags
  the air a little. **Sensor lag τ** applies a first-order correction
  (T<sub>air</sub> ≈ T<sub>sensor</sub> + τ·dT/dt). The default of 30 s is what the sample Leaf flights
  support (roughly 15–45 s); much larger values invent structure that is not in the air. The sensor warms
  again after landing, so time on the ground is excluded. That includes ground stops between flights in one
  log, such as a top-landing or the wait after a lift or cable-car ride (the ride itself counts as ground);
  the trim applies again after each relaunch. **Logged T** shows the uncorrected values faintly
  for comparison. A profile steeper than dry adiabatic (9.8 °C/km) usually means lag, not superadiabatic air.
  Not all early cooling is an artefact. In flights 3 and 4 of the samples the temperature minimum sits at about
  the same altitude (roughly 1,250–1,290 m) although they reach it at different times after launch, so most of
  that cooling is a real inversion. The two earlier flights put the minimum lower and read warmer above it.
- **Accuracy.** The sensor is good to about ±0.2 °C and ±2 %RH, so inversions smaller than about 0.5 °C and
  small dewpoint wiggles are noise.

A typical vario sounding is a few hundred metres deep. Lapse rates, inversions, freezing level, LCL, trigger
temperature and the mixing-ratio profile are meaningful at that depth. CAPE, CIN, LFC/EL and stability indices
are not, so the app does not show them.

## Development

Requires Node.js 22.12 or later on an even-numbered (LTS) line, such as 22 or 24. CI uses 24, as does
`.nvmrc` (`nvm use`). Vitest does not support Node 25.

```sh
npm i            # install dependencies
npm run dev      # start the dev server (http://localhost:5173)
npm test         # run the unit tests (Vitest)
npm run build    # typecheck and build the static site into dist/
npm run preview  # serve the production build locally
```

The app is a static single-page app built with Vite and TypeScript. Charts are D3-assisted SVG. The code
lives in `src/`:

- `src/igc/`: IGC parser
- `src/thermo.ts`: thermodynamics
- `src/sounding.ts`: turns a flight into a sounding (lag correction, phases, stats)
- `src/skewt/`: skew-T renderer
- `src/timeseries/`: time-series chart
- `src/ui/` and `src/main.ts`: application shell
- `src/style.css`: theme tokens shared by all components

## Deploying to GitHub Pages

The workflow in `.github/workflows/deploy.yml` tests and builds the site on every push to `main` (or when run
manually) and publishes `dist/` to GitHub Pages.

1. Push the repository to GitHub.
2. One time only: in the repository, go to **Settings → Pages** and set **Source** to **GitHub Actions**.
3. Push to `main`. When the workflow finishes, the site is live at `https://<user>.github.io/<repo>/`. This
   repository's site is <https://jessecrocker.github.io/IGC-skewT/>.

The build uses a relative base path, so it also works from any other static host or subdirectory. It also
writes `third-party-licenses.md` next to `index.html` with the licence notices of the bundled dependencies.

## Privacy

Files are read and processed entirely in your browser. Nothing is uploaded, and the app never contacts any
other server. The only request it makes after loading fetches the bundled sample flights from the same site,
and only when you click **Load sample flights**. Only your display, processing, parcel and theme settings are
saved, in this browser's local storage. That includes any parcel surface temperature you typed. Flight data is
never stored and disappears when you close the tab.

## Acknowledgements

- Thermodynamic formulas follow [MetPy](https://github.com/Unidata/MetPy) (BSD-3-Clause, © Unidata) and
  Bolton (1980). Results are tested against MetPy.
- The [Leaf vario firmware](https://github.com/DangerMonkeys/leaf) source was the reference for its IGC
  extensions (OAT/HUM K records, B-record wind and vario fields) and for the sensor behaviour described above.
- Charts use [D3](https://d3js.org/) (ISC, © Mike Bostock). The deployed site ships its licence in
  `third-party-licenses.md`.

## License

[MIT](LICENSE) © 2026 Jesse Crocker. The sample flights in `sample-data/` are published with the pilot's permission.
