/**
 * The question asked before the code of a plugin runs. Loaded on demand by the Store.
 *
 * Names and addresses come from the plugin or its registry: they are only written as text, apart from the sentences.
 */
import type { PluginConsentRequest } from '../../plugins/install';
import { describePluginSource } from '../../plugins/registry';
import type { PluginPermission } from '../../plugins/types';

const PERMISSION_LABELS: Record<PluginPermission, string> = {
  'playback-control': 'Start, stop and change what is playing',
  'playlist-write': 'Add and remove tracks in your playlist',
  'track-metadata': 'See where your music files are, and change the titles shown',
  'audio-analyser': 'Read the sound being played',
  'audio-context': 'Change the sound being played',
  network: 'Use the Internet and your local network',
  'local-server': 'Share music from this computer on your network',
  'ui-slot': 'Show its own panels in the player',
  theme: 'Change the look of the player',
  storage: 'Save its own settings on this device',
};

/** Long enough for the second click of a double click, which was not meant for this window. */
const ACCEPT_DELAY_MS = 500;

let count = 0;

/** An element with this content, where the texts of `bdi` elements cannot reorder what is around them. */
function make<K extends keyof HTMLElementTagNameMap>(tag: K, ...content: Array<string | Node>): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.append(...content);
  return element;
}

function describe({ manifest, registryUrl, fileName, verified, installed, newPermissions, sourceChanged }: PluginConsentRequest) {
  const title = make('h2');
  const lines: HTMLElement[] = [title];
  const warning =
    'Plugins are not isolated. Whatever it says below, this one can do all that this page and mPlay3r can: read your playlist ' +
    'and what is saved here, change the player, use the functions of the application, and send data over the Internet.';
  lines.push(make('p', make('strong', 'Only continue if you trust its source.'), ` ${warning}`));

  const source = fileName ? `the file ${fileName}` : describePluginSource({ registryUrl });
  if (!manifest) {
    title.append('Run ', make('bdi', fileName ?? 'this file'), '?');
    lines.push(
      make('p', 'Its name and what it asks for are not known before it runs. It may replace a plugin you already have.'),
      make('p', 'Nobody has checked this file.'),
    );
    return { title, lines, action: 'Run' };
  }

  const name = make('bdi', manifest.name);
  if (installed) {
    title.append('Replace ', name, ` v${installed.manifest.version} with v${manifest.version}?`);
  } else {
    title.append('Install ', name, ` v${manifest.version}?`);
  }
  lines.push(make('p', 'From: ', make('bdi', source), make('br'), `Plugin id: ${manifest.id}`));
  if (sourceChanged) {
    const previous = make('bdi', describePluginSource(installed!));
    lines.push(make('p', make('strong', 'The source has changed.'), ' The installed version came from: ', previous));
  }
  lines.push(
    make(
      'p',
      verified
        ? 'The code is the one this registry announces (SHA-256). This does not mean that it is safe.'
        : 'Nobody has checked this file.',
    ),
  );
  if (manifest.permissions.length > 0) {
    const items = manifest.permissions.map(perm =>
      make('li', PERMISSION_LABELS[perm], ...(installed && newPermissions.includes(perm) ? [' ', make('strong', '(new)')] : [])),
    );
    lines.push(make('p', 'It asks to:'), make('ul', ...items));
  } else {
    lines.push(make('p', 'It asks for no permission.'));
  }
  return { title, lines, action: installed ? 'Replace' : 'Install' };
}

/**
 * Asks in a modal window of the panel, whose palette it takes. Resolves to `false` for anything but a click on the last
 * button: Escape, or `close()` called on the window by the panel when it leaves the page.
 */
export function askPluginConsent(panel: HTMLElement, request: PluginConsentRequest): Promise<boolean> {
  const { title, lines, action } = describe(request);
  const text = make('div', ...lines);
  const cancel = make('button', 'Cancel');
  const accept = make('button', action);
  const buttons = make('div', cancel, accept);
  const dialog = make('dialog', text, buttons);

  dialog.className = 'mp-store__consent';
  text.className = 'mp-store__consent-text';
  buttons.className = 'mp-store__actions';
  title.id = `mp-consent-${(count += 1)}`;
  text.id = `${title.id}-text`;
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.setAttribute('aria-describedby', text.id);
  // Long texts scroll, with the keyboard as well.
  text.tabIndex = 0;
  for (const button of [cancel, accept]) {
    button.type = 'button';
    button.className = 'mp-store__btn';
  }
  accept.disabled = true;

  // The shortcuts of the player and of the page do not apply here. What the browser does with the keys is kept.
  const keepKeys = (event: Event) => event.stopImmediatePropagation();
  const keyEvents = ['keydown', 'keyup'];
  return new Promise<boolean>(resolve => {
    const finish = (accepted: boolean) => {
      keyEvents.forEach(type => removeEventListener(type, keepKeys, true));
      dialog.remove();
      resolve(accepted);
    };
    cancel.onclick = () => finish(false);
    accept.onclick = () => finish(true);
    dialog.onclose = () => finish(false);

    panel.append(dialog);
    dialog.showModal();
    cancel.focus();
    keyEvents.forEach(type => addEventListener(type, keepKeys, true));
    setTimeout(() => (accept.disabled = false), ACCEPT_DELAY_MS);
  });
}
