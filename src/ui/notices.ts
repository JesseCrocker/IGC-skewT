// Dismissible notices (per-file errors, warnings, info) in an aria-live region.
// Errors and warnings stay until dismissed; info notices fade out on their own,
// later if they carry an action (Undo) and never while the pointer or focus is on them.

import { h, icon, ICONS } from './dom';
import type { Action, Notice } from './state';

const INFO_TIMEOUT_MS = 6000;
const ACTION_TIMEOUT_MS = 15000;
const timers = new Map<number, number>();

/** Dismiss an info notice after `ms`, postponed while the user is hovering or focused inside it. */
function scheduleDismiss(el: Element, id: number, ms: number, dispatch: (a: Action) => void): void {
  timers.set(
    id,
    window.setTimeout(() => {
      if (el.matches(':hover') || el.contains(document.activeElement)) scheduleDismiss(el, id, INFO_TIMEOUT_MS, dispatch);
      else dispatch({ type: 'dismissNotice', id });
    }, ms),
  );
}

export function renderNotices(container: HTMLElement, notices: readonly Notice[], dispatch: (a: Action) => void): void {
  const live = new Set(notices.map((n) => n.id));
  for (const [id, timer] of timers) {
    if (!live.has(id)) {
      window.clearTimeout(timer);
      timers.delete(id);
    }
  }

  // Keep existing nodes so screen readers announce only additions.
  const existing = new Map<number, Element>();
  for (const el of Array.from(container.children)) {
    const id = Number(el.getAttribute('data-notice-id'));
    if (live.has(id)) existing.set(id, el);
    else el.remove();
  }

  for (const n of notices) {
    if (existing.has(n.id)) continue;
    const action = n.action;
    const el = h('div', { class: `notice notice-${n.kind}`, attrs: { 'data-notice-id': n.id } }, [
      icon(n.kind === 'error' ? ICONS.error : n.kind === 'warning' ? ICONS.warning : ICONS.info, 'icon notice-icon'),
      h('p', { class: 'notice-text', text: n.message }),
      action
        ? h('button', {
            class: 'btn notice-action',
            text: action.label,
            attrs: { type: 'button' },
            on: {
              click: () => {
                dispatch({ type: 'dismissNotice', id: n.id });
                dispatch(action.action);
              },
            },
          })
        : null,
      h(
        'button',
        {
          class: 'btn-icon btn-ghost notice-close',
          attrs: { type: 'button', 'aria-label': 'Dismiss notification' },
          on: { click: () => dispatch({ type: 'dismissNotice', id: n.id }) },
        },
        [icon(ICONS.close)],
      ),
    ]);
    container.append(el);
    if (n.kind === 'info') scheduleDismiss(el, n.id, action ? ACTION_TIMEOUT_MS : INFO_TIMEOUT_MS, dispatch);
  }
}
