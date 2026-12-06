// Sidebar controls. Each group builds its DOM once and exposes `sync()` to push
// state back into the inputs, so dragging a slider never loses focus.

import type { FlightPhase, SoundingOptions } from '../types';
import { h, icon, ICONS } from './dom';
import type { AltitudeUnit } from './format';
import { formatAltitude, formatNumber, formatPressure, formatTemperature } from './format';
import type { ParcelStart, ParcelSummary } from './parcel';
import { defaultSurfaceTemperature, parseSurfaceTemperature } from './parcel';
import type { Action, DisplaySettings, ParcelSettings } from './state';
import { LAG_RANGE, SKEW_RANGE, SURFACE_TEMPERATURE_RANGE, TRIM_RANGE } from './state';

type Dispatch = (a: Action) => void;

let uid = 0;
function nextId(prefix: string): string {
  uid += 1;
  return `${prefix}-${uid}`;
}

/** Set an input's value unless the user is typing in it. */
function setValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  if (document.activeElement === input && input instanceof HTMLInputElement && input.type === 'number') return;
  if (input.value !== value) input.value = value;
}

/** Info button that shows `text`; `label` names the control it explains (the button's accessible name). */
function helpToggle(label: string, text: string): { button: HTMLButtonElement; panel: HTMLElement } {
  const panelId = nextId('help');
  const panel = h('p', { class: 'help', id: panelId, text, attrs: { hidden: true } });
  const button = h(
    'button',
    {
      class: 'btn-icon btn-ghost help-toggle',
      title: text,
      attrs: { type: 'button', 'aria-expanded': 'false', 'aria-controls': panelId, 'aria-label': `Explain ${label}` },
      on: {
        click: () => {
          const open = panel.hidden;
          panel.hidden = !open;
          button.setAttribute('aria-expanded', String(open));
        },
      },
    },
    [icon(ICONS.info)],
  );
  return { button, panel };
}

interface RangeControl {
  el: HTMLElement;
  input: HTMLInputElement;
  output: HTMLOutputElement;
}

function rangeControl(opts: {
  label: string;
  min: number;
  max: number;
  step: number;
  help?: string;
  onInput(value: number): void;
}): RangeControl {
  const id = nextId('range');
  const input = h('input', {
    id,
    attrs: { type: 'range', min: opts.min, max: opts.max, step: opts.step },
    on: { input: () => opts.onInput(Number(input.value)) },
  });
  const output = h('output', { class: 'control-value', attrs: { for: id } });
  const help = opts.help ? helpToggle(opts.label, opts.help) : null;
  const el = h('div', { class: 'control control-range' }, [
    h('div', { class: 'control-row' }, [
      h('label', { attrs: { for: id }, text: opts.label }),
      help?.button ?? null,
      output,
    ]),
    input,
    help?.panel ?? null,
  ]);
  return { el, input, output };
}

function checkbox(label: string, onChange: (checked: boolean) => void, title?: string): { el: HTMLElement; input: HTMLInputElement } {
  const input = h('input', { attrs: { type: 'checkbox' }, on: { change: () => onChange(input.checked) } });
  const el = h('label', { class: 'control-check', title }, [input, h('span', { text: label })]);
  return { el, input };
}

function segmented<T extends string>(
  legend: string,
  options: ReadonlyArray<{ value: T; label: string }>,
  onChange: (value: T) => void,
): { el: HTMLElement; set(value: T): void } {
  const name = nextId('seg');
  const inputs = options.map((o) => {
    const input = h('input', {
      class: 'visually-hidden',
      attrs: { type: 'radio', name, value: o.value },
      on: { change: () => input.checked && onChange(o.value) },
    });
    return { input, label: h('label', { class: 'segment' }, [input, h('span', { text: o.label })]) };
  });
  const el = h('fieldset', { class: 'control control-segmented' }, [
    h('legend', { text: legend }),
    h('div', { class: 'segments' }, inputs.map((i) => i.label)),
  ]);
  return {
    el,
    set(value) {
      for (const i of inputs) i.input.checked = i.input.value === value;
    },
  };
}

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

const RH_OFFSET_HELP =
  'The Leaf vario subtracts 3 °C from its in-case sensor to correct for self-heating, but reports humidity ' +
  'relative to the warmer sensor chip. Dewpoint is therefore computed with RH taken at OAT + offset. ' +
  'Auto uses +3 °C for Leaf varios and 0 for other loggers.';

