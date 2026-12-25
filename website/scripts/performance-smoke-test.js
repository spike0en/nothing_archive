/**
 * Pre-release smoke test verifying performance optimizations,
 * asset existence, responsive image attributes, and bundle configuration.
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
assert(!assetExists('static', 'img', 'archived'));
assert(!assetExists('static', 'img', 'brand', 'logo-dark-hero.webp'));
assert(assetExists('static', '_headers'));
assert(assetExists('src', 'sw-custom.js'));

const config = read('docusaurus.config.ts');
assert(!config.includes('https://rsms.me/inter/inter.css'));
assert(!config.includes('fonts.googleapis.com'));
assert(!config.includes('https://nowpayments.io'));
assert(!config.includes('logo-dark.gif'));
assert(!config.includes('logo-light.gif'));
assert(!config.includes('InterVariable.woff2'));
assert(!config.includes('window.process = window.process'));
assert(!config.includes('changelogLinks'));
assert(config.includes('latestLinks'));
assert(config.includes('manifestTransforms'));
assert(config.includes('sw-custom.js'));
assert(config.includes('`${baseUrl}fonts/Geist-Variable.woff2`'));
assert(config.includes("src: url('${baseUrl}fonts/Geist-Variable.woff2')"));
assert(config.includes("src: url('${baseUrl}fonts/GeistMono-Variable.woff2')"));
assert(!config.includes('@docusaurus/theme-mermaid'));
assert(!config.includes('mermaid: true'));
assert(config.includes("appId: 'LIS46M13N2'"));
assert(config.includes("indexName: 'Nothing Archive crawl'"));
assert(config.includes('contextualSearch: true'));
assert(config.includes("searchPagePath: 'search'"));
assert(config.includes('insights: false'));
assert(!config.includes('@easyops-cn/docusaurus-search-local'));
assert(config.includes("name: 'algolia-site-verification'"));
assert(config.includes("'@type': 'WebSite'"));
assert(config.includes("lastmod: 'date'"));

const packageJson = JSON.parse(read('package.json'));
assert.equal(packageJson.packageManager, 'bun@1.3.14');
assert.equal(packageJson.dependencies['@easyops-cn/docusaurus-search-local'], undefined);
assert(packageJson.scripts['test:performance'].startsWith('node ') || packageJson.scripts['test:performance'].startsWith('bun '));

const mdxComponents = read('src', 'theme', 'MDXComponents', 'index.tsx');
assert(!mdxComponents.includes('@theme/Mermaid'));
assert(!mdxComponents.includes('algolia-search-context'));

const copyButton = read('src', 'components', 'CopyButton.tsx');
assert(!copyButton.includes('document.body'));

const firmware = read('docs', 'firmware.md');
const guides = read('docs', 'guides.md');
assert(!firmware.includes('```mermaid'));
assert(!guides.includes('```mermaid'));

const homepage = read('src', 'pages', 'index.tsx');
assert(!homepage.includes("window.addEventListener('pointermove'"));
assert(!homepage.includes('getBoundingClientRect'));
assert(!homepage.includes('https://nothing.wiki/lib/tpl/mikio/images/logo_white.svg'));

const customCss = read('src', 'css', 'custom.css');
assert(!customCss.includes('InterVariable.woff2'));
assert(customCss.includes('.DocSearch-Button'));
assert(customCss.includes('.DocSearch-Modal'));
assert(!customCss.includes('navbar__search-input'));

const releaseFeed = read('src', 'components', 'ReleaseFeed.tsx');
const announcement = read('src', 'components', 'AnnouncementBanner.tsx');
assert(!releaseFeed.includes('require.context('));
assert(!releaseFeed.includes('changelogLinks'));
assert(!announcement.includes('require.context('));
assert(releaseFeed.includes('styles.releaseLink'));

const githubCache = read('src', 'utils', 'github-cache.ts');
assert(githubCache.includes('requestIdleCallback'));
assert(!githubCache.includes('const [loading, setLoading] = useState(true);'));

const supportModal = read('src', 'components', 'SupportModal.tsx');
assert(!supportModal.includes('<iframe'));

const manifest = JSON.parse(read('static', 'manifest.json'));
assert.equal(manifest.start_url, '.');
assert.equal(manifest.scope, '.');
assert(manifest.icons.every((icon) => !icon.src.startsWith('/')));

const redirectToLatest = read('src', 'components', 'RedirectToLatest.tsx');
assert(redirectToLatest.includes('useLocation'), 'RedirectToLatest must use useLocation to preserve queries and hashes');
assert(redirectToLatest.includes('${search}${hash}'), 'RedirectToLatest must append search and hash to destination');
assert(config.includes('\\/docs\\/changelogs\\/[^/]+'), 'Sitemap config must filter device changelog redirect helper routes');
