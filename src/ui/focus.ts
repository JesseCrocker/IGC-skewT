// Keep keyboard focus stable across re-renders that replace DOM nodes.
// Focusable elements opt in with a `data-focus-key` attribute.

/**
 * Run `render` and, if focus was inside `container`, put it back on the element
 * with the same `data-focus-key`, else the first keyed element, else `fallback`
 * (for renders that leave nothing focusable, such as an emptied list).
 */
export function preserveFocus(container: HTMLElement, render: () => void, fallback?: HTMLElement | null): void {
  const active = document.activeElement;
  const key =
    active instanceof HTMLElement && container.contains(active) ? active.getAttribute('data-focus-key') : null;
  const hadFocus = active instanceof HTMLElement && container.contains(active);
  render();
  if (!hadFocus) return;
  const target =
    (key !== null ? container.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) : null) ??
    container.querySelector<HTMLElement>('[data-focus-key]') ??
    fallback;
  target?.focus();
}
