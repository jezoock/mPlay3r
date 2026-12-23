import 'dot-stash';
import { initDesktopRuntime } from '../core/desktop-bridge';

export default function app(): void {
  // Importing 'dot-stash' makes the Stencil build declare all of its components (37 `ds-*` tags).
  // Each one is lazy-loaded on demand, when an element using it is rendered.
  // The components mPlay3r uses include ds-trigger, ds-range, ds-icon, ds-toggle, ds-select, ds-sortable, ds-badge, ds-tooltip, ds-toaster.
  // Automatically wires Tauri v2 portable storage & native dialogs on Desktop (no-op on Web/Embed).
  initDesktopRuntime();
}
