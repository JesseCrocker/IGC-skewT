// Theme: 'auto' follows the OS; 'light'/'dark' set data-theme on <html>, which
// the token overrides in style.css key on.

import type { ColorMode } from './colors';
import { h, icon, ICONS } from './dom';
import type { ThemeChoice } from './state';

const darkQuery = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

export function resolveColorMode(choice: ThemeChoice): ColorMode {
  if (choice !== 'auto') return choice;
  return darkQuery()?.matches ? 'dark' : 'light';
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
  // Keep the browser chrome colour in step with the page background.
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])');
  if (meta) meta.content = getComputedStyle(root).getPropertyValue('--bg').trim() || meta.content;
}

/** Calls `cb` when the OS colour scheme changes. Returns an unsubscribe. */
export function watchSystemColorScheme(cb: () => void): () => void {
  const q = darkQuery();
  if (!q) return () => undefined;
  q.addEventListener('change', cb);
  return () => q.removeEventListener('change', cb);
}

const NEXT: Record<ThemeChoice, ThemeChoice> = { auto: 'light', light: 'dark', dark: 'auto' };
const LABEL: Record<ThemeChoice, string> = { auto: 'Auto', light: 'Light', dark: 'Dark' };

export function nextTheme(choice: ThemeChoice): ThemeChoice {
  return NEXT[choice];
}

/** Render the cycle button for the current choice. */
export function renderThemeButton(button: HTMLButtonElement, choice: ThemeChoice): void {
  const paths = choice === 'auto' ? ICONS.auto : choice === 'light' ? ICONS.sun : ICONS.moon;
  button.replaceChildren(icon(paths), h('span', { class: 'label-long', text: LABEL[choice] }));
  const label = `Theme: ${LABEL[choice]}. Switch to ${LABEL[NEXT[choice]]}.`;
  button.setAttribute('aria-label', label);
  button.title = label;
}
