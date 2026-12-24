// Stamps www/sw.js with the list of files to keep offline and a version derived from their content.
// Runs after `stencil build` (see `build:web` in package.json); check-release.mjs verifies that it did.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
const WWW_DIR = path.join(root, 'www');

const PRECACHE_FILES = ['index.html', 'embed-demo.html', 'manifest.webmanifest'];
const PRECACHE_DIRS = { icons: /\.svg$/, css: /\.css$/, build: /\.js$/ };
// The fallback loader for browsers without ES modules: no page references it.
const UNUSED = new Set(['build/mplay3r.js']);
// Stencil writes a content hash in these names, so they need no integrity hash.
const HASHED_NAME_RE = /^build\/p-/;

/** Files of `wwwDir` needed offline, as sorted relative paths. */
export function listPrecacheFiles(wwwDir = WWW_DIR) {
  const files = [...PRECACHE_FILES];
  for (const [dir, pattern] of Object.entries(PRECACHE_DIRS)) {
    for (const name of fs.readdirSync(path.join(wwwDir, dir))) {
      if (pattern.test(name) && !UNUSED.has(`${dir}/${name}`)) {
        files.push(`${dir}/${name}`);
      }
    }
  }
  return files.sort();
}

/** The service worker for the content of `wwwDir`: same files, same output. */
export function renderServiceWorker(wwwDir = WWW_DIR) {
  // Comment lines are dropped to stay within the size budget of www/sw.js.
  const template = fs.readFileSync(path.join(root, 'src', 'sw.js'), 'utf8').replace(/^[ \t]*\/\/.*\r?\n/gm, '');
  const version = createHash('sha256').update(template);
  const entries = listPrecacheFiles(wwwDir).map(file => {
    const content = fs.readFileSync(path.join(wwwDir, file));
    version.update(`\0${file}\0${content.length}\0`).update(content);
    const integrity = HASHED_NAME_RE.test(file) ? '' : `sha256-${createHash('sha256').update(content).digest('base64')}`;
    // './' rather than 'index.html': some hosts redirect the latter, and navigations refuse a redirected response.
    return `'${file === 'index.html' ? './' : file}':'${integrity}'`;
  });
  const fill = (source, placeholder, value) => {
    if (!source.includes(placeholder)) {
      throw new Error(`src/sw.js no longer contains "${placeholder}"`);
    }
    return source.replace(placeholder, () => value);
  };
  const versioned = fill(template, "const VERSION = 'dev';", `const VERSION = '${version.digest('hex').slice(0, 16)}';`);
  return fill(versioned, 'const PRECACHE = {};', `const PRECACHE = {${entries.join(',')}};`);
}

export function writeServiceWorker(wwwDir = WWW_DIR) {
  fs.writeFileSync(path.join(wwwDir, 'sw.js'), renderServiceWorker(wwwDir));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeServiceWorker();
  let raw = 0;
  let gzip = 0;
  const files = listPrecacheFiles();
  for (const file of files) {
    const content = fs.readFileSync(path.join(WWW_DIR, file));
    raw += content.length;
    gzip += gzipSync(content).length;
  }
  const kb = bytes => `${(bytes / 1024).toFixed(1)} KB`;
  console.log(`www/sw.js: ${files.length} files precached, ${kb(raw)} (${kb(gzip)} gzip)`);
}
