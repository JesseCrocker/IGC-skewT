// Minimal element builder. Text always goes through text nodes (never
// innerHTML) because flight labels and warnings come from user files.

type Child = Node | string | null | undefined | false;

export interface ElementProps {
  class?: string;
  id?: string;
  title?: string;
  role?: string;
  text?: string;
  /** Other attributes (aria-*, data-*, type, for, …). `false`/`null` omit the attribute. */
  attrs?: Record<string, string | number | boolean | null | undefined>;
  on?: { [K in keyof HTMLElementEventMap]?: (ev: HTMLElementEventMap[K]) => void };
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElementProps = {},
  children: Child[] = [],
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props.class) el.className = props.class;
  if (props.id) el.id = props.id;
  if (props.title) el.title = props.title;
  if (props.role) el.setAttribute('role', props.role);
  if (props.text !== undefined) el.textContent = props.text;
  if (props.attrs) {
    for (const [k, v] of Object.entries(props.attrs)) {
      if (v === false || v === null || v === undefined) continue;
      el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  if (props.on) {
    for (const [type, handler] of Object.entries(props.on)) {
      el.addEventListener(type, handler as EventListener);
    }
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c);
  }
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** SVG element with attributes. */
function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  children: SVGElement[] = [],
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) el.append(c);
  return el;
}

/**
 * Line key for a flight: solid stroke (temperature) and, optionally, a dashed
 * stroke (dewpoint) in the flight colour — matches how the chart draws it.
 */
export function lineKey(color: string, withDewpoint = true): SVGSVGElement {
  const children: SVGElement[] = [
    svg('line', { x1: 1, y1: withDewpoint ? 4 : 6, x2: 21, y2: withDewpoint ? 4 : 6, stroke: color, 'stroke-width': 2.5, 'stroke-linecap': 'round' }),
  ];
  if (withDewpoint) {
    children.push(
      svg('line', { x1: 1, y1: 9, x2: 21, y2: 9, stroke: color, 'stroke-width': 2, 'stroke-dasharray': '4 3' }),
    );
  }
  return svg('svg', { class: 'line-key', width: 22, height: 12, viewBox: '0 0 22 12', 'aria-hidden': 'true', focusable: 'false' }, children);
}

/** Inline icon from a path list (24×24 viewBox, stroked with currentColor). */
export function icon(paths: readonly string[], cls = 'icon'): SVGSVGElement {
  return svg(
    'svg',
    {
      class: cls,
      width: 16,
      height: 16,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    paths.map((d) => svg('path', { d })),
  );
}

export const ICONS = {
  open: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M12 11v6', 'M9 14l3-3 3 3'],
  samples: ['M4 19h16', 'M6 15l4-6 3 4 2-3 3 5'],
  download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
  chevron: ['M6 9l6 6 6-6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  sun: ['M12 4V2', 'M12 22v-2', 'M4 12H2', 'M22 12h-2', 'M5.6 5.6 4.2 4.2', 'M19.8 19.8l-1.4-1.4', 'M5.6 18.4l-1.4 1.4', 'M19.8 4.2l-1.4 1.4', 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'],
  moon: ['M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z'],
  auto: ['M12 3a9 9 0 1 0 0 18z', 'M12 21a9 9 0 0 0 0-18'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v5', 'M12 8h.01'],
  warning: ['M12 3 2 20h20z', 'M12 10v4', 'M12 17h.01'],
  error: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M15 9l-6 6', 'M9 9l6 6'],
} as const;
