// Accessible menu button: Enter/Space/ArrowDown open it, arrows move between
// items, Escape or an outside click closes it and focus returns to the button.

export function installMenu(button: HTMLButtonElement, menu: HTMLElement, items: HTMLButtonElement[]): void {
  const enabled = (): HTMLButtonElement[] => items.filter((i) => !i.disabled);
  const isOpen = (): boolean => !menu.hidden;

  const open = (focusIndex = 0): void => {
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const list = enabled();
    list[Math.min(focusIndex, list.length - 1)]?.focus();
  };
  const close = (returnFocus: boolean): void => {
    if (!isOpen()) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (returnFocus) button.focus();
  };

  button.addEventListener('click', () => (isOpen() ? close(false) : open()));
  button.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      open(ev.key === 'ArrowUp' ? enabled().length - 1 : 0);
    }
  });
  menu.addEventListener('keydown', (ev) => {
    const list = enabled();
    const idx = list.indexOf(document.activeElement as HTMLButtonElement);
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close(true);
    } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const step = ev.key === 'ArrowDown' ? 1 : -1;
      list[(idx + step + list.length) % list.length]?.focus();
    } else if (ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault();
      (ev.key === 'Home' ? list[0] : list[list.length - 1])?.focus();
    } else if (ev.key === 'Tab') {
      close(false);
    }
  });
  for (const item of items) item.addEventListener('click', () => close(true));
  document.addEventListener('pointerdown', (ev) => {
    if (isOpen() && !menu.contains(ev.target as Node) && !button.contains(ev.target as Node)) close(false);
  });
}
