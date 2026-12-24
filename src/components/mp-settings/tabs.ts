import type { PaletteId, SettingsTab } from '../../core';

const TABS: Array<[id: SettingsTab, label: string]> = [
  ['general', 'General'],
  ['theme', 'Theme'],
  ['plugins', 'Plugins'],
  ['store', 'Store'],
];

/** The tabs of the Settings window. Without plugins, nor colors to choose, the theme has nothing to offer. */
export const settingsTabs = (allowPlugins: boolean, palette?: PaletteId) =>
  TABS.filter(([id]) => allowPlugins || id === 'general' || (id === 'theme' && palette !== 'inherit'));
