(function (root) {
  'use strict';

  const STORAGE_KEY = 'autoskip_settings_v2';
  const LEGACY_STORAGE_KEY_V1 = 'autoskip_settings_v1';
  const CODE_VERSION = '20261208.1';

  const DEFAULT_SERIES_RULE = {
    enabled: false, // 新剧默认不自动跳，配置/启用后改为 true
    autoSkipIntro: true,
    introSeconds: 90,
    autoSkipOutro: true,
    outroSeconds: 120,
    autoNextEpisode: true,
    label: '',
    year: '',
    hostname: '',
    updatedAt: 0,
  };

  const DEFAULT_SITE_CONFIG = {
    checkIntervalMs: 1000,
    minDurationSeconds: 30,
    showToast: true,
    nextBtnSelector: '',
    nextBtnTexts: '下一集,下一话,下集,下一P,Next,Next Episode',
    // 兜底规则：针对完全无法识别剧集指纹的极端站点（默认关闭，保证新剧不乱跳）
    fallbackEnabled: false,
    fallbackAutoSkipIntro: true,
    fallbackIntroSeconds: 90,
    fallbackAutoSkipOutro: true,
    fallbackOutroSeconds: 120,
    fallbackAutoNextEpisode: true,
  };

  const DEFAULT_STORAGE = {
    masterEnabled: true,
    globalSite: { ...DEFAULT_SITE_CONFIG },
    sites: {},
    series: {},
  };

  // 常见网页播放器自带的“下一集”按钮选择器
  const COMMON_NEXT_SELECTORS = [
    '.keepalive-route-node.active .art-control-next[aria-label="下一集"]',
    '.art-control-next[aria-label="下一集"]',
    '.art-control-next',
    '.bpx-player-ctrl-next',
    '.bilibili-player-video-btn-next',
    '.ytp-next-button',
    '.xgplayer-playswitch-next',
    '.dplayer-next-icon',
    '.vjs-next-button',
    '.plyr__control[data-plyr="next"]',
    '[data-testid="next-episode-button"]',
    'button[aria-label*="下一集"]',
    'a[aria-label*="下一集"]',
    '[title="下一集"]',
    '[title="下一话"]',
    '[title="下集"]',
  ];

  // 常见“选集列表当前高亮项 -> 下一集兄弟项”选择器
  const COMMON_EPISODE_NEXT_SELECTORS = [
    '.keepalive-route-node.active .movie-episode-quick-rail .movie-episode-quick-tab.movie-button-primary + button.movie-episode-quick-tab',
    '.movie-episode-quick-rail .movie-episode-quick-tab.movie-button-primary + button.movie-episode-quick-tab',
  ];

  function extractRawHostname(urlOrHost) {
    if (!urlOrHost) return '';
    try {
      const host = urlOrHost.includes('://')
        ? new URL(urlOrHost).hostname
        : String(urlOrHost).split('/')[0].split(':')[0];
      return host.replace(/^www\./i, '').toLowerCase();
    } catch {
      return '';
    }
  }

  function normalizeHostname(urlOrHost) {
    const clean = extractRawHostname(urlOrHost);
    if (!clean) return '';
    // 兼容看剧AI系列镜像域名（kanju.ai / kanju8.ai / kanju9.ai / kanju10.ai 等统一归并到 kanju.ai）
    if (/^(?:[a-z0-9-]+\.)?kanju\d*\.ai$/i.test(clean)) {
      return 'kanju.ai';
    }
    return clean;
  }

  function formatShortId(rawId) {
    const str = String(rawId || '').trim();
    if (!str) return '';
    if (str.length <= 16) return str;
    return `${str.slice(0, 8)}…${str.slice(-4)}`;
  }

  function toNonNegNum(val, def) {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : def;
  }

  function sanitizeSeriesRule(raw, fallback = DEFAULT_SERIES_RULE) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled,
      autoSkipIntro:
        typeof src.autoSkipIntro === 'boolean' ? src.autoSkipIntro : fallback.autoSkipIntro,
      introSeconds: toNonNegNum(src.introSeconds, fallback.introSeconds),
      autoSkipOutro:
        typeof src.autoSkipOutro === 'boolean' ? src.autoSkipOutro : fallback.autoSkipOutro,
      outroSeconds: toNonNegNum(src.outroSeconds, fallback.outroSeconds),
      autoNextEpisode:
        typeof src.autoNextEpisode === 'boolean' ? src.autoNextEpisode : fallback.autoNextEpisode,
      label: typeof src.label === 'string' ? src.label.trim().slice(0, 60) : fallback.label,
      year: typeof src.year === 'string' ? src.year.trim().slice(0, 10) : fallback.year,
      hostname: typeof src.hostname === 'string' ? normalizeHostname(src.hostname) : fallback.hostname,
      updatedAt: toNonNegNum(src.updatedAt, fallback.updatedAt),
    };
  }

  function sanitizeSiteConfig(raw, fallback = DEFAULT_SITE_CONFIG) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const interval = Number(src.checkIntervalMs);
    return {
      checkIntervalMs:
        Number.isFinite(interval) && interval >= 300 && interval <= 10000
          ? interval
          : fallback.checkIntervalMs,
      minDurationSeconds: toNonNegNum(src.minDurationSeconds, fallback.minDurationSeconds),
      showToast: typeof src.showToast === 'boolean' ? src.showToast : fallback.showToast,
      nextBtnSelector:
        typeof src.nextBtnSelector === 'string'
          ? src.nextBtnSelector.trim()
          : fallback.nextBtnSelector,
      nextBtnTexts:
        typeof src.nextBtnTexts === 'string' ? src.nextBtnTexts : fallback.nextBtnTexts,
      fallbackEnabled:
        typeof src.fallbackEnabled === 'boolean' ? src.fallbackEnabled : fallback.fallbackEnabled,
      fallbackAutoSkipIntro:
        typeof src.fallbackAutoSkipIntro === 'boolean'
          ? src.fallbackAutoSkipIntro
          : fallback.fallbackAutoSkipIntro,
      fallbackIntroSeconds: toNonNegNum(src.fallbackIntroSeconds, fallback.fallbackIntroSeconds),
      fallbackAutoSkipOutro:
        typeof src.fallbackAutoSkipOutro === 'boolean'
          ? src.fallbackAutoSkipOutro
          : fallback.fallbackAutoSkipOutro,
      fallbackOutroSeconds: toNonNegNum(src.fallbackOutroSeconds, fallback.fallbackOutroSeconds),
      fallbackAutoNextEpisode:
        typeof src.fallbackAutoNextEpisode === 'boolean'
          ? src.fallbackAutoNextEpisode
          : fallback.fallbackAutoNextEpisode,
    };
  }

  function isExtensionContextValid() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
        return false;
      }
      // 真实 Chrome 扩展环境中 runtime 存在；扩展重载后上下文失效时 chrome.runtime.id 会变为 undefined
      if (chrome.runtime && !chrome.runtime.id) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function isContextInvalidatedError(err) {
    const msg = err && (err.message || String(err));
    return typeof msg === 'string' && msg.includes('Extension context invalidated');
  }

  function createFallbackStorage() {
    return {
      masterEnabled: DEFAULT_STORAGE.masterEnabled,
      globalSite: { ...DEFAULT_SITE_CONFIG },
      sites: {},
      series: {},
    };
  }

  async function safeStorageSet(payload) {
    if (!isExtensionContextValid()) return;
    try {
      await chrome.storage.local.set(payload);
    } catch (err) {
      if (!isContextInvalidatedError(err) && isExtensionContextValid()) {
        throw err;
      }
    }
  }

  async function loadStorage() {
    if (!isExtensionContextValid()) {
      return createFallbackStorage();
    }

    let res;
    try {
      res = await chrome.storage.local.get([STORAGE_KEY, LEGACY_STORAGE_KEY_V1]);
    } catch (err) {
      if (isContextInvalidatedError(err) || !isExtensionContextValid()) {
        return createFallbackStorage();
      }
      throw err;
    }
    let data = res && res[STORAGE_KEY] ? res[STORAGE_KEY] : null;

    // 若从旧版 v1 升级，迁移网站级别的按钮选择器与偏好设置（但不自动开启旧版全局跳过）
    if (!data && res && res[LEGACY_STORAGE_KEY_V1]) {
      const v1 = res[LEGACY_STORAGE_KEY_V1];
      const migratedSites = {};
      if (v1.sites && typeof v1.sites === 'object') {
        for (const [host, cfg] of Object.entries(v1.sites)) {
          const cleanHost = normalizeHostname(host);
          if (!cleanHost || !cfg || typeof cfg !== 'object') continue;
          migratedSites[cleanHost] = sanitizeSiteConfig({
            checkIntervalMs: cfg.checkIntervalMs,
            minDurationSeconds: cfg.minDurationSeconds,
            showToast: cfg.showToast,
            nextBtnSelector: cfg.nextBtnSelector,
            nextBtnTexts: cfg.nextBtnTexts,
          });
        }
      }
      data = {
        masterEnabled: typeof v1.masterEnabled === 'boolean' ? v1.masterEnabled : true,
        globalSite: sanitizeSiteConfig(v1.global || {}, DEFAULT_SITE_CONFIG),
        sites: migratedSites,
        series: {},
      };
      await safeStorageSet({ [STORAGE_KEY]: data });
    }

    const src = data && typeof data === 'object' ? data : {};
    const globalSite = sanitizeSiteConfig(src.globalSite, DEFAULT_SITE_CONFIG);

    let needsSaveMigration = false;

    const sites = {};
    if (src.sites && typeof src.sites === 'object') {
      for (const [host, cfg] of Object.entries(src.sites)) {
        const cleanHost = normalizeHostname(host);
        if (cleanHost && cfg && typeof cfg === 'object') {
          if (cleanHost !== host) needsSaveMigration = true;
          sites[cleanHost] = sanitizeSiteConfig(cfg, globalSite);
        }
      }
    }

    const migrateKanjuKey = (fp) => {
      if (typeof fp !== 'string') return fp;
      return fp
        .replace(/^(?:[a-z0-9-]+\.)?kanju\d+\.ai::/i, 'kanju.ai::')
        .replace(/^url::(?:[a-z0-9-]+\.)?kanju\d+\.ai(?=\/|$)/i, 'url::kanju.ai');
    };

    const series = {};
    if (src.series && typeof src.series === 'object') {
      for (const [rawFp, rule] of Object.entries(src.series)) {
        if (!rawFp || !rule || typeof rule !== 'object') continue;
        const fp = migrateKanjuKey(rawFp);
        if (fp !== rawFp) needsSaveMigration = true;
        const sanitized = sanitizeSeriesRule(rule, DEFAULT_SERIES_RULE);
        if (!series[fp] || (sanitized.updatedAt || 0) >= (series[fp].updatedAt || 0)) {
          series[fp] = sanitized;
        }
      }
    }

    const normalizedStore = {
      masterEnabled:
        typeof src.masterEnabled === 'boolean' ? src.masterEnabled : DEFAULT_STORAGE.masterEnabled,
      globalSite,
      sites,
      series,
    };

    if (needsSaveMigration) {
      await safeStorageSet({ [STORAGE_KEY]: normalizedStore });
    }

    return normalizedStore;
  }

  async function saveStorage(next) {
    const globalSite = sanitizeSiteConfig(next.globalSite, DEFAULT_SITE_CONFIG);
    const payload = {
      masterEnabled: Boolean(next.masterEnabled),
      globalSite,
      sites: next.sites || {},
      series: next.series || {},
    };
    await safeStorageSet({ [STORAGE_KEY]: payload });
    return payload;
  }

  // 从 URL 与 DOM 提取“剧集指纹”：同一部剧的不同集应尽量产出完全一致的 fingerprint
  function normalizeShowUrlPath(urlStr) {
    try {
      const u = new URL(urlStr);
      const host = normalizeHostname(u.hostname);
      let path = u.pathname.replace(/\/+$/, '') || '/';

      // 剥离常见集数参数，保留剧集主参数
      const dropParams = new Set([
        'p',
        'ep',
        'episode',
        'e',
        'num',
        'index',
        'part',
        'play',
        't',
        'time',
        'from',
        'spm',
        'spm_id_from',
        'vd_source',
        'ref',
      ]);
      const kept = [];
      for (const [k, v] of u.searchParams.entries()) {
        const lk = k.toLowerCase();
        if (dropParams.has(lk) || lk.startsWith('utm_')) continue;
        kept.push(`${k}=${v}`);
      }
      kept.sort();

      // 路径尾部常见集数格式通配符化：
      // 如 /vodplay/12345-1-2.html -> /vodplay/12345-1-*.html
      // 如 /play/12345/ep-2 -> /play/12345/ep-*
      // 如 /drama/12345/2.html -> /drama/12345/*.html
      path = path
        .replace(/-\d+(?=\.html?$)/i, '-*')
        .replace(/\/(?:ep(?:isode)?[-_]?)\d+(?=\.html?$|$)/i, '/ep-*')
        .replace(/\/\d+(?=\.html?$|$)/i, '/*');

      const queryStr = kept.length > 0 ? `?${kept.join('&')}` : '';
      return `${host}${path}${queryStr}`;
    } catch {
      return '';
    }
  }

  function extractShowTitleFromDom(doc, host) {
    if (!doc) return { title: '', hasEpisodeMarker: false };

    const cleanRaw = (raw) => {
      let text = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!text) return { title: '', hasEpisodeMarker: false };

      const epRegex =
        /(第\s*\d+\s*[集话期章回卷]|EP?\s*\d+|全\s*\d+\s*[集话]|更新至\s*\d+[集话]?)/i;
      const hasEpisodeMarker = epRegex.test(text);

      text = text
        .replace(/[《》【】\[\]]/g, ' ')
        .replace(/\s*[-_|·]\s*(在线观看|免费观看|高清|完整版|看剧AI|KANJU\.AI|bilibili|哔哩哔哩|YouTube).*$/i, '')
        .replace(/(第\s*\d+\s*[集话期章回卷]|EP?\s*\d+|全\s*\d+\s*[集话]|更新至\s*\d+[集话]?).*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();

      const hostBase = (host || '').split('.')[0];
      if (!text || text.length < 2 || text.length > 48) {
        return { title: '', hasEpisodeMarker: false };
      }
      if (hostBase && text.toLowerCase() === hostBase.toLowerCase()) {
        return { title: '', hasEpisodeMarker: false };
      }
      return { title: text, hasEpisodeMarker };
    };

    // 先检查 document.title 是否带有明确集数标记
    const docParsed = cleanRaw(doc.title);

    // 优先查明确的页面主标题 / 播放器剧名元素
    const domTitleSelectors = [
      'header.movie-player-page-header h1',
      '.movie-player-content-summary-title',
      'h1',
      '[class*="video-title"]',
      '[class*="drama-title"]',
      '[class*="album-title"]',
    ];
    for (const sel of domTitleSelectors) {
      try {
        const el = doc.querySelector(sel);
        if (el && el.textContent) {
          const parsed = cleanRaw(el.textContent);
          if (parsed.title) {
            return {
              title: parsed.title,
              hasEpisodeMarker: parsed.hasEpisodeMarker || docParsed.hasEpisodeMarker,
              fromHeading: true,
            };
          }
        }
      } catch {}
    }

    // 其次直接信任带集数标记的 document.title（避免把通用网站名当剧名）
    if (docParsed.title && docParsed.hasEpisodeMarker) {
      return { ...docParsed, fromHeading: false };
    }

    return { title: '', hasEpisodeMarker: false };
  }

  function extractKanju8DomMetadata(doc) {
    if (!doc) return { title: '', year: '', avId: '' };
    let title = '';
    let year = '';
    let avId = '';

    try {
      const titleEl =
        doc.querySelector('section.global-player-host header.movie-player-page-header h1') ||
        doc.querySelector('section.global-player-host .movie-player-content-summary-title');
      if (titleEl && titleEl.textContent) {
        title = titleEl.textContent.replace(/\s+/g, ' ').trim().slice(0, 48);
      }

      const metaEl =
        doc.querySelector('section.global-player-host header.movie-player-page-header p') ||
        doc.querySelector('section.global-player-host .movie-player-content-summary-meta');
      if (metaEl && metaEl.textContent) {
        const ym = metaEl.textContent.match(/\b(19\d{2}|20\d{2})\b/);
        if (ym) year = ym[1];
      }

      // 在 /library/history 等无 /player/ URL 的全局播放器场景下，尝试匹配页面中对应的续播卡片链接以取得精确 av_ ID
      if (title) {
        const expectedAria = `继续观看 ${title}`;
        const links = doc.querySelectorAll('a[href*="/player/av_"]');
        for (const a of links) {
          const aria = (a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          const txt = (a.textContent || '').replace(/\s+/g, ' ').trim();
          if (aria === expectedAria || txt === title) {
            const m = (a.getAttribute('href') || '').match(/\/player\/(av_[^/?#]+)/i);
            if (m) {
              avId = m[1];
              break;
            }
          }
        }
      }
    } catch {}

    return { title, year, avId };
  }

  function extractSeriesInfo(urlStr, doc) {
    const host = normalizeHostname(urlStr);
    if (!host) {
      return { fingerprint: '', label: '', shortId: '', year: '', titleKey: '', strategy: 'none' };
    }

    const domTitle = extractShowTitleFromDom(doc, host);

    try {
      const u = new URL(urlStr);

      // 1. 看剧AI（kanju.ai / kanju8.ai / kanju9.ai ...）专属高精度识别：
      //    a) /player/av_... 路由直接取 URL 中的 av_ ID；
      //    b) /library/history 等全局浮层播放且 URL 不变时，优先从 DOM 提取对应剧的 av_ ID 或全局播放器标题（含年份）
      if (host === 'kanju.ai' || host.endsWith('.kanju.ai')) {
        const kMeta = extractKanju8DomMetadata(doc);
        const title = kMeta.title || domTitle.title || '';
        const titleKey = title ? `${host}::title:${title}` : '';

        const m = u.pathname.match(/\/player\/(av_[^/?#]+)/i);
        if (m) {
          const id = m[1];
          const shortId = formatShortId(id);
          return {
            fingerprint: `${host}::${id}`,
            label: title || shortId,
            shortId,
            year: kMeta.year,
            titleKey,
            strategy: 'kanju8_av',
          };
        }

        if (kMeta.avId) {
          const shortId = formatShortId(kMeta.avId);
          return {
            fingerprint: `${host}::${kMeta.avId}`,
            label: title || shortId,
            shortId,
            year: kMeta.year,
            titleKey,
            strategy: 'kanju8_dom_av',
          };
        }

        if (title) {
          return {
            fingerprint: titleKey,
            label: title,
            shortId: title,
            year: kMeta.year,
            titleKey,
            strategy: 'kanju8_player_title',
          };
        }
      }

      // 2. Bilibili 专属识别（分P视频按 BV 号，番剧按 season 或清洗剧名）
      if (host.endsWith('bilibili.com')) {
        const titleKey = domTitle.title ? `${host}::title:${domTitle.title}` : '';
        const bv = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
        if (bv) {
          return {
            fingerprint: `bilibili.com::${bv[1]}`,
            label: domTitle.title || bv[1],
            shortId: bv[1],
            year: '',
            titleKey,
            strategy: 'bilibili_bv',
          };
        }
        const ss = u.pathname.match(/\/bangumi\/play\/(ss\d+)/i);
        if (ss) {
          return {
            fingerprint: `bilibili.com::${ss[1]}`,
            label: domTitle.title || ss[1],
            shortId: ss[1],
            year: '',
            titleKey,
            strategy: 'bilibili_ss',
          };
        }
      }

      // 3. YouTube 播放列表或单视频
      if (host.endsWith('youtube.com')) {
        const listId = u.searchParams.get('list');
        if (listId) {
          return {
            fingerprint: `youtube.com::list=${listId}`,
            label: domTitle.title || formatShortId(listId),
            shortId: formatShortId(listId),
            year: '',
            titleKey: '',
            strategy: 'youtube_list',
          };
        }
        const vid = u.searchParams.get('v');
        if (vid) {
          return {
            fingerprint: `youtube.com::v=${vid}`,
            label: domTitle.title || vid,
            shortId: vid,
            year: '',
            titleKey: '',
            strategy: 'youtube_v',
          };
        }
      }
    } catch {}

    // 4. 通用规则：如果页面标题/h1明确含集数（如“凡人修仙传 第12集”），用 域名+清洗剧名
    if (domTitle.title && domTitle.hasEpisodeMarker) {
      const titleKey = `${host}::title:${domTitle.title}`;
      return {
        fingerprint: titleKey,
        label: domTitle.title,
        shortId: domTitle.title,
        year: '',
        titleKey,
        strategy: 'title_match',
      };
    }

    // 5. 兜底：URL 去集数归一化指纹（保证任意页面都能产出唯一可保存的指纹）
    const normUrl = normalizeShowUrlPath(urlStr);
    const shortId = formatShortId(normUrl.replace(`${host}`, '') || '/');
    return {
      fingerprint: `url::${normUrl}`,
      label: domTitle.title || shortId,
      shortId,
      year: '',
      titleKey: '',
      strategy: 'url_fallback',
    };
  }

  function findAliasSeriesMatch(store, cleanHost, seriesInfo) {
    if (!cleanHost || !seriesInfo || !store || !store.series) return null;
    const targetTitle = (seriesInfo.label || '').trim();
    const targetTitleKey = (seriesInfo.titleKey || '').trim();
    if (!targetTitleKey && !targetTitle) return null;

    // 直接命中 titleKey 形式的存储记录
    if (targetTitleKey && store.series[targetTitleKey]) {
      const cand = store.series[targetTitleKey];
      if (!seriesInfo.year || !cand.year || cand.year === seriesInfo.year) {
        return { key: targetTitleKey, rule: cand };
      }
    }

    // 在同域名已保存记录中按相同剧名（含季名）与兼容年份查找（如 /library/history 与 /player/av_... 双向互通）
    if (!targetTitle) return null;
    let best = null;
    for (const [entryFp, rule] of Object.entries(store.series)) {
      if (!rule || typeof rule !== 'object') continue;
      if (normalizeHostname(rule.hostname) !== cleanHost) continue;
      if ((rule.label || '').trim() !== targetTitle) continue;
      if (seriesInfo.year && rule.year && rule.year !== seriesInfo.year) continue;

      if (!best || (rule.updatedAt || 0) > (best.rule.updatedAt || 0)) {
        best = { key: entryFp, rule };
      }
    }
    return best;
  }

  function resolveEffectiveProfile(store, hostname, seriesInfo) {
    const cleanHost = normalizeHostname(hostname);
    const siteConfig =
      cleanHost && store.sites && store.sites[cleanHost]
        ? sanitizeSiteConfig(store.sites[cleanHost], store.globalSite)
        : store.globalSite;

    const fp = seriesInfo && seriesInfo.fingerprint ? seriesInfo.fingerprint : '';
    let effectiveFingerprint = fp;
    let savedSeries = fp && store.series && store.series[fp] ? store.series[fp] : null;
    let matchedByAlias = false;

    if (!savedSeries && seriesInfo) {
      const alias = findAliasSeriesMatch(store, cleanHost, seriesInfo);
      if (alias) {
        effectiveFingerprint = alias.key;
        savedSeries = alias.rule;
        matchedByAlias = true;
      }
    }

    let matchMode = 'new'; // 'series' | 'site_fallback' | 'new'
    let playbackRule = { ...DEFAULT_SERIES_RULE };

    if (savedSeries) {
      matchMode = 'series';
      playbackRule = sanitizeSeriesRule(savedSeries, DEFAULT_SERIES_RULE);
    } else if (siteConfig.fallbackEnabled) {
      matchMode = 'site_fallback';
      playbackRule = {
        ...DEFAULT_SERIES_RULE,
        enabled: true,
        autoSkipIntro: siteConfig.fallbackAutoSkipIntro,
        introSeconds: siteConfig.fallbackIntroSeconds,
        autoSkipOutro: siteConfig.fallbackAutoSkipOutro,
        outroSeconds: siteConfig.fallbackOutroSeconds,
        autoNextEpisode: siteConfig.fallbackAutoNextEpisode,
      };
    }

    return {
      masterEnabled: store.masterEnabled,
      hasSiteOverride: Boolean(cleanHost && store.sites && store.sites[cleanHost]),
      hostname: cleanHost,
      fingerprint: fp,
      effectiveFingerprint,
      matchedByAlias,
      seriesInfo: seriesInfo || { fingerprint: '', label: '', shortId: '', year: '', titleKey: '', strategy: 'none' },
      matchMode,
      siteConfig,
      profile: {
        ...playbackRule,
        checkIntervalMs: siteConfig.checkIntervalMs,
        minDurationSeconds: siteConfig.minDurationSeconds,
        showToast: siteConfig.showToast,
        nextBtnSelector: siteConfig.nextBtnSelector,
        nextBtnTexts: siteConfig.nextBtnTexts,
      },
      effectiveEnabled: Boolean(store.masterEnabled && playbackRule.enabled),
    };
  }

  root.AutoSkipConfig = {
    STORAGE_KEY,
    CODE_VERSION,
    DEFAULT_SERIES_RULE,
    DEFAULT_SITE_CONFIG,
    DEFAULT_STORAGE,
    COMMON_NEXT_SELECTORS,
    COMMON_EPISODE_NEXT_SELECTORS,
    extractRawHostname,
    normalizeHostname,
    formatShortId,
    sanitizeSeriesRule,
    sanitizeSiteConfig,
    isExtensionContextValid,
    isContextInvalidatedError,
    loadStorage,
    saveStorage,
    extractSeriesInfo,
    resolveEffectiveProfile,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
