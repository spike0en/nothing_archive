import { themes as prismThemes } from 'prism-react-renderer';
import type { Config } from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as child_process from 'node:child_process';
import { promisify } from 'node:util';
import { formatMergedDeviceLabel } from './src/utils/deviceGrouping';

const execFileAsync = promisify(child_process.execFile);

/**
 * Maps Android dessert version letters to chronological release ranks.
 * Android 16 resets alphabetical progression back to B (Baklava) instead of W.
 */
const androidOrder = {
  T: 1, // Android 13 (Tiramisu)
  U: 2, // Android 14 (Upside Down Cake)
  V: 3, // Android 15 (Vanilla)
  B: 4, // Android 16 (Baklava)
  C: 5, // Android 17 (Cinnamon Bun)
};

/**
 * Resolves the chronological rank of an Android codename letter.
 * Checks the explicit lookup map first, then falls back to ASCII alphabetical order for B through Z.
 */
function getAndroidLetterRank(letter: string): number {
  const upper = letter.toUpperCase();
  if (upper in androidOrder) {
    // SAFETY: Key checked in androidOrder map before property access
    return androidOrder[upper as keyof typeof androidOrder];
  }
  // Dynamic fallback for post-Baklava letter progression (B starts at rank 4, C is 5).
  const code = upper.charCodeAt(0);
  if (code >= 66 && code <= 90) { // 'B' (66) through 'Z' (90)
    return code - 66 + 4;
  }
  return 0;
}

/**
 * Compares two dot-delimited software version strings in descending order (higher version first).
 */
function compareVersions(vAStr: string, vBStr: string): number {
  const partsA = vAStr.split('.');
  const partsB = vBStr.split('.');
  const maxLen = Math.max(partsA.length, partsB.length);

  for (let i = 0; i < maxLen; i++) {
    const partA = partsA[i] || '';
    const partB = partsB[i] || '';

    if (partA !== partB) {
      const numA = Number(partA);
      const numB = Number(partB);
      if (!isNaN(numA) && !isNaN(numB)) {
        return numB - numA;
      }
      return partB.localeCompare(partA, undefined, { numeric: true, sensitivity: 'base' });
    }
  }
  return 0;
}

/**
 * Sorts changelog pages descending by Android letter rank, version, date, and timestamp.
 * Matches Nothing OS build tag pattern: [Codename]-[AndroidLetter][Version]-[YYMMDD]-[HHMM]
 * Example: Pacman-U2.6-240828-1925
 */
function compareChangelogs(idA: string, idB: string): number {
  const nameA = (idA.split('/').pop() || '').replace(/\.mdx?$/i, '');
  const nameB = (idB.split('/').pop() || '').replace(/\.mdx?$/i, '');

  const matchA = nameA.match(/-([a-z])([\d.a-z]+)-(\d{6})-(\d{4})$/i);
  const matchB = nameB.match(/-([a-z])([\d.a-z]+)-(\d{6})-(\d{4})$/i);

  if (matchA && matchB) {
    const rankA = getAndroidLetterRank(matchA[1]);
    const rankB = getAndroidLetterRank(matchB[1]);
    if (rankA !== rankB) {
      return rankB - rankA;
    }

    const versionCompare = compareVersions(matchA[2], matchB[2]);
    if (versionCompare !== 0) {
      return versionCompare;
    }

    const dateA = matchA[3];
    const dateB = matchB[3];
    if (dateA !== dateB) {
      return dateB.localeCompare(dateA);
    }

    const timeA = matchA[4];
    const timeB = matchB[4];
    if (timeA !== timeB) {
      return timeB.localeCompare(timeA);
    }
  }

  return nameB.localeCompare(nameA);
}

/**
 * Priority rank for device model suffixes (Pro Plus > Pro > Plus > Base).
 */
function getVariantRank(name: string): number {
  const lower = name.toLowerCase();
  if (lower.includes('pro plus') || lower.includes('pro+')) return 1;
  if (lower.includes('pro')) return 2;
  if (lower.includes('plus')) return 3;
  return 4;
}

