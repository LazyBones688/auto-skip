(function () {
  'use strict';

  const {
    CODE_VERSION,
    DEFAULT_SERIES_RULE,
    extractRawHostname,
    normalizeHostname,
    sanitizeSeriesRule,
    sanitizeSiteConfig,
    loadStorage,
    saveStorage,
    extractSeriesInfo,
    resolveEffectiveProfile,
  } = globalThis.AutoSkipConfig;

  let activeTab = null;
  let currentHost = '';
  let displayHost = '';
  let currentSeriesInfo = { fingerprint: '', label: '', shortId: '', strategy: 'none' };
  let store = null;
  let activeTabScope = 'series'; // 'series' | 'site'
  let latestVideoStatus = null;
  let versionMismatchDetected = false;

  const els = {
    masterEnabled: document.getElementById('masterEnabled'),
    currentHost: document.getElementById('currentHost'),
    ruleStatusBadge: document.getElementById('ruleStatusBadge'),
    videoMeta: document.getElementById('videoMeta'),
    scopeTabs: document.getElementById('scopeTabs'),
    seriesScopeTab: document.getElementById('seriesScopeTab'),
    siteScopeTab: document.getElementById('siteScopeTab'),
    scopeHint: document.getElementById('scopeHint'),

    seriesForm: document.getElementById('seriesForm'),
    seriesEnabled: document.getElementById('seriesEnabled'),
    autoSkipIntro: document.getElementById('autoSkipIntro'),
    introSeconds: document.getElementById('introSeconds'),
    liveIntroHint: document.getElementById('liveIntroHint'),
    setIntroNowBtn: document.getElementById('setIntroNowBtn'),
    autoSkipOutro: document.getElementById('autoSkipOutro'),
    outroSeconds: document.getElementById('outroSeconds'),
    liveOutroHint: document.getElementById('liveOutroHint'),
    setOutroNowBtn: document.getElementById('setOutroNowBtn'),
    autoNextEpisode: document.getElementById('autoNextEpisode'),

    siteForm: document.getElementById('siteForm'),
    pickNextBtn: document.getElementById('pickNextBtn'),
    nextBtnSelector: document.getElementById('nextBtnSelector'),
    checkIntervalMs: document.getElementById('checkIntervalMs'),
    minDurationSeconds: document.getElementById('minDurationSeconds'),
    showToast: document.getElementById('showToast'),
    nextBtnTexts: document.getElementById('nextBtnTexts'),
    fallbackEnabled: document.getElementById('fallbackEnabled'),
    fallbackTimesRow: document.getElementById('fallbackTimesRow'),
    fallbackIntroSeconds: document.getElementById('fallbackIntroSeconds'),
    fallbackOutroSeconds: document.getElementById('fallbackOutroSeconds'),

    manualSkipIntroBtn: document.getElementById('manualSkipIntroBtn'),
    manualNextBtn: document.getElementById('manualNextBtn'),
    toggleSeriesListBtn: document.getElementById('toggleSeriesListBtn'),
    seriesCount: document.getElementById('seriesCount'),
    seriesDrawer: document.getElementById('seriesDrawer'),
    seriesList: document.getElementById('seriesList'),
    clearAllSeriesBtn: document.getElementById('clearAllSeriesBtn'),
    saveStatus: document.getElementById('saveStatus'),
  };

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function setSaveHint(text) {
    els.saveStatus.textContent = text;
    clearTimeout(setSaveHint._timer);
    setSaveHint._timer = setTimeout(() => {
      els.saveStatus.textContent = '设置会自动保存';
    }, 1800);
  }

  function getCurrentSiteConfig() {
    if (currentHost && store.sites[currentHost]) {
      return store.sites[currentHost];
    }
    return store.globalSite;
  }

  function renderForm() {
    els.masterEnabled.checked = store.masterEnabled;

    const tabs = els.scopeTabs.querySelectorAll('.scope-tab');
    tabs.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.scope === activeTabScope);
    });

    els.seriesForm.classList.toggle('hidden', activeTabScope !== 'series');
    els.siteForm.classList.toggle('hidden', activeTabScope !== 'site');

    const fp = currentSeriesInfo.fingerprint;
    const effective = resolveEffectiveProfile(store, currentHost, currentSeriesInfo);
    const targetFp = effective.effectiveFingerprint || fp;
    const hasSavedSeries = Boolean(targetFp && store.series[targetFp]);

    els.seriesScopeTab.disabled = !fp;

    // 顶部仅展示当前网站域名，鼠标悬停才显示识别到的剧名/指纹详情
    if (!currentHost || !fp) {
      els.currentHost.textContent = '非网页标签';
      els.currentHost.title = '';
    } else {
      els.currentHost.textContent = displayHost || currentHost;
      const tipParts = [];
      if (displayHost && displayHost !== currentHost) {
        tipParts.push(`共用站点: ${currentHost}`);
      }
      const tipLabel = (hasSavedSeries && store.series[targetFp].label) || currentSeriesInfo.label;
      if (tipLabel) tipParts.push(`剧集: ${tipLabel}`);
      tipParts.push(`指纹: ${targetFp}`);
      els.currentHost.title = tipParts.join('\n');
    }

    // 状态徽章
    const hasVideo = Boolean(latestVideoStatus);
    if (!store.masterEnabled) {
      els.ruleStatusBadge.textContent = '总开关已关';
      els.ruleStatusBadge.className = 'badge';
    } else if (!hasVideo && effective.matchMode === 'new') {
      els.ruleStatusBadge.textContent = '无视频';
      els.ruleStatusBadge.className = 'badge';
    } else if (effective.matchMode === 'series') {
      if (effective.effectiveEnabled) {
        els.ruleStatusBadge.innerHTML =
          '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg><span>已配置</span>';
        els.ruleStatusBadge.className = 'badge ok';
      } else {
        els.ruleStatusBadge.textContent = '本剧已暂停';
        els.ruleStatusBadge.className = 'badge';
      }
    } else if (effective.matchMode === 'site_fallback') {
      els.ruleStatusBadge.textContent = '兜底规则';
      els.ruleStatusBadge.className = 'badge warn';
    } else {
      els.ruleStatusBadge.textContent = '新剧·不跳过';
      els.ruleStatusBadge.className = 'badge';
    }

    if (activeTabScope === 'series') {
      if (versionMismatchDetected) {
        els.scopeHint.textContent =
          '扩展代码已更新但未重载：请先到 chrome://extensions/ 点击刷新(↻)，再刷新本网页';
      } else if (!fp) {
        els.scopeHint.textContent = '当前页面不支持视频指纹识别';
      } else if (!hasVideo) {
        els.scopeHint.textContent = '未检测到视频播放器，开启按钮已禁用';
      } else if (hasSavedSeries) {
        els.scopeHint.textContent = '已匹配历史剧集指纹，以下配置仅对该剧生效';
      } else if (effective.matchMode === 'site_fallback') {
        els.scopeHint.textContent = '新剧暂未单独保存（当前正使用兜底规则，修改后将存为本剧独立配置）';
      } else {
        els.scopeHint.textContent = '新剧默认不自动跳过；调整秒数或点“设为当前”后将自动记住该剧';
      }
    } else {
      els.scopeHint.textContent = currentHost
        ? `当前正在编辑 ${currentHost} 的通用按钮与兜底规则`
        : '当前正在编辑默认通用设置';
    }

    // 渲染剧集表单（未检测到视频时禁用本剧开启开关与跳过参数，避免误开启）
    const siteCfg = getCurrentSiteConfig();
    const seriesRule = hasSavedSeries
      ? store.series[targetFp]
      : {
          ...DEFAULT_SERIES_RULE,
          enabled: false,
          introSeconds: siteCfg.fallbackIntroSeconds,
          outroSeconds: siteCfg.fallbackOutroSeconds,
        };

    els.seriesEnabled.checked = hasVideo ? seriesRule.enabled : hasSavedSeries && seriesRule.enabled;
    els.seriesEnabled.disabled = !hasVideo || !fp;
    els.autoSkipIntro.checked = seriesRule.autoSkipIntro;
    els.autoSkipIntro.disabled = !hasVideo || !fp;
    if (document.activeElement !== els.introSeconds) {
      els.introSeconds.value = seriesRule.introSeconds;
    }
    els.introSeconds.disabled = !hasVideo || !fp;
    els.autoSkipOutro.checked = seriesRule.autoSkipOutro;
    els.autoSkipOutro.disabled = !hasVideo || !fp;
    if (document.activeElement !== els.outroSeconds) {
      els.outroSeconds.value = seriesRule.outroSeconds;
    }
    els.outroSeconds.disabled = !hasVideo || !fp;
    els.autoNextEpisode.checked = seriesRule.autoNextEpisode;
    els.autoNextEpisode.disabled = !hasVideo || !fp;
    els.manualSkipIntroBtn.disabled = !hasVideo;
    els.manualNextBtn.disabled = !hasVideo;

    // 渲染网站表单
    if (document.activeElement !== els.nextBtnSelector) {
      els.nextBtnSelector.value = siteCfg.nextBtnSelector || '';
    }
    els.checkIntervalMs.value = String(siteCfg.checkIntervalMs);
    if (document.activeElement !== els.minDurationSeconds) {
      els.minDurationSeconds.value = siteCfg.minDurationSeconds;
    }
    els.showToast.checked = siteCfg.showToast;
    if (document.activeElement !== els.nextBtnTexts) {
      els.nextBtnTexts.value = siteCfg.nextBtnTexts || '';
    }
    els.fallbackEnabled.checked = siteCfg.fallbackEnabled;
    els.fallbackTimesRow.classList.toggle('hidden', !siteCfg.fallbackEnabled);
    if (document.activeElement !== els.fallbackIntroSeconds) {
      els.fallbackIntroSeconds.value = siteCfg.fallbackIntroSeconds;
    }
    if (document.activeElement !== els.fallbackOutroSeconds) {
      els.fallbackOutroSeconds.value = siteCfg.fallbackOutroSeconds;
    }

    renderSeriesDrawer();
  }

  function formatDateTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
      return '';
    }
  }

  let seriesTooltipEl = null;

  function ensureSeriesTooltip() {
    if (seriesTooltipEl) return seriesTooltipEl;
    seriesTooltipEl = document.createElement('div');
    seriesTooltipEl.id = 'seriesTooltip';
    seriesTooltipEl.className = 'series-tooltip';
    document.body.appendChild(seriesTooltipEl);
    return seriesTooltipEl;
  }

  function hideSeriesTooltip() {
    if (seriesTooltipEl) {
      seriesTooltipEl.style.opacity = '0';
      seriesTooltipEl.style.display = 'none';
    }
  }

  function showSeriesTooltip(anchorEl, fp, cfg) {
    const tip = ensureSeriesTooltip();
    tip.innerHTML = '';

    const titleEl = document.createElement('div');
    titleEl.className = 'series-tooltip-title';
    const hostTag = cfg.hostname ? `[${cfg.hostname}] ` : '';
    titleEl.textContent = `${hostTag}${cfg.label || '未识别剧名'}`;

    const metaEl = document.createElement('div');
    metaEl.className = 'series-tooltip-meta';
    const parts = [
      cfg.enabled ? '已开启' : '已暂停',
      cfg.autoSkipIntro ? `片头 ${cfg.introSeconds}s` : '片头关',
      cfg.autoSkipOutro ? `片尾提前 ${cfg.outroSeconds}s` : '片尾关',
      cfg.autoNextEpisode ? '自动下一集' : '不自动切集',
    ];
    metaEl.textContent = parts.join(' · ');

    const fpEl = document.createElement('div');
    fpEl.className = 'series-tooltip-fp';
    const timeStr = cfg.updatedAt ? ` · 更新于 ${formatDateTime(cfg.updatedAt)}` : '';
    fpEl.textContent = `指纹: ${fp}${timeStr}`;

    tip.appendChild(titleEl);
    tip.appendChild(metaEl);
    tip.appendChild(fpEl);

    tip.style.visibility = 'hidden';
    tip.style.display = 'block';
    tip.style.opacity = '0';

    const anchorRect = anchorEl.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || 376;

    const left = Math.max(10, Math.min(vw - tipRect.width - 10, anchorRect.left));
    let top = anchorRect.top - tipRect.height - 8;
    if (top < 8) {
      top = anchorRect.bottom + 8;
    }

    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    tip.style.visibility = 'visible';
    tip.style.opacity = '1';
  }

  function renderSeriesDrawer() {
    hideSeriesTooltip();
    const entries = Object.entries(store.series || {}).sort(
      (a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)
    );
    els.seriesCount.textContent = String(entries.length);
    els.clearAllSeriesBtn.classList.toggle('hidden', entries.length === 0);

    if (entries.length === 0) {
      els.seriesList.innerHTML =
        '<div style="color:#64748b;font-size:12px;padding:4px 0;">暂无已保存的剧集指纹配置</div>';
      return;
    }

    els.seriesList.innerHTML = '';
    for (const [fp, cfg] of entries) {
      const item = document.createElement('div');
      item.className = 'site-item';
      const displayName = cfg.label || fp;
      const hostPrefix = cfg.hostname ? `[${cfg.hostname}] ` : '';

      const left = document.createElement('span');
      left.className = 'site-item-host';
      left.textContent = `${hostPrefix}${displayName}`;

      const right = document.createElement('div');
      right.style.cssText = 'display:flex;align-items:center;gap:6px;flex-shrink:0;';

      const meta = document.createElement('span');
      meta.className = 'site-item-meta';
      meta.textContent = `${cfg.enabled ? '开' : '关'} · 头${cfg.introSeconds}s/尾${cfg.outroSeconds}s`;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mini-btn danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        hideSeriesTooltip();
        delete store.series[fp];
        store = await saveStorage(store);
        renderForm();
        notifyActiveTabConfigUpdated();
        setSaveHint('已删除该剧集配置');
      });

      item.addEventListener('mouseenter', () => showSeriesTooltip(item, fp, cfg));
      item.addEventListener('mouseleave', hideSeriesTooltip);

      right.appendChild(meta);
      right.appendChild(delBtn);
      item.appendChild(left);
      item.appendChild(right);
      els.seriesList.appendChild(item);
    }
  }

  async function saveSeriesFromForm(forceEnable = false) {
    const fp = currentSeriesInfo.fingerprint;
    if (!fp || !latestVideoStatus) return;

    const effective = resolveEffectiveProfile(store, currentHost, currentSeriesInfo);
    const hasStrongId =
      currentSeriesInfo.strategy === 'kanju8_av' ||
      currentSeriesInfo.strategy === 'kanju8_dom_av' ||
      currentSeriesInfo.strategy === 'bilibili_bv' ||
      currentSeriesInfo.strategy === 'bilibili_ss';
    let targetFp = effective.effectiveFingerprint || fp;
    // 若通过别名匹配到的是旧的弱指纹（如 url::kanju.ai/），且当前页已有精确剧集 ID，则自动升级为精确指纹
    if (
      hasStrongId &&
      targetFp &&
      targetFp !== fp &&
      targetFp.startsWith('url::') &&
      store.series[targetFp]
    ) {
      store.series[fp] = store.series[targetFp];
      delete store.series[targetFp];
      targetFp = fp;
    }
    const prev = store.series[targetFp];
    const shouldEnable = forceEnable ? true : els.seriesEnabled.checked;
    if (shouldEnable) {
      els.seriesEnabled.checked = true;
    }

    const bestLabel =
      (currentSeriesInfo.label && currentSeriesInfo.label !== currentSeriesInfo.shortId
        ? currentSeriesInfo.label
        : '') ||
      (prev && prev.label) ||
      currentSeriesInfo.label ||
      currentSeriesInfo.shortId;

    store.series[targetFp] = sanitizeSeriesRule(
      {
        enabled: shouldEnable,
        autoSkipIntro: els.autoSkipIntro.checked,
        introSeconds: els.introSeconds.value,
        autoSkipOutro: els.autoSkipOutro.checked,
        outroSeconds: els.outroSeconds.value,
        autoNextEpisode: els.autoNextEpisode.checked,
        label: bestLabel,
        year: currentSeriesInfo.year || (prev && prev.year) || '',
        hostname: currentHost,
        updatedAt: Date.now(),
      },
      prev || DEFAULT_SERIES_RULE
    );

    store = await saveStorage(store);
    renderForm();
    notifyActiveTabConfigUpdated();
    setSaveHint('已保存本剧集配置');
  }

  async function saveSiteFromForm() {
    const base = getCurrentSiteConfig();
    const updatedSite = sanitizeSiteConfig(
      {
        nextBtnSelector: els.nextBtnSelector.value,
        checkIntervalMs: els.checkIntervalMs.value,
        minDurationSeconds: els.minDurationSeconds.value,
        showToast: els.showToast.checked,
        nextBtnTexts: els.nextBtnTexts.value,
        fallbackEnabled: els.fallbackEnabled.checked,
        fallbackIntroSeconds: els.fallbackIntroSeconds.value,
        fallbackOutroSeconds: els.fallbackOutroSeconds.value,
      },
      base
    );

    if (currentHost) {
      store.sites[currentHost] = updatedSite;
    } else {
      store.globalSite = updatedSite;
    }

    store = await saveStorage(store);
    renderForm();
    notifyActiveTabConfigUpdated();
    setSaveHint('已保存通用配置');
  }

  async function notifyActiveTabConfigUpdated() {
    if (!activeTab || !activeTab.id) return;
    chrome.tabs.sendMessage(activeTab.id, { type: 'CONFIG_UPDATED' }).catch(() => {});
  }

  function setCaptureButtonLabel(btn, text) {
    const label = btn.querySelector('.btn-label');
    if (label) {
      label.textContent = text;
    } else {
      btn.textContent = text;
    }
  }

  function updateLiveTimeControls(status) {
    const hadVideo = Boolean(latestVideoStatus);
    latestVideoStatus = status && status.hasVideo ? status : null;
    const hasVideoNow = Boolean(latestVideoStatus);

    if (!latestVideoStatus || !Number.isFinite(latestVideoStatus.duration) || latestVideoStatus.duration <= 0) {
      els.liveIntroHint.textContent = '当前播放: --';
      els.liveOutroHint.textContent = '当前距结尾: --';
      setCaptureButtonLabel(els.setIntroNowBtn, '设为当前位置');
      setCaptureButtonLabel(els.setOutroNowBtn, '设为当前位置');
      els.setIntroNowBtn.disabled = true;
      els.setOutroNowBtn.disabled = true;
      if (hadVideo !== hasVideoNow) {
        renderForm();
      }
      return;
    }

    const curSec = Math.max(0, Math.floor(latestVideoStatus.currentTime));
    const remSec = Math.max(0, Math.round(latestVideoStatus.duration - latestVideoStatus.currentTime));

    els.liveIntroHint.textContent = `当前播放: ${curSec}s (${formatTime(latestVideoStatus.currentTime)})`;
    els.liveOutroHint.textContent = `当前距结尾: ${remSec}s (${formatTime(remSec)})`;
    setCaptureButtonLabel(els.setIntroNowBtn, `设为 ${curSec}s`);
    setCaptureButtonLabel(els.setOutroNowBtn, `设为剩 ${remSec}s`);
    els.setIntroNowBtn.disabled = false;
    els.setOutroNowBtn.disabled = false;
    if (hadVideo !== hasVideoNow) {
      renderForm();
    }
  }

  async function refreshVideoStatus() {
    if (!activeTab || !activeTab.id || !currentHost) {
      els.videoMeta.textContent = '当前页面不支持视频检测';
      updateLiveTimeControls(null);
      return;
    }

    try {
      const res = await chrome.tabs.sendMessage(activeTab.id, { type: 'GET_PLAYER_STATUS' });
      if (res) {
        const nextMismatch = res.codeVersion !== CODE_VERSION;
        if (nextMismatch !== versionMismatchDetected) {
          versionMismatchDetected = nextMismatch;
          renderForm();
        }
      }
      if (res && res.seriesInfo && res.seriesInfo.fingerprint) {
        const fp = res.seriesInfo.fingerprint;
        const changedFp = fp !== currentSeriesInfo.fingerprint;
        const changedLabel = res.seriesInfo.label !== currentSeriesInfo.label;
        currentSeriesInfo = res.seriesInfo;
        const effective = resolveEffectiveProfile(store, currentHost, currentSeriesInfo);
        let targetFp = effective.effectiveFingerprint || fp;
        let updatedMeta = false;
        const hasStrongId =
          res.seriesInfo.strategy === 'kanju8_av' ||
          res.seriesInfo.strategy === 'kanju8_dom_av' ||
          res.seriesInfo.strategy === 'bilibili_bv' ||
          res.seriesInfo.strategy === 'bilibili_ss';

        // 若匹配到旧的弱指纹（如 url::kanju.ai/），且当前已拿到精确 ID，自动将其迁移升级到精确 ID
        if (
          hasStrongId &&
          targetFp &&
          targetFp !== fp &&
          targetFp.startsWith('url::') &&
          store.series[targetFp]
        ) {
          store.series[fp] = store.series[targetFp];
          delete store.series[targetFp];
          targetFp = fp;
          updatedMeta = true;
        }

        // 若之前保存的记录还没有完整剧名或年份，且现在获取到了真实剧名，顺带补全保存
        if (store.series[targetFp]) {
          if (
            res.seriesInfo.label &&
            res.seriesInfo.label !== res.seriesInfo.shortId &&
            store.series[targetFp].label !== res.seriesInfo.label
          ) {
            store.series[targetFp].label = res.seriesInfo.label;
            updatedMeta = true;
          }
          if (res.seriesInfo.year && !store.series[targetFp].year) {
            store.series[targetFp].year = res.seriesInfo.year;
            updatedMeta = true;
          }
        }
        if (updatedMeta) {
          saveStorage(store).then(() => renderForm()).catch(() => {});
        }
        if (changedFp || changedLabel) {
          renderForm();
        }
      }

      if (res && res.hasVideo) {
        const ep = res.episodeTitle ? `${res.episodeTitle} · ` : '';
        const stateTag = res.paused ? ' · 已暂停' : ' · 播放中';
        const frameTag = res.isTopFrame === false ? ' (iframe内)' : '';
        els.videoMeta.textContent = `${ep}${formatTime(res.currentTime)} / ${formatTime(res.duration)}${stateTag}${frameTag}`;
        updateLiveTimeControls(res);
      } else {
        els.videoMeta.textContent = '当前页面未检测到 <video> 播放器';
        updateLiveTimeControls(null);
      }
    } catch {
      els.videoMeta.textContent = '如刚安装插件，请刷新一次视频网页';
      updateLiveTimeControls(null);
    }
  }

  async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tab || null;
    const isHttp = activeTab && /^https?:/i.test(activeTab.url || '');
    displayHost = isHttp ? extractRawHostname(activeTab.url) : '';
    currentHost = isHttp ? normalizeHostname(activeTab.url) : '';

    if (activeTab && /^https?:/i.test(activeTab.url || '')) {
      currentSeriesInfo = extractSeriesInfo(activeTab.url, null);
    }

    store = await loadStorage();
    activeTabScope = currentSeriesInfo.fingerprint ? 'series' : 'site';

    renderForm();
    refreshVideoStatus();
    setInterval(refreshVideoStatus, 500);

    // Tab 切换
    els.scopeTabs.querySelectorAll('.scope-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        activeTabScope = btn.dataset.scope;
        renderForm();
      });
    });

    // 全局总开关
    els.masterEnabled.addEventListener('change', async () => {
      store.masterEnabled = els.masterEnabled.checked;
      store = await saveStorage(store);
      renderForm();
      notifyActiveTabConfigUpdated();
      setSaveHint(store.masterEnabled ? '插件总开关已开启' : '插件总开关已关闭');
    });

    // 剧集配置项：在尚未保存的新剧上修改秒数/选项时，自动启用并记住该指纹
    els.seriesEnabled.addEventListener('change', () => saveSeriesFromForm(false));
    els.autoSkipIntro.addEventListener('change', () => saveSeriesFromForm(false));
    els.autoSkipOutro.addEventListener('change', () => saveSeriesFromForm(false));
    els.autoNextEpisode.addEventListener('change', () => saveSeriesFromForm(false));

    const autoEnableOnEdit = () => {
      const effective = resolveEffectiveProfile(store, currentHost, currentSeriesInfo);
      const targetFp = effective.effectiveFingerprint || currentSeriesInfo.fingerprint;
      const isNew = !targetFp || !store.series[targetFp];
      saveSeriesFromForm(isNew);
    };
    els.introSeconds.addEventListener('change', autoEnableOnEdit);
    els.outroSeconds.addEventListener('change', autoEnableOnEdit);

    let seriesInputTimer = null;
    [els.introSeconds, els.outroSeconds].forEach((inp) => {
      inp.addEventListener('input', () => {
        clearTimeout(seriesInputTimer);
        seriesInputTimer = setTimeout(autoEnableOnEdit, 280);
      });
    });

    // 一键将当前播放位置设为片头 / 片尾秒数（同时自动启用并保存当前剧集）
    async function fetchLatestStatus() {
      if (!activeTab || !activeTab.id) return latestVideoStatus;
      try {
        const res = await chrome.tabs.sendMessage(activeTab.id, { type: 'GET_PLAYER_STATUS' });
        if (res && res.hasVideo) {
          updateLiveTimeControls(res);
          return res;
        }
      } catch {}
      return latestVideoStatus;
    }

    els.setIntroNowBtn.addEventListener('click', async () => {
      const status = await fetchLatestStatus();
      if (!status || !Number.isFinite(status.currentTime)) return;
      const curSec = Math.max(0, Math.floor(status.currentTime));
      els.introSeconds.value = String(curSec);
      els.autoSkipIntro.checked = true;
      await saveSeriesFromForm(true);
      setSaveHint(`已保存本剧片头 ${curSec}s`);
    });

    els.setOutroNowBtn.addEventListener('click', async () => {
      const status = await fetchLatestStatus();
      if (!status || !Number.isFinite(status.duration) || status.duration <= 0) return;
      const remSec = Math.max(0, Math.round(status.duration - status.currentTime));
      els.outroSeconds.value = String(remSec);
      els.autoSkipOutro.checked = true;
      await saveSeriesFromForm(true);
      setSaveHint(`已保存本剧片尾提前 ${remSec}s`);
    });

    // 通用配置项
    const siteChangeControls = [
      els.nextBtnSelector,
      els.checkIntervalMs,
      els.minDurationSeconds,
      els.showToast,
      els.nextBtnTexts,
      els.fallbackEnabled,
      els.fallbackIntroSeconds,
      els.fallbackOutroSeconds,
    ];
    siteChangeControls.forEach((ctrl) => ctrl.addEventListener('change', saveSiteFromForm));

    let siteInputTimer = null;
    [
      els.nextBtnSelector,
      els.minDurationSeconds,
      els.nextBtnTexts,
      els.fallbackIntroSeconds,
      els.fallbackOutroSeconds,
    ].forEach((inp) => {
      inp.addEventListener('input', () => {
        clearTimeout(siteInputTimer);
        siteInputTimer = setTimeout(saveSiteFromForm, 280);
      });
    });

    // 点选“下一集”按钮
    els.pickNextBtn.addEventListener('click', async () => {
      if (!activeTab || !activeTab.id) return;
      try {
        await chrome.tabs.sendMessage(activeTab.id, { type: 'START_PICKER' });
        window.close();
      } catch {
        setSaveHint('请先刷新当前视频页面后再点选');
      }
    });

    // 手动跳过片头 / 下一集
    els.manualSkipIntroBtn.addEventListener('click', async () => {
      if (!activeTab || !activeTab.id) return;
      try {
        const res = await chrome.tabs.sendMessage(activeTab.id, { type: 'MANUAL_SKIP_INTRO' });
        setSaveHint(res && res.ok ? '已触发跳过片头' : '当前无法跳过（视频未就绪或时长不足）');
      } catch {
        setSaveHint('请先刷新视频页面');
      }
    });

    els.manualNextBtn.addEventListener('click', async () => {
      if (!activeTab || !activeTab.id) return;
      try {
        const res = await chrome.tabs.sendMessage(activeTab.id, { type: 'MANUAL_NEXT_EPISODE' });
        setSaveHint(res && res.ok ? '已触发下一集' : '未找到下一集按钮');
      } catch {
        setSaveHint('请先刷新视频页面');
      }
    });

    // 已存剧集列表开关 & 清空
    els.seriesList.addEventListener('scroll', hideSeriesTooltip);
    els.toggleSeriesListBtn.addEventListener('click', () => {
      hideSeriesTooltip();
      els.seriesDrawer.classList.toggle('hidden');
    });

    els.clearAllSeriesBtn.addEventListener('click', async () => {
      store.series = {};
      store = await saveStorage(store);
      renderForm();
      notifyActiveTabConfigUpdated();
      setSaveHint('已清空所有保存的剧集配置');
    });
  }

  init();
})();
