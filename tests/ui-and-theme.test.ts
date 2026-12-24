import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { PALETTES } from '../src/core/constants';

const root = fileURLToPath(new URL('..', import.meta.url));
const componentsDir = path.join(root, 'src', 'components');
const themeDir = path.join(root, 'scss', 'themes', 'minimal');

function readText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

function listTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsxFiles(full));
    } else if (entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

describe('PR #4 UI components (dot-stash + ds-trigger) & minimal theme contracts', () => {
  it('maps every ds-trigger action in child components to a public @Method() on mplay3r-app', () => {
    const appSource = readText(path.join(componentsDir, 'mplay3r-app', 'mplay3r-app.tsx'));
    const methodMatches = Array.from(appSource.matchAll(/@Method\(\)\s+async\s+([a-zA-Z0-9_]+)\s*\(/g));
    const publicMethods = new Set(methodMatches.map(m => m[1]));

    assert.ok(publicMethods.size >= 25, `Expected at least 25 public @Method() actions, found ${publicMethods.size}`);

    const discoveredActions = new Set<string>();
    for (const file of listTsxFiles(componentsDir)) {
      const source = readText(file);
      // Matches both `action="play"` and `action={`playTrack:${...}`}`
      for (const match of source.matchAll(/action=(?:"([a-zA-Z0-9_]+)(?::[^"]*)?"|\{`([a-zA-Z0-9_]+):)/g)) {
        const actionName = match[1] || match[2];
        if (actionName) {
          discoveredActions.add(actionName);
        }
      }
    }

    assert.ok(discoveredActions.size >= 15, `Expected at least 15 distinct ds-trigger actions, found ${discoveredActions.size}`);
    for (const action of discoveredActions) {
      assert.ok(publicMethods.has(action), `ds-trigger action "${action}" has no matching @Method() on MPlay3rApp`);
    }
  });

  it('maps every ds-icon type rendered in TSX inside minimal/_icon-map.scss', () => {
    const iconsScss = readText(path.join(themeDir, '_icon-map.scss'));
    const mappedIcons = new Set<string>();
    for (const match of iconsScss.matchAll(/^\s*([a-z0-9-]+)\s*:\s*[a-z0-9-]+\s*,/gm)) {
      mappedIcons.add(match[1]);
    }

    const usedIcons = new Set<string>();
    for (const file of listTsxFiles(componentsDir)) {
      const source = readText(file);
      for (const match of source.matchAll(/<ds-icon[^>]*\stype="([a-z0-9-]+)"/g)) {
        usedIcons.add(match[1]);
      }
      for (const match of source.matchAll(/<ds-icon[^>]*\stype=\{[^}]*'([a-z0-9-]+)'\s*:\s*'([a-z0-9-]+)'/g)) {
        usedIcons.add(match[1]);
        usedIcons.add(match[2]);
      }
    }

    // Dynamic volume icons returned by MpTransport.getVolumeIcon()
    for (const dynamicIcon of ['volume-high', 'volume-low', 'volume-mute']) {
      usedIcons.add(dynamicIcon);
    }

    assert.ok(usedIcons.size >= 18, `Expected at least 18 icon types, found ${usedIcons.size}`);
    for (const icon of usedIcons) {
      assert.ok(mappedIcons.has(icon), `<ds-icon type="${icon}"> is not mapped in scss/themes/minimal/_icon-map.scss`);
    }
  });

  it('defines all 5 minimalist palettes with deduplicated scoped dot-stash token redeclaration', () => {
    const palettesScss = readText(path.join(themeDir, '_palettes.scss'));
    for (const palette of PALETTES) {
      assert.ok(
        palettesScss.includes(`[data-mp-palette='${palette.id}']`),
        `Palette "${palette.id}" missing from scss/themes/minimal/_palettes.scss`,
      );
    }
    assert.match(
      palettesScss,
      /\[data-mp-palette\]\s*\{\s*@include ds-tokens\(colorset,\s*focus\);\s*\}/,
      'Shared [data-mp-palette] rule must re-emit scoped colorset and focus tokens once',
    );
    const tokenMixins = palettesScss.match(/@include ds-tokens\(colorset,\s*focus\);/g) ?? [];
    assert.equal(tokenMixins.length, 1, 'colorset/focus tokens should be emitted once on [data-mp-palette], not duplicated per palette');
  });

  it('compiles minimal.css with all 5 palettes, icons, no global body reset, and lightweight size budget', () => {
    const compiledPath = path.join(root, 'dist', 'css', 'minimal.css');
    if (!fs.existsSync(compiledPath)) {
      // Skipped when running tests without prior Sass build (always executed in CI after `npm run build`).
      return;
    }

    const css = readText(compiledPath);
    for (const palette of PALETTES) {
      assert.ok(
        css.includes(`[data-mp-palette=${palette.id}]`) ||
          css.includes(`[data-mp-palette="${palette.id}"]`) ||
          css.includes(`[data-mp-palette='${palette.id}']`),
        `Compiled minimal.css missing palette "${palette.id}"`,
      );
    }
    assert.ok(css.includes('[data-mp-palette]{'), 'Compiled minimal.css must include shared [data-mp-palette] token scope');
    assert.ok(css.includes('--ds-color-primary-base:'), 'Compiled CSS must declare dot-stash primary token');
    assert.ok(css.includes('--ds-icons-play:'), 'Compiled CSS must emit play icon token');
    assert.ok(css.includes('--ds-icons-shuffle:'), 'Compiled CSS must emit custom shuffle icon token');
    assert.ok(!/(?:^|})body\{/.test(css), 'Embeddable minimal.css must never emit global body rules');
    assert.ok(!/(?:^|})h1\{/.test(css), 'Embeddable minimal.css must never emit global h1 rules');

    const rawBytes = Buffer.byteLength(css, 'utf8');
    const gzipBytes = gzipSync(css, { level: 9 }).byteLength;
    const rawKb = rawBytes / 1024;
    const gzipKb = gzipBytes / 1024;
    assert.ok(rawKb < 60.6, `Expected minimal.css under 60.6 KB uncompressed, got ${rawKb.toFixed(1)} KB`);
    assert.ok(gzipKb < 12, `Expected minimal.css under 12 KB gzipped, got ${gzipKb.toFixed(1)} KB`);
  });

  it('gives a page which compiles its own stylesheet the skin of the player, and nothing outside of it', async () => {
    const sass = await import('sass');
    const compile = (after: string) =>
      sass.compileString(
        `@use 'pkg:dot-stash/scss/engine' with ($icons: (play: url('page-play.svg')));
         @use 'pkg:dot-stash/scss/themes/default';\n${after}`,
        { importers: [new sass.NodePackageImporter(root)], url: pathToFileURL(path.join(root, 'page.scss')), style: 'compressed' },
      ).css;
    const page = compile('');
    const css = compile("@use './scss/themes/minimal/host';");
    assert.ok(css.startsWith(page), 'The stylesheet of the page is unchanged');

    const added = css.slice(page.length);
    // The end of a selector list or of a block, then the next selector.
    const selectors = Array.from(added.matchAll(/(?:^|[{}])([^{}@;]+)(?=\{)/g), match => match[1]);
    assert.ok(selectors.length > 100, `${selectors.length} rules`);
    for (const selector of selectors) {
      assert.match(selector, /mp-/, 'Every rule is about the player');
    }
    assert.doesNotMatch(added, /:root|@keyframes|--ds-icons-/, 'Neither tokens, keyframes nor icons of the page');
    assert.match(added, /--mp-icon-play: url\("page-play.svg"\)/, 'An icon that the page has replaced is replaced in the player');
    assert.match(added, /--mp-icon-shuffle: url\("data:/, 'The icons dot-stash has not are there');
  });
});
