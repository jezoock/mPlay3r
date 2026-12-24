/** What the shortcuts need from a player. */
export interface ShortcutPlayer {
  readonly host: HTMLElement;
  readonly globalShortcuts: boolean;
  play(): Promise<void>;
  togglePlay(): Promise<void>;
  stop(): Promise<void>;
  previous(): Promise<void>;
  next(): Promise<void>;
  toggleShuffle(): Promise<void>;
  cycleRepeat(): Promise<void>;
  toggleMute(): Promise<void>;
  seekRelative(deltaSeconds: number): Promise<void>;
  adjustVolume(delta: number): Promise<void>;
}

/** Classic Winamp keyboard bindings, by lower case `event.key`. */
const SHORTCUTS = new Map<string, (player: ShortcutPlayer) => Promise<void>>([
  [' ', player => player.togglePlay()],
  ['z', player => player.previous()],
  ['x', player => player.play()],
  ['c', player => player.togglePlay()],
  ['v', player => player.stop()],
  ['b', player => player.next()],
  ['s', player => player.toggleShuffle()],
  ['r', player => player.cycleRepeat()],
  ['m', player => player.toggleMute()],
  ['arrowleft', player => player.seekRelative(-5)],
  ['arrowright', player => player.seekRelative(5)],
  ['arrowup', player => player.adjustVolume(0.05)],
  ['arrowdown', player => player.adjustVolume(-0.05)],
]);

/**
 * Runs the shortcut of a key pressed anywhere in the page, if it is for this player.
 * `owner`: the player in use, among those of the page.
 */
export function runShortcut(event: KeyboardEvent, player: ShortcutPlayer, owner: ShortcutPlayer | undefined): void {
  // `defaultPrevented`: already used by a control (sortable list, trigger…), another player or the page.
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  const target = event.target as HTMLElement | null;
  if (target && (target.matches('input, textarea, select, [contenteditable="true"]') || target.closest('ds-select'))) {
    return;
  }
  if (target && !player.host.contains(target)) {
    // Global shortcuts leave the other players alone, and the player in use goes first.
    if (!player.globalShortcuts || target.closest('mplay3r-app') || (owner !== player && owner?.globalShortcuts)) {
      return;
    }
  }

  const run = SHORTCUTS.get(event.key.toLowerCase());
  // The space bar already presses the focused control.
  if (!run || (event.key === ' ' && target?.matches('button, [role="button"], [role="switch"], [role="listitem"]'))) {
    return;
  }
  event.preventDefault();
  void run(player);
}
