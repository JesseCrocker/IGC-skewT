// Static page skeleton. Builds the DOM once and hands back the elements the
// rest of the UI renders into.

import { h, icon, ICONS } from './dom';

export type SectionKey = 'flights' | 'readout' | 'stats' | 'processing' | 'display' | 'parcel';

export interface Layout {
  root: HTMLElement;
  openButtons: HTMLButtonElement[];
  /** The welcome card's Open button (visible whenever no flight is loaded). */
  emptyOpenButton: HTMLButtonElement;
  sampleButtons: HTMLButtonElement[];
  exportButton: HTMLButtonElement;
  exportMenu: HTMLElement;
  exportSvgItem: HTMLButtonElement;
  exportPngItem: HTMLButtonElement;
  themeButton: HTMLButtonElement;
  fileInput: HTMLInputElement;
  skewtPanel: HTMLElement;
  skewtHost: HTMLElement;
  emptyState: HTMLElement;
  hoverStrip: HTMLElement;
  timeSeriesDetails: HTMLDetailsElement;
  timeSeriesHost: HTMLElement;
  sections: Record<SectionKey, { details: HTMLDetailsElement; meta: HTMLElement; body: HTMLElement }>;
  notices: HTMLElement;
  dropOverlay: HTMLElement;
}

const SECTIONS: Array<{ key: SectionKey; title: string }> = [
  { key: 'flights', title: 'Flights' },
  { key: 'readout', title: 'Readout' },
  { key: 'stats', title: 'Stats' },
  { key: 'processing', title: 'Processing' },
  { key: 'display', title: 'Display' },
  { key: 'parcel', title: 'Parcel' },
];

/**
 * Button with an icon and a label. With `shortLabel`, CSS shows exactly one of
 * the two labels (display: none drops the other from the accessibility tree), so
 * the accessible name always matches the visible text.
 */
function button(label: string, iconPaths: readonly string[], cls: string, shortLabel?: string): HTMLButtonElement {
  return h('button', { class: cls, attrs: { type: 'button' } }, [
    icon(iconPaths),
    h('span', { class: shortLabel ? 'label-long' : 'label', text: label }),
    shortLabel ? h('span', { class: 'label-short', text: shortLabel }) : null,
  ]);
}

/** Small skew-T glyph used in the header (same drawing as the favicon). */
function brandGlyph(): SVGSVGElement {
  const tpl = document.createElement('template');
  tpl.innerHTML =
    '<svg class="brand-glyph" width="24" height="24" viewBox="0 0 32 32" aria-hidden="true" focusable="false">' +
    '<rect x="1.5" y="1.5" width="29" height="29" rx="6" fill="var(--surface-2)" stroke="var(--border)"/>' +
    '<path d="M2 22 12 2M8 30 22 2M18 30 30 6" stroke="var(--grid-strong)" stroke-width="1.5" fill="none"/>' +
    '<path d="M21 27c-1-5 0-8-3-12s-1-7-2-11" stroke="var(--accent)" stroke-width="2.5" fill="none" stroke-linecap="round"/>' +
    '<path d="M12 27c-1-6 1-9-1-13S9 8 8 4" stroke="var(--accent)" stroke-width="2" fill="none" stroke-dasharray="3 2.5" stroke-linecap="round"/>' +
    '</svg>';
  return tpl.content.firstElementChild as SVGSVGElement;
}