const devicesMetadata: any[] = require('./src/data/devices-metadata.json');

const codenameMap = new Map<string, any>();
devicesMetadata.forEach((device: any) => {
  codenameMap.set(device.codename.toLowerCase(), device);
});

function getCodenameFromCategory(category: any): string | null {
  if (!category.items || !Array.isArray(category.items)) return null;
  const docItem = category.items.find(
    (item: any) => item.type === 'doc' && item.id.startsWith('changelogs/')
  );
  if (!docItem) return null;
  const parts = docItem.id.split('/');
  if (parts.length >= 2) {
    return parts[1].toLowerCase();
  }
  return null;
}

function compareDeviceCategories(a: any, b: any): number {
  const codenameA = getCodenameFromCategory(a);
  const codenameB = getCodenameFromCategory(b);

  const devA = codenameA ? codenameMap.get(codenameA) : null;
  const devB = codenameB ? codenameMap.get(codenameB) : null;

  if (!devA || !devB) {
    if (!devA && !devB) {
      return a.label.localeCompare(b.label);
    }
    return devA ? -1 : 1;
  }

  // 1. Brand: Nothing before CMF
  if (devA.brand !== devB.brand) {
    return devA.brand === 'Nothing' ? -1 : 1;
  }

  if (devA.timestamp !== devB.timestamp) {
    return devB.timestamp - devA.timestamp;
  }

  const rankVarA = getVariantRank(devA.name);
  const rankVarB = getVariantRank(devB.name);
  if (rankVarA !== rankVarB) {
    return rankVarA - rankVarB;
  }

  return devA.name.localeCompare(devB.name);
}

function groupAndSortChangelogSidebar(items: any[]): any[] {
  const cleanItems = items.filter((item) => !(item.type === 'doc' && item.id === 'changelogs/index'));

  const nothingItems: any[] = [];
  const cmfItems: any[] = [];
  const unknownItems: any[] = [];

  cleanItems.forEach((item) => {
    if (item.type !== 'category') {
      unknownItems.push(item);
      return;
    }

    // Sort internal document items in descending order of build version/date
    const sortedSubItems = [...item.items].sort((a: any, b: any) => {
      if (a.type !== 'doc' || b.type !== 'doc') {
        if (a.type === 'doc' && b.type !== 'doc') return -1;
        if (a.type !== 'doc' && b.type === 'doc') return 1;
        return 0;
      }
      return compareChangelogs(a.id, b.id);
    });

    const codename = getCodenameFromCategory({ items: sortedSubItems });
    const matchingDevices = devicesMetadata.filter((device: any) => {
      const folderForDevice = device.folder || device.codename;
      return folderForDevice.toLowerCase() === (codename || '').toLowerCase();
    });
    const dev = matchingDevices.length > 0 ? matchingDevices[0] : null;
    let label = item.label;
    let brand = 'Nothing';

    if (matchingDevices.length > 1) {
      label = formatMergedDeviceLabel(matchingDevices);
      brand = matchingDevices[0].brand;
    } else if (dev) {
      label = dev.name;
      brand = dev.brand;
    } else {
      label = label.replace(/^Nothing Phone /i, 'Phone ');
    }

    const processedCategory = {
      ...item,
      label,
      items: sortedSubItems,
    };
    delete processedCategory.link;

    if (!dev) {
      unknownItems.push(processedCategory);
    } else if (brand === 'CMF') {
      cmfItems.push(processedCategory);
    } else {
      nothingItems.push(processedCategory);
    }
  });

  nothingItems.sort(compareDeviceCategories);
  cmfItems.sort(compareDeviceCategories);
  unknownItems.sort(compareDeviceCategories);

  const newSubItems: any[] = [];

  if (nothingItems.length > 0) {
    newSubItems.push({
      type: 'category',
      label: 'Nothing',
      collapsible: true,
      collapsed: false,
      items: nothingItems,
    });
  }
  if (cmfItems.length > 0) {
    newSubItems.push({
      type: 'category',
      label: 'CMF by Nothing',
      collapsible: true,
      collapsed: false,
      items: cmfItems,
    });
  }
  newSubItems.push(...unknownItems);

  return newSubItems;
}