const LAG_HELP =
  'The temperature sensor shows the air from about τ seconds earlier, i.e. τ × climb or sink rate metres away. ' +
  'Descending through air that cools with height it reads slightly too cold; in an inversion, or while still warm ' +
  'from your body after launch, too warm. The first-order correction T = Tₛ + τ·dTₛ/dt works either way. ' +
  'The sample Leaf flights support about 15–45 s; much larger values invent structure that is not in the air. ' +
  '0 turns it off.';

const TRIM_HELP =
  'Ignore the first seconds after takeoff while the logger is still shedding body and pocket heat. ' +
  'Increase it if Stats warns about heat soak.';

export function createProcessingControls(body: HTMLElement, dispatch: Dispatch): { sync(p: SoundingOptions): void } {
  const set = (patch: Partial<SoundingOptions>): void => dispatch({ type: 'setProcessing', patch });

  const lag = rangeControl({
    label: 'Sensor lag τ',
    ...LAG_RANGE,
    step: 5,
    help: LAG_HELP,
    onInput: (v) => set({ lagTimeConstant: v }),
  });
  const trim = rangeControl({
    label: 'Trim after takeoff',
    ...TRIM_RANGE,
    step: 5,
    help: TRIM_HELP,
    onInput: (v) => set({ trimStartSeconds: v }),
  });
  const ground = checkbox('Exclude time on the ground', (c) => set({ excludeGround: c }), 'Drop samples before takeoff and after landing');

  const phaseDefs: Array<{ phase: FlightPhase; label: string }> = [
    { phase: 'ascent', label: 'Climbing' },
    { phase: 'descent', label: 'Descending' },
    { phase: 'level', label: 'Level' },
  ];
  const phaseBoxes = phaseDefs.map(({ phase, label }) => {
    const box = checkbox(label, () => {
      const phases = phaseBoxes.filter((b) => b.input.checked).map((b) => b.phase);
      if (phases.length === 0) {
        // Keep at least one phase; an empty profile helps nobody.
        box.input.checked = true;
        return;
      }
      set({ phases });
    });
    return { phase, ...box };
  });
  const phases = h('fieldset', { class: 'control control-group' }, [
    h('legend', { text: 'Use flight phases' }),
    h('div', { class: 'check-row' }, phaseBoxes.map((b) => b.el)),
  ]);

  const rhId = nextId('rh');
  const rhHelp = helpToggle('RH sensor offset', RH_OFFSET_HELP);
  const rhSelect = h(
    'select',
    {
      id: rhId,
      on: {
        change: () => set({ rhSensorTemperatureOffset: rhSelect.value === 'auto' ? 'auto' : Number(rhSelect.value) }),
      },
    },
    [
      h('option', { attrs: { value: 'auto' }, text: 'Auto (Leaf +3 °C, others 0)' }),
      h('option', { attrs: { value: '0' }, text: '0 °C (RH refers to air)' }),
      h('option', { attrs: { value: '3' }, text: '+3 °C (Leaf sensor chip)' }),
    ],
  );
  const rh = h('div', { class: 'control' }, [
    h('div', { class: 'control-row' }, [h('label', { attrs: { for: rhId }, text: 'RH sensor offset' }), rhHelp.button]),
    rhSelect,
    rhHelp.panel,
  ]);

  body.append(lag.el, trim.el, ground.el, phases, rh);

  return {
    sync(p) {
      setValue(lag.input, String(p.lagTimeConstant));
      lag.output.textContent = p.lagTimeConstant === 0 ? 'Off' : `${p.lagTimeConstant} s`;
      setValue(trim.input, String(p.trimStartSeconds));
      trim.output.textContent = p.trimStartSeconds === 0 ? 'Off' : `${p.trimStartSeconds} s`;
      ground.input.checked = p.excludeGround;
      for (const b of phaseBoxes) b.input.checked = p.phases.includes(b.phase);
      const rhValue = p.rhSensorTemperatureOffset === 'auto' ? 'auto' : String(p.rhSensorTemperatureOffset);
      if (![...rhSelect.options].some((o) => o.value === rhValue)) {
        rhSelect.append(h('option', { attrs: { value: rhValue }, text: `+${rhValue} °C` }));
      }
      setValue(rhSelect, rhValue);
    },
  };
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

type DisplayToggle = Extract<
  keyof DisplaySettings,
  | 'showDryAdiabats'
  | 'showMoistAdiabats'
  | 'showMixingRatio'
  | 'showDewpoint'
  | 'showRawTemperature'
  | 'showExcluded'
  | 'showWind'
>;

export function createDisplayControls(body: HTMLElement, dispatch: Dispatch): { sync(d: DisplaySettings): void } {
  const set = (patch: Partial<DisplaySettings>): void => dispatch({ type: 'setDisplay', patch });

  const mode = segmented(
    'View',
    [
      { value: 'fit', label: 'Fit data' },
      { value: 'context', label: 'Context' },
    ],
    (v) => set({ mode: v }),
  );
  const skew = rangeControl({
    label: 'Skew',
    ...SKEW_RANGE,
    step: 1,
    help:
      "How far isotherms lean to the right (°C per unit of ln p). In the fitted view this barely changes how far apart stable and adiabatic layers look; that depends on the chart's shape and temperature range.",
    onInput: (v) => set({ skew: v }),
  });

  const toggleDefs: Array<{ key: DisplayToggle; label: string; title?: string }> = [
    { key: 'showDewpoint', label: 'Dewpoint' },
    { key: 'showRawTemperature', label: 'Logged T', title: 'Faint line of the temperature as logged, before lag correction' },
    { key: 'showExcluded', label: 'Excluded levels', title: 'Hollow markers for levels left out of the profile' },
    { key: 'showWind', label: 'Wind barbs', title: "The vario's own wind estimate (coarse)" },
    { key: 'showDryAdiabats', label: 'Dry adiabats' },
    { key: 'showMoistAdiabats', label: 'Moist adiabats' },
    { key: 'showMixingRatio', label: 'Mixing ratio lines' },
  ];
  const toggles = toggleDefs.map((t) => ({
    key: t.key,
    ...checkbox(
      t.label,
      (checked) => {
        const patch: Partial<DisplaySettings> = {};
        patch[t.key] = checked;
        set(patch);
      },
      t.title,
    ),
  }));
  const toggleGroup = h('fieldset', { class: 'control control-group' }, [
    h('legend', { text: 'Show' }),
    h('div', { class: 'check-grid' }, toggles.map((t) => t.el)),
  ]);

  const altUnit = segmented<AltitudeUnit>(
    'Altitude',
    [
      { value: 'm', label: 'm' },
      { value: 'ft', label: 'ft' },
    ],
    (v) => set({ altitudeUnit: v }),
  );
  const windUnit = segmented<DisplaySettings['windUnit']>(
    'Wind',
    [
      { value: 'kt', label: 'kt' },
      { value: 'km/h', label: 'km/h' },
      { value: 'm/s', label: 'm/s' },
    ],
    (v) => set({ windUnit: v }),
  );

  body.append(mode.el, skew.el, toggleGroup, h('div', { class: 'unit-row' }, [altUnit.el, windUnit.el]));

  return {
    sync(d) {
      mode.set(d.mode);
      setValue(skew.input, String(d.skew));
      skew.output.textContent = String(d.skew);
      for (const t of toggles) t.input.checked = d[t.key];
      altUnit.set(d.altitudeUnit);
      windUnit.set(d.windUnit);
    },
  };
}

// ---------------------------------------------------------------------------
// Parcel
// ---------------------------------------------------------------------------

function resultRow(label: string, value: string, note?: string): HTMLElement {
  return h('div', {}, [
    h('dt', { text: label }),
    h('dd', { text: value }),
    note ? h('dd', { class: 'result-note', text: note }) : null,
  ]);
}

export interface ParcelView {
  settings: ParcelSettings;
  start: ParcelStart | null;
  summary: ParcelSummary | null;
  unit: AltitudeUnit;
}

export function createParcelControls(
  body: HTMLElement,
  dispatch: Dispatch,
  getStart: () => ParcelStart | null,
): { sync(v: ParcelView): void } {
  const { min, max } = SURFACE_TEMPERATURE_RANGE;

  // The parcel state as last synced or dispatched from here, and whether the
  // field holds text that is not a usable temperature. While it does, the state
  // holds null, so the chart and results never show a parcel for a value the
  // field no longer displays. `current` is updated on dispatch, not only in
  // sync(): renders are deferred to the next frame, and fast typing must not
  // compare against a value that is a keystroke old.
  let current: ParcelSettings = { enabled: false, surfaceTemperature: null };
  let hasStart = false;
  let invalid = false;
  const set = (patch: Partial<ParcelSettings>): void => {
    current = { ...current, ...patch };
    dispatch({ type: 'setParcel', patch });
  };

  const enable = checkbox('Lift a parcel', (checked) => {
    const patch: Partial<ParcelSettings> = { enabled: checked };
    if (checked && current.surfaceTemperature === null) {
      const t = defaultSurfaceTemperature(getStart());
      if (t !== null) {
        patch.surfaceTemperature = t;
        setInvalid(false);
      }
    }
    set(patch);
  });

  const tempId = nextId('parcel-t');
  const hintId = nextId('parcel-hint');
  const tempHint = h('p', { class: 'field-hint', id: hintId, attrs: { 'aria-live': 'polite', hidden: true } });

  /** Read the field; partial text such as "-" only counts as an error once the user leaves the field. */
  function readInput(committed: boolean): void {
    const parsed = parseSurfaceTemperature(tempInput.value, tempInput.validity.badInput);
    const pending = parsed.kind === 'invalid' && tempInput.validity.badInput && !committed;
    setInvalid(parsed.kind === 'invalid' && !pending);
    const value = parsed.kind === 'valid' ? parsed.value : null;
    if (value !== current.surfaceTemperature) set({ surfaceTemperature: value });
  }

  const tempInput = h('input', {
    id: tempId,
    class: 'number-input',
    attrs: { type: 'number', inputmode: 'decimal', step: 0.5, min, max, 'aria-describedby': hintId },
    on: { input: () => readInput(false), blur: () => readInput(true) },
  });
  const tempControl = h('div', { class: 'control' }, [
    h('div', { class: 'control-row' }, [h('label', { attrs: { for: tempId }, text: 'Surface temperature' })]),
    h('div', { class: 'input-with-unit' }, [tempInput, h('span', { class: 'unit', text: '°C' })]),
    tempHint,
  ]);

  function setInvalid(value: boolean): void {
    invalid = value;
    if (value) tempInput.setAttribute('aria-invalid', 'true');
    else tempInput.removeAttribute('aria-invalid');
    updateHint();
  }

  function updateHint(): void {
    const text = invalid
      ? `Enter a temperature from ${formatNumber(min, 0)} to ${formatNumber(max, 0)} °C.`
      : hasStart && current.enabled && current.surfaceTemperature === null
        ? 'Enter a temperature to lift a parcel.'
        : '';
    tempHint.textContent = text;
    tempHint.hidden = text === '';
    tempHint.classList.toggle('is-error', invalid);
  }

  const startInfo = h('p', { class: 'help' });
  const results = h('dl', { class: 'parcel-results' });

  body.append(
    h('p', {
      class: 'help',
      text: 'Enter a forecast or observed maximum temperature to see how high a dry thermal would rise and whether cloud would form.',
    }),
    enable.el,
    tempControl,
    startInfo,
    results,
  );

  return {
    sync({ settings, start, summary, unit }) {
      current = settings;
      hasStart = start !== null;
      enable.input.checked = settings.enabled;
      enable.input.disabled = start === null;
      tempInput.disabled = start === null;
      // Keep rejected text visible next to its error; anything else mirrors the state.
      if (settings.surfaceTemperature !== null) setInvalid(false);
      if (!invalid) setValue(tempInput, settings.surfaceTemperature === null ? '' : String(settings.surfaceTemperature));
      updateHint();
      if (start === null) {
        startInfo.textContent = 'Load a flight with temperature data to use the parcel tool.';
      } else {
        const l = start.level;
        startInfo.textContent =
          `Starts at the lowest level of ${start.sounding.label}: ${formatAltitude(l.altitude, unit)}, ` +
          `${formatPressure(l.pressure, 0)}, measured ${formatTemperature(l.temperature)}` +
          (l.dewpoint === null ? ' (no humidity: dry parcel).' : `, dewpoint ${formatTemperature(l.dewpoint)}.`);
      }
      const rows: HTMLElement[] = [];
      if (settings.enabled && summary) {
        const tt = summary.thermalTop;
        rows.push(
          resultRow(
            'Thermal top',
            tt.kind === 'reached'
              ? formatAltitude(tt.altitude, unit)
              : tt.kind === 'above-data'
                ? `Above the data (> ${formatAltitude(tt.topAltitude, unit)})`
                : 'None: colder than the air at the start',
          ),
        );
        // Only a parcel that is still buoyant at its LCL makes cloud there.
        const lclAlt = formatAltitude(summary.lcl.altitude, unit);
        rows.push(
          summary.cumulus === 'yes'
            ? resultRow('Cloud base (LCL)', lclAlt)
            : summary.cumulus === 'unknown'
              ? resultRow('Cloud base (LCL)', lclAlt, 'Above the data: only if thermals reach it')
              : resultRow('LCL (not reached)', lclAlt, 'No cumulus: thermals stop below it'),
        );
      }
      results.replaceChildren(...rows);
      results.hidden = rows.length === 0;
    },
  };
}
