/**
 * Verifies required brand assets, self-hosted fonts, PWA config,
 * and runtime performance guards before release.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const siteRoot = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(siteRoot, ...parts), 'utf8');
const assetExists = (...parts) => fs.existsSync(path.join(siteRoot, ...parts));

assert(assetExists('static', 'img', 'brand', 'logo-dark-nav.webp'));
assert(assetExists('static', 'img', 'brand', 'logo-light-nav.webp'));
assert(assetExists('static', 'img', 'brand', 'social-banner.png'));
assert(assetExists('static', 'fonts', 'Geist-Variable.woff2'));
assert(assetExists('static', 'fonts', 'GeistMono-Variable.woff2'));
assert(assetExists('static', 'fonts', 'NDot-55.woff2'));
assert(assetExists('static', 'fonts', 'NType82-Headline.woff2'));
assert(assetExists('static', 'fonts', 'NType82-Regular.woff2'));
assert(assetExists('static', 'fonts', 'NType82Mono-Regular.woff2'));
assert(assetExists('static', 'fonts', 'LetteraMono-LL.woff2'));
assert(!assetExists('static', 'fonts', 'InterVariable.woff2'));
assert(!assetExists('static', 'fonts', 'NDot-55.otf'));
assert(assetExists('static', '_headers'));
assert(assetExists('src', 'sw-custom.js'));

const config = read('docusaurus.config.ts');
assert(!config.includes('https://rsms.me/inter/inter.css'));
assert(!config.includes('fonts.googleapis.com'));
assert(!config.includes('InterVariable.woff2'));
assert(config.includes('latestLinks'));
assert(config.includes('manifestTransforms'));
assert(config.includes('sw-custom.js'));
assert(config.includes('`${baseUrl}fonts/Geist-Variable.woff2`'));
assert(config.includes("src: url('${baseUrl}fonts/Geist-Variable.woff2')"));
assert(config.includes("src: url('${baseUrl}fonts/GeistMono-Variable.woff2')"));
assert(config.includes('insights: false'));
assert(config.includes('\\/docs\\/changelogs\\/[^/]+'), 'Sitemap config must filter device changelog redirect helper routes');

const homepage = read('src', 'pages', 'index.tsx');
assert(!homepage.includes("window.addEventListener('pointermove'"));
assert(!homepage.includes('getBoundingClientRect'));

const customCss = read('src', 'css', 'custom.css');
assert(!customCss.includes('InterVariable.woff2'));

const githubCache = read('src', 'utils', 'github-cache.ts');
assert(githubCache.includes('requestIdleCallback'));
assert(!githubCache.includes('const [loading, setLoading] = useState(true);'));

const manifest = JSON.parse(read('static', 'manifest.json'));
assert.equal(manifest.start_url, '.');
assert.equal(manifest.scope, '.');
assert(manifest.icons.every((icon) => !icon.src.startsWith('/')));

const redirectToLatest = read('src', 'components', 'RedirectToLatest.tsx');
assert(redirectToLatest.includes('useLocation'), 'RedirectToLatest must use useLocation to preserve queries and hashes');
assert(redirectToLatest.includes('${search}${hash}'), 'RedirectToLatest must append search and hash to destination');