const siteUrl = process.env.SITE_URL || (process.env.GITHUB_ACTIONS === 'true' ? 'https://nothingarchive.tech' : 'http://localhost:3000');
const baseUrl = process.env.BASE_URL || '/';
const websiteSchema = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  '@id': `${siteUrl}${baseUrl}#website`,
  name: 'Nothing Archive',
  url: `${siteUrl}${baseUrl}`,
  description: 'A curated hub for everything related to the Nothing ecosystem.',
  inLanguage: 'en',
  potentialAction: {
    '@type': 'SearchAction',
    target: `${siteUrl}${baseUrl}search?q={search_term_string}`,
    'query-input': 'required name=search_term_string',
  },
});

const config: Config = {
  title: 'Nothing Archive',
  tagline: 'Community-driven index for Nothing OS firmware, apps, projects, official resources, and guides.',
  favicon: 'img/brand/favicon.ico',

  future: {
    v4: true,
  },

  url: siteUrl,
  baseUrl: baseUrl,
  trailingSlash: false,

  customFields: {
    showcaseSubmitEndpoint: process.env.SHOWCASE_SUBMIT_ENDPOINT || '',
    showcaseTurnstileSiteKey: process.env.SHOWCASE_TURNSTILE_SITE_KEY || '',
  },

  organizationName: 'spike0en',
  projectName: 'nothing_archive',

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',

  markdown: {
    format: 'mdx',
    hooks: {
      onBrokenMarkdownLinks: 'throw',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  plugins: [
    () => ({
      name: 'split-module-css-plugin',
      configureWebpack(_config, isServer) {
        if (isServer) return {};
        return {
          optimization: {
            splitChunks: {
              cacheGroups: {
                styles: {
                  name: 'styles',
                  type: 'css/mini-extract',
                  test: /^(?!.*\.module\.css$).*/i,
                  chunks: 'all',
                  enforce: true,
                  priority: 50,
                },
              },
            },
          },
        };
      },
      async postBuild({ outDir }) {
        const dotDir = path.join(__dirname, '.docusaurus');
        const manifestPath = path.join(dotDir, 'client-manifest.json');
        const chunkNamesPath = path.join(dotDir, 'routesChunkNames.json');
        if (!fs.existsSync(manifestPath) || !fs.existsSync(chunkNamesPath)) return;

        // SAFETY: Generated JSON files produced by Docusaurus client build step.
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
          origins?: Record<string, string[]>;
          assets?: Record<string, { css?: Array<{ publicPath: string }> }>;
        };
        // SAFETY: Generated route-to-chunk mapping produced by Docusaurus.
        const routesChunkNames = JSON.parse(fs.readFileSync(chunkNamesPath, 'utf8')) as Record<string, unknown>;
        const origins = manifest.origins || {};
        const assets = manifest.assets || {};

        const collectChunkIds = (node: unknown, out: Set<string>) => {
          if (typeof node === 'string') {
            out.add(node);
            return;
          }
          if (node && typeof node === 'object') {
            for (const val of Object.values(node)) {
              collectChunkIds(val, out);
            }
          }
        };

        // Pre-index chunks with CSS so shared route CSS signatures hit cache in original link order.
        const cssByChunk = new Map<string, string[]>();
        for (const [name, assetIds] of Object.entries(origins)) {
          const cssSet = new Set<string>();
          for (const assetId of assetIds) {
            for (const css of assets[assetId]?.css || []) {
              cssSet.add(css.publicPath);
            }
          }
          if (cssSet.size > 0) cssByChunk.set(name, Array.from(cssSet));
        }

        const cssCache = new Map<string, string[]>();
        const cssForChunkNames = (chunkNames: Set<string>): string[] => {
          const cssChunkKeys: string[] = [];
          for (const name of chunkNames) {
            if (cssByChunk.has(name)) cssChunkKeys.push(name);
          }
          if (cssChunkKeys.length === 0) return [];
          const cacheKey = cssChunkKeys.join('\0');
          const cached = cssCache.get(cacheKey);
          if (cached !== undefined) return cached;
          const cssSet = new Set<string>();
          for (const name of cssChunkKeys) {
            const hrefs = cssByChunk.get(name);
            if (hrefs) {
              for (const href of hrefs) {
                cssSet.add(href);
              }
            }
          }
          const result = Array.from(cssSet);
          cssCache.set(cacheKey, result);
          return result;
        };

        const chunkNamesByPath = new Map<string, Set<string>>();
        for (const [key, tree] of Object.entries(routesChunkNames)) {
          const routePath = key.replace(/-[a-f0-9]+$/i, '');
          const ids = chunkNamesByPath.get(routePath) || new Set<string>();
          collectChunkIds(tree, ids);
          chunkNamesByPath.set(routePath, ids);
        }

        const routeToHtmlPath = (routePath: string): string => {
          const clean = routePath.startsWith(baseUrl)
            ? routePath.slice(baseUrl.length)
            : routePath.replace(/^\/+/, '');
          if (!clean) return path.join(outDir, 'index.html');
          return path.join(outDir, `${clean.replace(/\/+$/, '')}.html`);
        };

        // Stat each route HTML path once and precompute non-leaf layout routes so leaf pages do not leak CSS.
        const existingHtmlByRoute = new Map<string, string | null>();
        const layoutRoutes: Array<[string, Set<string>]> = [];
        for (const [otherPath, otherChunks] of chunkNamesByPath.entries()) {
          const htmlFile = routeToHtmlPath(otherPath);
          if (fs.existsSync(htmlFile)) {
            existingHtmlByRoute.set(otherPath, htmlFile);
          } else {
            existingHtmlByRoute.set(otherPath, null);
            const normOther = otherPath.replace(/\/+$/, '');
            if (normOther) {
              layoutRoutes.push([normOther, otherChunks]);
            }
          }
        }
        layoutRoutes.sort((a, b) => a[0].length - b[0].length);

        const mainCssRegex = /<link\s+rel=["']?stylesheet["']?\s+href=["']?[^"'\s>]*assets\/css\/main\.[^"'\s>]+\.css["']?\s*\/?>/i;
        const tasks: Array<{ htmlFile: string; extraCss: string[] }> = [];
        for (const [routePath, ownChunks] of chunkNamesByPath.entries()) {
          const htmlFile = existingHtmlByRoute.get(routePath);
          if (!htmlFile) continue;

          // Add ancestor layout route chunks shortest-to-longest before own chunks so leaf CSS overrides layout CSS.
          const allChunks = new Set<string>();
          const normPath = routePath.replace(/\/+$/, '');
          for (const [normOther, otherChunks] of layoutRoutes) {
            if (normPath !== normOther && normPath.startsWith(`${normOther}/`)) {
              otherChunks.forEach((c) => allChunks.add(c));
            }
          }
          ownChunks.forEach((c) => allChunks.add(c));

          const extraCss = cssForChunkNames(allChunks);
          if (extraCss.length === 0) continue;
          tasks.push({ htmlFile, extraCss });
        }

        let injected = 0;
        let nextIdx = 0;
        const concurrency = 24;
        const worker = async () => {
          while (nextIdx < tasks.length) {
            const task = tasks[nextIdx++];
            let html = await fs.promises.readFile(task.htmlFile, 'utf8');
            const headEndIdx = html.indexOf('</head>');
            const headSection = headEndIdx === -1 ? html : html.slice(0, headEndIdx);
            const linksToAdd = task.extraCss
              .filter((href) => !headSection.includes(href))
              .map((href) => `<link rel="stylesheet" href="${href}">`)
              .join('');
            if (!linksToAdd) continue;

            const mainCssMatch = headSection.match(mainCssRegex);
            if (mainCssMatch && mainCssMatch.index !== undefined) {
              const insertAt = mainCssMatch.index + mainCssMatch[0].length;
              html = html.slice(0, insertAt) + linksToAdd + html.slice(insertAt);
            } else if (headEndIdx !== -1) {
              html = html.slice(0, headEndIdx) + linksToAdd + html.slice(headEndIdx);
            } else {
              continue;
            }
            await fs.promises.writeFile(task.htmlFile, html);
            injected++;
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker())
        );
        console.log(`[split-module-css] Injected route-scoped CSS links into ${injected} HTML pages.`);
      },
    }),
    () => ({
      name: 'changelogs-plugin',
      async contentLoaded({ actions }) {
        const { setGlobalData } = actions;
        const re = /-([a-zA-Z])([\d.]+)-(\d{6})-(\d{4})$/;

        const changelogsDir = path.join(__dirname, 'docs', 'changelogs');
        const latestLinks: Record<string, string> = {};
        const changelogs: {
          tagName: string;
          path: string;
          publishedAt: string;
        }[] = [];

        // Batch query git commit timestamps for changelog files to determine repository availability date
        const fileCommitDates = new Map<string, string>();
        try {
          const { stdout: logOutput } = await execFileAsync(
            'git',
            ['--no-pager', '-c', 'log.showSignature=false', 'log', '--name-only', '--format=COMMIT:%cI', '--', 'docs/changelogs'],
            { cwd: __dirname, encoding: 'utf8' }
          );
          let currentCommitDate = '';
          for (const line of logOutput.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed.startsWith('COMMIT:')) {
              currentCommitDate = trimmed.slice(7);
            } else if (trimmed && trimmed.endsWith('.md') && currentCommitDate) {
              const baseName = path.basename(trimmed, '.md').toLowerCase();
              if (!fileCommitDates.has(baseName)) {
                fileCommitDates.set(baseName, currentCommitDate);
              }
            }
          }
        } catch {
          // Subprocess execution fails gracefully in environments lacking git history
        }

        if (fs.existsSync(changelogsDir)) {
          const folders = fs.readdirSync(changelogsDir);
          for (const folder of folders) {
            const folderPath = path.join(changelogsDir, folder);
            if (fs.statSync(folderPath).isDirectory()) {
              const files = fs.readdirSync(folderPath).filter(
                (f) => f.endsWith('.md') && f !== '_category_.json'
              );

              for (const file of files) {
                const filename = file.replace(/\.md$/, '');
                const filePath = path.join(folderPath, file);
                const targetUrl = `${baseUrl}docs/changelogs/${folder}/${filename}`;

                const lowerName = filename.toLowerCase();
                let publishedAt = fileCommitDates.get(lowerName);
                if (!publishedAt) {
                  try {
                    publishedAt = fs.statSync(filePath).mtime.toISOString();
                  } catch {
                    publishedAt = new Date().toISOString();
                  }
                }

                changelogs.push({
                  tagName: filename,
                  path: targetUrl,
                  publishedAt,
                });
              }

              if (files.length > 0) {
                files.sort((a, b) => {
                  const nameA = a.replace(/\.md$/, '');
                  const nameB = b.replace(/\.md$/, '');
                  const matchA = nameA.match(re);
                  const matchB = nameB.match(re);
                  if (matchA && matchB) {
                    // Build date (YYMMDD+HHMM) is the definitive recency indicator
                    const stampA = matchA[3] + matchA[4];
                    const stampB = matchB[3] + matchB[4];
                    if (stampA !== stampB) {
                      return stampB.localeCompare(stampA);
                    }
                  }
                  return nameB.localeCompare(nameA);
                });

                const latestFile = files[0].replace(/\.md$/, '');
                const latestPath = `/docs/changelogs/${folder}/${latestFile}`;
                latestLinks[folder] = latestPath;

                // Handle virtual codenames mapped to this physical folder
                const mappedCodenames = devicesMetadata
                  .filter((d: any) => d.folder && d.folder.toLowerCase() === folder.toLowerCase() && d.codename.toLowerCase() !== folder.toLowerCase())
                  .map((d: any) => d.codename.toLowerCase());

                for (const codename of mappedCodenames) {
                  latestLinks[codename] = latestPath;
                }

                // Create a dynamic route for the category folder that redirects to the latest changelog
                // Must include baseUrl for both the route path and redirect target
                const redirectData = await actions.createData(
                  `redirect-${folder}.json`,
                  JSON.stringify({ to: `${baseUrl}docs/changelogs/${folder}/${latestFile}` })
                );

                actions.addRoute({
                  path: `${baseUrl}docs/changelogs/${folder}`,
                  component: '@site/src/components/RedirectToLatest.tsx',
                  exact: true,
                  modules: {
                    data: redirectData,
                  },
                });

                // Add redirect routes for the virtual codenames too
                for (const codename of mappedCodenames) {
                  const redirectDataVirt = await actions.createData(
                    `redirect-${codename}.json`,
                    JSON.stringify({ to: `${baseUrl}docs/changelogs/${folder}/${latestFile}` })
                  );
                  actions.addRoute({
                    path: `${baseUrl}docs/changelogs/${codename}`,
                    component: '@site/src/components/RedirectToLatest.tsx',
                    exact: true,
                    modules: {
                      data: redirectDataVirt,
                    },
                  });
                }
              }
            }
          }
        }

        // Cap globalData to 20 entries so older changelogs do not bloat main.*.js.
        changelogs.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

        setGlobalData({ latestLinks, changelogs: changelogs.slice(0, 20) });
      }
    }),
    [
      '@docusaurus/plugin-pwa',
      {
        debug: false,
        offlineModeActivationStrategies: [
          'appInstalled',
          'standalone',
          'queryString',
        ],
        injectManifestConfig: {
          // Skip reading and MD5-hashing non-shell build assets before manifestTransforms runs.
          globIgnores: [
            'docs/**',
            'search/**',
            '*/**/*.{html,json}',
            '**/!(index).html',
            '!(manifest).json',
            '*.js',
            'assets/!(js|css)/**',
            'assets/js/!(main|runtime~main).*.js',
            'assets/css/!(styles|main).*.css',
            'img/!(brand)/**',
            'img/brand/!(icon-192|icon-512).png',
            'img/brand/*.!(png)',
            'fonts/!(Geist-Variable|GeistMono-Variable|NType82-Headline|NDot-55).woff2',
            'fonts/*.!(woff2)',
          ],
          // plugin-pwa overrides globPatterns, so keep manifestTransforms as the final app-shell allowlist.
          manifestTransforms: [
            (entries: Array<{ url: string; revision: string | null; size: number }>) => {
              const keep = (url: string) =>
                url === 'index.html' ||
                url === 'manifest.json' ||
                url === 'img/brand/icon-192.png' ||
                url === 'img/brand/icon-512.png' ||
                /^assets\/css\/(styles|main)\.[^.]+\.css$/.test(url) ||
                /^assets\/js\/(main|runtime~main)\.[^.]+\.js$/.test(url) ||
                /^fonts\/(Geist-Variable|GeistMono-Variable|NType82-Headline|NDot-55)\.woff2$/.test(url);
              return { manifest: entries.filter((entry) => keep(entry.url)) };
            },
          ],
        },
        swCustom: path.resolve(__dirname, 'src/sw-custom.js'),
        pwaHead: [
          {
            tagName: 'link',
            rel: 'icon',
            href: `${baseUrl}img/brand/icon-512.png`,
          },
          {
            tagName: 'link',
            rel: 'manifest',
            href: `${baseUrl}manifest.json`,
          },
          {
            tagName: 'meta',
            name: 'theme-color',
            content: '#080808',
          },
        ],
      },
    ],
  ],

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          editUrl: 'https://github.com/spike0en/nothing_archive/tree/main/website/',
          showLastUpdateTime: true,
          showLastUpdateAuthor: false,
          async sidebarItemsGenerator({ defaultSidebarItemsGenerator, ...args }) {
            const sidebarItems = await defaultSidebarItemsGenerator(args);
            if (args.item.dirName === 'changelogs') {
              return groupAndSortChangelogSidebar(sidebarItems);
            }
            return sidebarItems;
          },
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
        sitemap: {
          changefreq: 'weekly',
          lastmod: 'date',
          priority: 0.5,
          ignorePatterns: ['/search'],
          filename: 'sitemap.xml',
          async createSitemapItems({ defaultCreateSitemapItems, ...params }) {
            const items = await defaultCreateSitemapItems(params);
            return items
              .filter((item) => !/\/docs\/changelogs\/[^/]+\/?$/.test(new URL(item.url).pathname))
              .map((item) => {
                if (item.url.includes('/docs/firmware')) {
                  return { ...item, changefreq: 'daily' as const, priority: 0.8 };
                }
                if (item.url.includes('/docs/intro') || item.url.endsWith(baseUrl)) {
                  return { ...item, priority: 0.9 };
                }
                return item;
              });
          },
        }
      } satisfies Preset.Options,
    ],
  ],

  headTags: [
    // Search engine verification tokens
    {
      tagName: 'meta',
      attributes: {
        name: 'google-site-verification',
        content: '3GiSAQalJgWEODkGniX-NUdpsU7tYu5iJnzjb1hIkUs',
      },
    },
    {
      tagName: 'meta',
      attributes: {
        name: 'msvalidate.01',
        content: '9A91D8D4ED9FB1AF08C3344E84B33661',
      },
    },
    {
      tagName: 'meta',
      attributes: {
        name: 'algolia-site-verification',
        content: '82DB95221F91EA16',
      },
    },
    // Anti-AI data mining and crawler opt-out standards
    {
      tagName: 'meta',
      attributes: {
        name: 'robots',
        content: 'noai, noimageai, max-snippet:160',
      },
    },
    {
      tagName: 'meta',
      attributes: {
        name: 'tdm-reservation',
        content: '1',
      },
    },
    {
      tagName: 'script',
      attributes: {
        type: 'application/ld+json',
      },
      innerHTML: websiteSchema,
    },
    {
      tagName: 'link',
      attributes: {
        rel: 'icon',
        type: 'image/png',
        sizes: '192x192',
        href: `${baseUrl}img/brand/icon-192.png`,
      },
    },
    {
      tagName: 'link',
      attributes: {
        rel: 'apple-touch-icon',
        sizes: '180x180',
        href: `${baseUrl}img/brand/apple-touch-icon.png`,
      },
    },
    {
      tagName: 'link',
      attributes: {
        rel: 'preload',
        as: 'font',
        type: 'font/woff2',
        href: `${baseUrl}fonts/Geist-Variable.woff2`,
        crossorigin: 'anonymous',
      },
    },
    {
      tagName: 'style',
      attributes: {},
      innerHTML: `
        @font-face {
          font-family: 'Geist';
          font-style: normal;
          font-weight: 100 900;
          font-display: swap;
          src: url('${baseUrl}fonts/Geist-Variable.woff2') format('woff2');
        }
        @font-face {
          font-family: 'Geist Mono';
          font-style: normal;
          font-weight: 100 900;
          font-display: swap;
          src: url('${baseUrl}fonts/GeistMono-Variable.woff2') format('woff2');
        }
        @font-face {
          font-family: 'NDot55';
          font-style: normal;
          font-weight: 400;
          font-display: swap;
          src: url('${baseUrl}fonts/NDot-55.woff2') format('woff2');
        }
        @font-face {
          font-family: 'NType82Headline';
          font-style: normal;
          font-weight: 400 700;
          font-display: swap;
          src: url('${baseUrl}fonts/NType82-Headline.woff2') format('woff2');
        }
        @font-face {
          font-family: 'NType82';
          font-style: normal;
          font-weight: 400 700;
          font-display: swap;
          src: url('${baseUrl}fonts/NType82-Regular.woff2') format('woff2');
        }
        @font-face {
          font-family: 'NType82Mono';
          font-style: normal;
          font-weight: 400 700;
          font-display: swap;
          src: url('${baseUrl}fonts/NType82Mono-Regular.woff2') format('woff2');
        }
        @font-face {
          font-family: 'LetteraMonoLL';
          font-style: normal;
          font-weight: 400;
          font-display: swap;
          src: url('${baseUrl}fonts/LetteraMono-LL.woff2') format('woff2');
        }
      `,
    },
    // Restore collapsed docs sidebar attribute before first paint so navigation never flashes it open.
    {
      tagName: 'script',
      attributes: {},
      innerHTML: `try{if(localStorage.getItem('docs_sidebar_collapsed')==='true'){document.documentElement.setAttribute('data-docs-sidebar','collapsed')}}catch(e){}`,
    },
  ],

  themeConfig: {
    image: 'img/brand/social-banner.png',
    metadata: [
      { name: 'keywords', content: 'Nothing Phone, Nothing OS, Nothing OS firmware, Nothing OTA update, CMF by Nothing, Nothing Phone firmware download, Nothing archive, Glyph interface, Nothing community apps' },
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: 'Nothing Archive' },
      { property: 'og:image', content: `${siteUrl}${baseUrl}img/brand/social-banner.png` },
      { property: 'og:image:width', content: '2160' },
      { property: 'og:image:height', content: '1080' },
      { property: 'og:image:type', content: 'image/png' },
      { property: 'og:image:alt', content: 'Nothing Archive — Nothing OS Firmware, OTA Updates & Community Apps' },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:image', content: `${siteUrl}${baseUrl}img/brand/social-banner.png` },
    ],
    algolia: {
      appId: 'LIS46M13N2',
      apiKey: 'e78b1e8d8e1e54f001d08b919bc096f9',
      indexName: 'Nothing Archive crawl',
      contextualSearch: true,
      searchPagePath: 'search',
      insights: false,
    },
    colorMode: {
      defaultMode: 'dark',
      disableSwitch: false,
      respectPrefersColorScheme: true,
    },
    docs: {
      sidebar: {
        hideable: false,
        autoCollapseCategories: true,
      },
    },
    navbar: {
      title: 'Nothing Archive',
      logo: {
        alt: 'Nothing Archive Logo',
        src: 'img/brand/logo-light-nav.webp',
        srcDark: 'img/brand/logo-dark-nav.webp',
        width: 32,
        height: 32,
      },
      items: [
        {
          to: '/',
          position: 'left',
          label: 'Home',
          exact: true,
          className: 'header-home-link',
        },
        {
          type: 'custom-SupportButton',
          position: 'right',
        },
        {
          href: 'https://github.com/spike0en/nothing_archive',
          position: 'right',
          className: 'header-github-link',
          'aria-label': 'GitHub repository',
          title: 'GitHub',
        },
        {
          type: 'custom-PwaInstallButton',
          position: 'right',
        },
        {
          to: '/docs/intro',
          position: 'left',
          label: 'About',
          activeBaseRegex: 'docs/(intro|mentions|contributing|acknowledgements|licensing)',
        },
        {
          to: '/docs/firmware',
          position: 'left',
          label: 'Resources',
          activeBaseRegex: 'docs/(devices|firmware|changelogs|guides|official|apps|projects|photography)',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [],
      copyright: `<div class="footer-custom"><div class="footer-links"><a href="${baseUrl}docs/contributing">Contributing</a><span class="separator">•</span><a href="${baseUrl}docs/licensing">License</a><span class="separator">•</span><a href="${baseUrl}docs/acknowledgements">Credits</a><span class="separator">•</span><a href="#shortcuts" class="footer-shortcut-trigger" role="button">Shortcuts</a></div><div class="footer-info"><span>© 2026 NOTHING ARCHIVE</span></div><div class="footer-disclaimer">Not affiliated with Nothing Technology Limited</div></div>`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
