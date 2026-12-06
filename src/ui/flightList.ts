// Flights list: line key in the flight colour, label (local time · file),
// duration and altitude range, visibility checkbox, remove button.
// Clicking the label solos the flight; clicking it again shows all.

import type { Action, Flight } from './state';
import type { ColorMode } from './colors';
import { flightColor } from './colors';
import { h, icon, ICONS, lineKey } from './dom';
import type { AltitudeUnit } from './format';
import { formatAltitudeRange, formatDuration } from './format';
import { preserveFocus } from './focus';

function flightSummary(flight: Flight, unit: AltitudeUnit): string {
  const s = flight.sounding;
  const duration =
    s.stats.durationSeconds > 0 ? s.stats.durationSeconds : Math.max(0, (s.endTime - s.startTime) / 1000);
  const parts = [formatDuration(duration)];
  if (s.stats.levelCount > 0) parts.push(formatAltitudeRange(s.stats.minAltitude, s.stats.maxAltitude, unit));
  else parts.push('no included levels');
  return parts.join(' · ');
}

/** "11:47 · file-stem" → bold time, then the lighter file stem (wraps as a unit in the narrow sidebar). */
function flightName(label: string, fileName: string): HTMLElement {
  const sep = label.indexOf(' · ');
  if (sep < 0) return h('span', { class: 'flight-name', text: label, title: fileName });
  return h('span', { class: 'flight-name', title: fileName }, [
    h('span', { class: 'flight-time', text: label.slice(0, sep) }),
    ' ',
    h('span', { class: 'flight-file', text: label.slice(sep + 3) }),
  ]);
}

export function renderFlightList(
  container: HTMLElement,
  flights: readonly Flight[],
  mode: ColorMode,
  unit: AltitudeUnit,
  dispatch: (a: Action) => void,
  options: { focusFallback?: HTMLElement } = {},
): void {
  preserveFocus(
    container,
    () => {
      if (flights.length === 0) {
        container.replaceChildren(h('p', { class: 'placeholder', text: 'No flights loaded yet.' }));
        return;
      }
      const visibleCount = flights.filter((f) => f.visible).length;
      const list = h('ul', { class: 'flight-list' });
      for (const f of flights) {
        const color = flightColor(f.colorSlot, mode);
        const isSolo = f.visible && visibleCount === 1 && flights.length > 1;
        list.append(
          h('li', { class: `flight-item${f.visible ? '' : ' is-hidden'}` }, [
            // The label only enlarges the touch target around the small native checkbox.
            h('label', { class: 'flight-visible-hit' }, [
              h('input', {
                class: 'flight-visible',
                attrs: {
                  type: 'checkbox',
                  checked: f.visible,
                  'aria-label': `Show ${f.sounding.label}`,
                  'data-focus-key': `visible:${f.id}`,
                },
                on: { change: () => dispatch({ type: 'toggleVisible', id: f.id }) },
              }),
            ]),
            h(
              'button',
              {
                class: 'flight-label',
                title: isSolo ? 'Click to show all flights' : 'Click to show only this flight',
                attrs: { type: 'button', 'aria-pressed': isSolo ? 'true' : 'false', 'data-focus-key': `solo:${f.id}` },
                on: { click: () => dispatch({ type: 'solo', id: f.id }) },
              },
              [
                lineKey(color),
                h('span', { class: 'flight-text' }, [
                  flightName(f.sounding.label, f.sounding.fileName),
                  h('span', { class: 'flight-meta', text: flightSummary(f, unit) }),
                ]),
              ],
            ),
            h(
              'button',
              {
                class: 'btn-icon btn-ghost flight-remove',
                title: 'Remove flight',
                attrs: { type: 'button', 'aria-label': `Remove ${f.sounding.label}`, 'data-focus-key': `remove:${f.id}` },
                on: { click: () => dispatch({ type: 'removeFlight', id: f.id }) },
              },
              [icon(ICONS.close)],
            ),
          ]),
        );
      }
      const footer = h('div', { class: 'flight-list-footer' }, [
        h('span', { class: 'hint', text: 'Click a flight to show it alone.' }),
        h('button', {
          class: 'btn-link',
          text: 'Remove all',
          attrs: { type: 'button', 'data-focus-key': 'remove-all' },
          on: { click: () => dispatch({ type: 'clearFlights' }) },
        }),
      ]);
      container.replaceChildren(list, footer);
    },
    options.focusFallback,
  );
}
