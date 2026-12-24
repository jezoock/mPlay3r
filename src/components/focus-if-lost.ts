/** Gives the focus to `el`, unless the user has already moved it elsewhere since the element which had it was removed. */
export function focusIfLost(el: HTMLElement | null): void {
  if (!document.activeElement || document.activeElement === document.body) {
    el?.focus();
  }
}