export function createLayout(mount: HTMLElement): Layout {
  const fileInput = h('input', {
    class: 'visually-hidden',
    attrs: { type: 'file', multiple: true, accept: '.igc,.IGC', tabindex: -1, 'aria-hidden': 'true' },
  });

  const headerOpen = button('Open IGC files', ICONS.open, 'btn btn-primary', 'Open');
  const headerSamples = button('Load sample flights', ICONS.samples, 'btn', 'Samples');

  const exportButton = h(
    'button',
    {
      class: 'btn',
      id: 'export-button',
      attrs: {
        type: 'button',
        'aria-haspopup': 'menu',
        'aria-expanded': 'false',
        'aria-controls': 'export-menu',
        'aria-label': 'Export chart',
      },
    },
    [icon(ICONS.download), h('span', { class: 'label export-label', text: 'Export' }), icon(ICONS.chevron, 'icon icon-chevron')],
  );
  const exportSvgItem = h('button', {
    class: 'menu-item',
    role: 'menuitem',
    text: 'Skew-T as SVG',
    attrs: { type: 'button', tabindex: -1 },
  });
  const exportPngItem = h('button', {
    class: 'menu-item',
    role: 'menuitem',
    text: 'Skew-T as PNG',
    attrs: { type: 'button', tabindex: -1 },
  });
  const exportMenu = h(
    'div',
    { class: 'menu', id: 'export-menu', role: 'menu', attrs: { 'aria-labelledby': 'export-button', hidden: true } },
    [exportSvgItem, exportPngItem],
  );

  const themeButton = h('button', { class: 'btn btn-theme', attrs: { type: 'button' } });

  const header = h('header', { class: 'app-header' }, [
    h('div', { class: 'brand' }, [brandGlyph(), h('h1', { text: 'IGC Skew-T' })]),
    h('div', { class: 'header-actions' }, [
      headerOpen,
      headerSamples,
      h('div', { class: 'menu-wrap' }, [exportButton, exportMenu]),
      themeButton,
    ]),
    fileInput,
  ]);

  // Empty state shown over the chart until a flight is loaded.
  const emptyOpen = button('Open IGC files', ICONS.open, 'btn btn-primary');
  const emptySamples = button('Load sample flights', ICONS.samples, 'btn');
  const emptyState = h('div', { class: 'empty-state' }, [
    h('div', { class: 'empty-card' }, [
      h('h2', { text: 'Turn flight logs into a sounding' }),
      h('p', {
        text:
          'Drop one or more IGC flight logs to plot the temperature and dewpoint your vario measured as a ' +
          'skew-T log-P diagram, with lapse rates, inversions, freezing level, condensation level and trigger temperature.',
      }),
      h('div', { class: 'drop-target' }, [
        h('p', { class: 'drop-target-title', text: 'Drop .igc files anywhere on this page' }),
        h('div', { class: 'drop-target-actions' }, [emptyOpen, emptySamples]),
      ]),
      h('ul', { class: 'empty-notes' }, [
        h('li', { text: 'Files are read in your browser and never uploaded.' }),
        h('li', {
          text:
            'Works with any IGC file that logs outside air temperature (OAT, optionally HUM for humidity) ' +
            'in K or B records. Tuned for the Leaf vario.',
        }),
      ]),
    ]),
  ]);

  const skewtHost = h('div', { class: 'skewt-host' });
  const skewtPanel = h(
    'section',
    { class: 'panel skewt-panel', attrs: { 'aria-label': 'Skew-T log-P diagram' } },
    [skewtHost, emptyState],
  );
  const hoverStrip = h('div', { class: 'hover-strip', attrs: { 'aria-hidden': 'true' } });

  const timeSeriesHost = h('div', { class: 'timeseries-host' });
  const timeSeriesDetails = h('details', { class: 'panel timeseries-panel' }, [
    h('summary', {}, [
      h('span', { class: 'section-title', text: 'Time series' }),
      h('span', { class: 'section-meta', text: 'Altitude and temperature since takeoff: shows sensor lag' }),
    ]),
    timeSeriesHost,
  ]);

  const sections = {} as Layout['sections'];
  const sidebar = h('aside', { class: 'sidebar', attrs: { 'aria-label': 'Flights, readout and settings' } });
  for (const { key, title } of SECTIONS) {
    const meta = h('span', { class: 'section-meta' });
    const body = h('div', { class: `section-body section-${key}` });
    const details = h('details', { class: 'section', attrs: { open: true, 'data-section': key } }, [
      h('summary', {}, [h('span', { class: 'section-title', text: title }), meta]),
      body,
    ]);
    sections[key] = { details, meta, body };
    sidebar.append(details);
  }

  const notices = h('div', {
    class: 'notices',
    attrs: { 'aria-live': 'polite', 'aria-relevant': 'additions', 'aria-label': 'Notifications' },
  });
  const dropOverlay = h('div', { class: 'drop-overlay', attrs: { hidden: true, 'aria-hidden': 'true' } }, [
    h('div', { class: 'drop-overlay-inner' }, [
      icon(ICONS.open, 'icon icon-large'),
      h('p', { text: 'Drop .igc files to add them' }),
    ]),
  ]);

  const main = h('main', { class: 'app-main' }, [
    h('div', { class: 'chart-column' }, [skewtPanel, hoverStrip, timeSeriesDetails]),
    sidebar,
  ]);

  const root = h('div', { class: 'app' }, [header, main, notices, dropOverlay]);
  mount.replaceChildren(root);

  return {
    root,
    openButtons: [headerOpen, emptyOpen],
    emptyOpenButton: emptyOpen,
    sampleButtons: [headerSamples, emptySamples],
    exportButton,
    exportMenu,
    exportSvgItem,
    exportPngItem,
    themeButton,
    fileInput,
    skewtPanel,
    skewtHost,
    emptyState,
    hoverStrip,
    timeSeriesDetails,
    timeSeriesHost,
    sections,
    notices,
    dropOverlay,
  };
}
