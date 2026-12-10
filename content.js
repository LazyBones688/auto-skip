(function () {
  'use strict';

  const {
    STORAGE_KEY,
    CODE_VERSION,
    DEFAULT_SITE_CONFIG,
    COMMON_NEXT_SELECTORS,
    COMMON_EPISODE_NEXT_SELECTORS,
    normalizeHostname,
    isExtensionContextValid,
    isContextInvalidatedError,
    loadStorage,
    extractSeriesInfo,
    resolveEffectiveProfile,
  } = globalThis.AutoSkipConfig;

  const isTopFrame = window === window.top;

  let currentHostname = isTopFrame
    ? normalizeHostname(location.href)
    : normalizeHostname(document.referrer || location.href);
  let lastCheckedHref = location.href;
  let lastSeriesSignature = '';

  const PRE_OUTRO_WARN_SECONDS = 10;
  const GRACE_OUTRO_SECONDS = 5;

  let effectiveState = null;
  let timerId = null;
  let countdownTimerId = null;
  let contextDestroyed = false;
  let introState = { key: '', attempts: 0, confirmed: false, lastAttemptAt: 0, toasted: false };
  let outroWarnState = { key: '', sawPreCountdown: false, graceStartedAt: 0, graceDurationMs: 5000 };
  let triggeredNextKey = '';
  let cancelledOutroKey = '';
  let lastNextClickAt = 0;
  let lastSkippedActionAt = 0;
  let lastUserSeekAt = 0;
  let lastObservedPlaybackTime = -1;
  const boundVideos = new WeakSet();

  function cleanupInvalidatedContext() {
    if (contextDestroyed) return;
    contextDestroyed = true;
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
    if (countdownTimerId) {
      clearInterval(countdownTimerId);
      countdownTimerId = null;
    }
    effectiveState = null;
    try {
      hideOutroCountdownBar();
    } catch {}
    try {
      stopPicker();
    } catch {}
    try {
      chrome.storage?.onChanged?.removeListener?.(onStorageChanged);
    } catch {}
    try {
      chrome.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    } catch {}
  }

  function ensureContextActive() {
    if (contextDestroyed || !isExtensionContextValid()) {
      cleanupInvalidatedContext();
      return false;
    }
    return true;
  }

  async function safeSendMessage(message) {
    if (!ensureContextActive()) return null;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      if (isContextInvalidatedError(err) || !isExtensionContextValid()) {
        cleanupInvalidatedContext();
      }
      return null;
    }
  }

  // ================= 工具函数 =================
  function collectVideos(root = document, results = []) {
    try {
      const videos = root.querySelectorAll('video');
      for (const v of videos) results.push(v);

      const allEls = root.querySelectorAll('*');
      for (const el of allEls) {
        if (el.shadowRoot) {
          collectVideos(el.shadowRoot, results);
        }
      }
    } catch {}
    return results;
  }

  function findMainVideo() {
    const videos = collectVideos(document);
    if (videos.length === 0) return null;

    let bestVideo = null;
    let bestScore = -1;

    for (const video of videos) {
      const rect = video.getBoundingClientRect();
      const area = rect.width * rect.height;
      const hasMetadata = Number.isFinite(video.duration) && video.duration > 0;
      const isVisible = rect.width >= 100 && rect.height >= 60;

      if (!isVisible && !hasMetadata) continue;

      let score = area;
      if (video.closest('.keepalive-route-node.active')) score += 10_000_000;
      if (!video.paused) score += 5_000_000;
      if (hasMetadata) score += 1_000_000;
      if (video.duration >= 60) score += 500_000;

      if (score > bestScore) {
        bestScore = score;
        bestVideo = video;
      }
    }

    return bestVideo;
  }

  function bindVideoEvents(video) {
    if (!video || boundVideos.has(video)) return;
    boundVideos.add(video);

    video.addEventListener('loadedmetadata', () => {
      if (!ensureContextActive()) return;
      introState = { key: '', attempts: 0, confirmed: false, lastAttemptAt: 0, toasted: false };
      outroWarnState = { key: '', sawPreCountdown: false, graceStartedAt: 0, graceDurationMs: 5000 };
      triggeredNextKey = '';
      cancelledOutroKey = '';
      lastUserSeekAt = 0;
      lastObservedPlaybackTime = -1;
      hideOutroCountdownBar();
      // SPA 切集后重新抓取最新剧集标题/指纹
      refreshConfig();
    });

    const onUserSeek = () => {
      if (!ensureContextActive()) return;
      // 忽略脚本自身跳转（1.5 秒内）引发的 seeking 事件
      if (Date.now() - lastSkippedActionAt < 1500) return;
      lastUserSeekAt = Date.now();
      outroWarnState.sawPreCountdown = false;
      outroWarnState.graceStartedAt = 0;
      hideOutroCountdownBar();
    };
    video.addEventListener('seeking', onUserSeek);
    video.addEventListener('seeked', () => {
      if (!ensureContextActive()) return;
      onUserSeek();
      checkPlayback();
    });

    video.addEventListener('playing', () => {
      if (ensureContextActive()) checkPlayback();
    });
    video.addEventListener('canplay', () => {
      if (ensureContextActive()) checkPlayback();
    });
  }

  function getActiveEpisodeHint() {
    const candidates = [
      '.keepalive-route-node.active .movie-episode-quick-rail .movie-episode-quick-tab.movie-button-primary',
      '.movie-episode-quick-rail .movie-episode-quick-tab.movie-button-primary',
      '[aria-current="page"]',
      '[aria-current="true"]',
    ];
    for (const sel of candidates) {
      try {
        const el = document.querySelector(sel);
        if (el) {
          return (el.getAttribute('title') || el.textContent || '').trim().slice(0, 24);
        }
      } catch {}
    }
    return '';
  }

  function getVideoKey(video) {
    const src = video.currentSrc || video.src || '';
    const dur = Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
    const fp = effectiveState?.effectiveFingerprint || effectiveState?.fingerprint || '';
    return `${fp}::${location.href}::${getActiveEpisodeHint()}::${src}::${dur}`;
  }

  function isPlayerControlAvailable(el) {
    if (!el) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none';
  }

  function isElementClickable(el) {
    if (!isPlayerControlAvailable(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    return true;
  }

  function getOverlayHost(video) {
    const fsEl = document.fullscreenElement;
    if (fsEl && fsEl !== video) return fsEl;
    return document.body || document.documentElement;
  }

  function positionOverlayInVideo(el, video, corner = 'bottom-right') {
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 720;

    let rightPx = 20;
    let topPx = 20;
    let bottomPx = 64;

    if (video) {
      let rect = video.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 90) {
        const playerBox = video.closest(
          '.art-video-player, .bpx-player-video-area, .html5-video-player, .dplayer, .xgplayer'
        );
        if (playerBox) rect = playerBox.getBoundingClientRect();
      }
      const visibleInViewport =
        rect.width >= 160 &&
        rect.height >= 90 &&
        rect.bottom > 80 &&
        rect.top < vh - 40 &&
        rect.right > 160 &&
        rect.left < vw - 40;

      if (visibleInViewport) {
        const clampedRight = Math.min(vw - 8, Math.max(160, rect.right));
        const clampedTop = Math.max(8, rect.top);
        const clampedBottom = Math.min(vh - 8, Math.max(80, rect.bottom));

        rightPx = Math.max(14, vw - clampedRight + 16);
        topPx = clampedTop + 16;
        const bottomInset = rect.height >= 220 ? 56 : 16;
        bottomPx = Math.max(14, vh - clampedBottom + bottomInset);
      }
    }

    el.style.right = `${Math.round(rightPx)}px`;
    if (corner === 'top-right') {
      el.style.top = `${Math.round(topPx)}px`;
      el.style.bottom = 'auto';
    } else {
      el.style.bottom = `${Math.round(bottomPx)}px`;
      el.style.top = 'auto';
    }
  }

  function showPageToast(message) {
    if (!effectiveState?.profile?.showToast) return;

    const video = findMainVideo();
    let toast = document.getElementById('autoskip-ext-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'autoskip-ext-toast';
      toast.style.cssText = [
        'position:fixed',
        'top:20px',
        'right:20px',
        'z-index:2147483647',
        'background:rgba(15,23,42,0.9)',
        'backdrop-filter:blur(10px)',
        'color:#fff',
        'padding:7px 14px',
        'border-radius:999px',
        'font-size:12.5px',
        'font-weight:500',
        'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
        'box-shadow:0 6px 20px rgba(0,0,0,0.3)',
        'border:1px solid rgba(99,102,241,0.5)',
        'pointer-events:none',
        'transition:opacity 0.25s ease',
        'opacity:0',
      ].join(';');
    }

    const host = getOverlayHost(video);
    if (toast.parentElement !== host) {
      host.appendChild(toast);
    }

    positionOverlayInVideo(toast, video, 'top-right');
    toast.textContent = `AutoSkip: ${message}`;
    toast.style.opacity = '1';
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => {
      toast.style.opacity = '0';
    }, 2600);
  }

  function hideOutroCountdownBar() {
    if (countdownTimerId) {
      clearInterval(countdownTimerId);
      countdownTimerId = null;
    }
    const bar = document.getElementById('autoskip-outro-countdown');
    if (bar) {
      bar.style.display = 'none';
    }
  }

  function executeOutroSkip(video, profile, key) {
    triggeredNextKey = key;
    lastSkippedActionAt = Date.now();
    hideOutroCountdownBar();
    if (profile.autoNextEpisode) {
      triggerNextEpisode(video, profile);
    } else {
      video.currentTime = Math.max(0, video.duration - 0.2);
      showPageToast(`已跳过片尾 (剩余 ${profile.outroSeconds}s)`);
    }
  }

  function showOutroCountdownBar(video, profile, options) {
    const { mode, triggerTime, warnStart, key } = options;
    let bar = document.getElementById('autoskip-outro-countdown');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'autoskip-outro-countdown';
      bar.style.cssText = [
        'position:fixed',
        'bottom:64px',
        'right:20px',
        'z-index:2147483647',
        'display:flex',
        'align-items:center',
        'gap:10px',
        'padding:6px 10px 6px 13px',
        'border-radius:999px',
        'background:rgba(15,23,42,0.9)',
        'backdrop-filter:blur(12px)',
        'border:1px solid rgba(99,102,241,0.5)',
        'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
        'color:#f8fafc',
        'font-size:12.5px',
        'line-height:1.2',
        'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
        'white-space:nowrap',
      ].join(';');

      const dot = document.createElement('span');
      dot.style.cssText =
        'width:7px;height:7px;border-radius:50%;background:#818cf8;display:inline-block;flex-shrink:0;';

      const textSpan = document.createElement('span');
      textSpan.id = 'autoskip-countdown-text';
      textSpan.style.cssText = 'font-variant-numeric:tabular-nums;font-weight:500;';

      const nowBtn = document.createElement('button');
      nowBtn.type = 'button';
      nowBtn.id = 'autoskip-countdown-now';
      nowBtn.textContent = '立即';
      nowBtn.style.cssText = [
        'border:none',
        'border-radius:999px',
        'padding:3px 9px',
        'font-size:11.5px',
        'font-weight:500',
        'cursor:pointer',
        'background:#4f46e5',
        'color:#fff',
      ].join(';');

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.id = 'autoskip-countdown-cancel';
      cancelBtn.textContent = '取消跳过';
      cancelBtn.style.cssText = [
        'border:none',
        'border-radius:999px',
        'padding:3px 9px',
        'font-size:11.5px',
        'cursor:pointer',
        'background:rgba(255,255,255,0.12)',
        'color:#cbd5e1',
      ].join(';');

      bar.appendChild(dot);
      bar.appendChild(textSpan);
      bar.appendChild(nowBtn);
      bar.appendChild(cancelBtn);
    }

    const host = getOverlayHost(video);
    if (bar.parentElement !== host) {
      host.appendChild(bar);
    }

    bar._ctx = { mode, video, profile, triggerTime, warnStart, key };
    bar.style.display = 'flex';

    const nowBtn = bar.querySelector('#autoskip-countdown-now');
    const cancelBtn = bar.querySelector('#autoskip-countdown-cancel');
    nowBtn.onclick = () => {
      const ctx = bar._ctx;
      if (ctx) executeOutroSkip(ctx.video, ctx.profile, ctx.key);
    };
    cancelBtn.onclick = () => {
      const ctx = bar._ctx;
      if (ctx) cancelledOutroKey = ctx.key;
      hideOutroCountdownBar();
    };

    const renderCountdown = () => {
      if (!ensureContextActive()) return;
      const ctx = bar._ctx;
      if (!ctx || !effectiveState?.effectiveEnabled || cancelledOutroKey === ctx.key) {
        hideOutroCountdownBar();
        return;
      }
      const cur = ctx.video.currentTime;
      if (ctx.video.paused || ctx.video.ended) {
        if (ctx.mode === 'grace') {
          outroWarnState.graceStartedAt = 0;
        }
        hideOutroCountdownBar();
        return;
      }

      let remain = 0;
      if (ctx.mode === 'grace') {
        if (cur < ctx.triggerTime - 0.5) {
          outroWarnState.graceStartedAt = 0;
          hideOutroCountdownBar();
          return;
        }
        const leftMs = outroWarnState.graceDurationMs - (Date.now() - outroWarnState.graceStartedAt);
        if (leftMs <= 0) {
          executeOutroSkip(ctx.video, ctx.profile, ctx.key);
          return;
        }
        remain = Math.max(1, Math.ceil(leftMs / 1000));
      } else {
        if (cur < ctx.warnStart - 0.5) {
          outroWarnState.sawPreCountdown = false;
          hideOutroCountdownBar();
          return;
        }
        if (cur >= ctx.triggerTime) {
          // 若是快进突然跨过触发点，切换为 5 秒缓冲倒计时而非立即跳转
          if (cur > ctx.triggerTime + 2.5 || Date.now() - lastUserSeekAt < 1500) {
            outroWarnState.sawPreCountdown = false;
            outroWarnState.graceStartedAt = 0;
            checkPlayback();
            return;
          }
          executeOutroSkip(ctx.video, ctx.profile, ctx.key);
          return;
        }
        remain = Math.max(1, Math.ceil(ctx.triggerTime - cur));
      }

      const actionLabel = ctx.profile.autoNextEpisode ? '后自动下一集' : '后跳过片尾';
      const txtEl = bar.querySelector('#autoskip-countdown-text');
      if (txtEl) {
        txtEl.textContent = `${remain} 秒${actionLabel}`;
      }
      positionOverlayInVideo(bar, ctx.video, 'bottom-right');
    };

    renderCountdown();
    if (!countdownTimerId) {
      countdownTimerId = setInterval(renderCountdown, 250);
    }
  }

  // ================= 通用“下一集”按钮查找 =================
  function findNextButton(profile) {
    if (profile.nextBtnSelector) {
      try {
        const customEls = document.querySelectorAll(profile.nextBtnSelector);
        for (const el of customEls) {
          if (isPlayerControlAvailable(el)) return el;
        }
      } catch {}
    }

    for (const sel of COMMON_NEXT_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (isPlayerControlAvailable(el)) return el;
      } catch {}
    }

    for (const sel of COMMON_EPISODE_NEXT_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (isPlayerControlAvailable(el)) return el;
      } catch {}
    }

    const keywords = String(profile.nextBtnTexts || '')
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (keywords.length > 0) {
      const els = document.querySelectorAll(
        'a, button, [role="button"], [class*="next"], [aria-label], [title]'
      );
      for (const el of els) {
        if (!isElementClickable(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (el.children.length > 4) continue;

        const text = (el.textContent || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        const title = (el.getAttribute('title') || '').trim();

        const matched = keywords.some((kw) => {
          const lowKw = kw.toLowerCase();
          if (aria && aria.toLowerCase().includes(lowKw) && aria.length <= 20) return true;
          if (title && title.toLowerCase().includes(lowKw) && title.length <= 20) return true;
          if (text && text.toLowerCase().includes(lowKw) && text.length <= 14) return true;
          return false;
        });

        if (matched) return el;
      }
    }

    const epContainers = document.querySelectorAll(
      '[class*="episode"], [class*="playlist"], [class*="anthology"], [class*="series"], [class*="juji"], [id*="episode"], [id*="playlist"]'
    );
    for (const box of epContainers) {
      const active = box.querySelector(
        '.active, .cur, .current, .selected, .on, [aria-current="true"], [aria-selected="true"]'
      );
      if (!active) continue;

      const nextSibling = active.nextElementSibling || active.parentElement?.nextElementSibling;
      if (!nextSibling) continue;

      const target =
        nextSibling.matches('a, button')
          ? nextSibling
          : nextSibling.querySelector('a, button') || nextSibling;
      if (isElementClickable(target) && (target.textContent || '').trim().length <= 20) {
        return target;
      }
    }

    return null;
  }

  function activateAndClick(btn) {
    const playerRoot = btn.closest(
      '.art-video-player, .react-player-frame-stage, .bpx-player-container, .html5-video-player'
    );
    if (playerRoot) {
      try {
        playerRoot.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      } catch {}
    }
    btn.click();
  }

  async function triggerNextEpisode(video, profile) {
    const now = Date.now();
    if (now - lastNextClickAt < 4000) return false;

    const btn = findNextButton(profile);
    if (btn) {
      lastNextClickAt = now;
      activateAndClick(btn);
      showPageToast('已自动切换下一集');
      return true;
    }

    if (!isTopFrame) {
      const res = await safeSendMessage({ type: 'CROSS_FRAME_NEXT_EPISODE' });
      if (res && res.ok) {
        lastNextClickAt = now;
        return true;
      }
    }

    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      lastNextClickAt = now;
      video.currentTime = Math.max(0, video.duration - 0.2);
      showPageToast('已跳过片尾');
      return true;
    }

    return false;
  }

  // ================= 核心检测逻辑 =================
  function checkPlayback() {
    if (!ensureContextActive()) return;

    if (location.href !== lastCheckedHref) {
      lastCheckedHref = location.href;
      refreshConfig();
      return;
    }

    if (isTopFrame) {
      const liveInfo = extractSeriesInfo(location.href, document);
      const sig = `${liveInfo.fingerprint}::${liveInfo.label}`;
      if (lastSeriesSignature && sig !== lastSeriesSignature) {
        lastSeriesSignature = sig;
        refreshConfig();
        return;
      }
    }

    if (!effectiveState || !effectiveState.effectiveEnabled) {
      hideOutroCountdownBar();
      return;
    }

    const profile = effectiveState.profile;
    const video = findMainVideo();
    if (!video) {
      hideOutroCountdownBar();
      return;
    }

    bindVideoEvents(video);

    const duration = video.duration;
    const current = video.currentTime;
    if (!Number.isFinite(duration) || duration <= 0) return;

    if (profile.minDurationSeconds > 0 && duration < profile.minDurationSeconds) return;
    if (video.paused || video.ended || video.readyState < 1) {
      if (outroWarnState.graceStartedAt > 0) {
        outroWarnState.graceStartedAt = 0;
      }
      hideOutroCountdownBar();
      return;
    }

    const key = getVideoKey(video);
    if (introState.key !== key) {
      introState = { key, attempts: 0, confirmed: false, lastAttemptAt: 0, toasted: false };
    }
    if (outroWarnState.key !== key) {
      outroWarnState = { key, sawPreCountdown: false, graceStartedAt: 0, graceDurationMs: 5000 };
      lastObservedPlaybackTime = current;
    } else if (
      lastObservedPlaybackTime >= 0 &&
      Math.abs(current - lastObservedPlaybackTime) > 2.5 &&
      Date.now() - lastSkippedActionAt >= 1500
    ) {
      // 兜底捕获未被 seeking 事件捕捉到的快进/快退跳跃
      lastUserSeekAt = Date.now();
      outroWarnState.sawPreCountdown = false;
      outroWarnState.graceStartedAt = 0;
    }
    lastObservedPlaybackTime = current;

    if (profile.introSeconds > 0 && current >= profile.introSeconds - 3) {
      introState.confirmed = true;
    }

    // 1. 跳过片头
    const canSeek =
      video.readyState >= 2 || (video.seekable && video.seekable.length > 0);
    if (
      profile.autoSkipIntro &&
      profile.introSeconds > 0 &&
      duration > profile.introSeconds + 15 &&
      current < profile.introSeconds - 1 &&
      !introState.confirmed &&
      canSeek &&
      introState.attempts < 5 &&
      Date.now() - introState.lastAttemptAt >= 700
    ) {
      introState.attempts += 1;
      introState.lastAttemptAt = Date.now();
      lastSkippedActionAt = Date.now();
      video.currentTime = profile.introSeconds;
      if (!introState.toasted) {
        introState.toasted = true;
        showPageToast(`已跳过片头 (${profile.introSeconds}s)`);
      }
      return;
    }

    // 2. 片尾提前 10 秒倒计时 & 已在片尾区时预留 5 秒缓冲倒计时
    if (Date.now() - lastSkippedActionAt < 1200) return;

    const outroTriggerTime = duration - profile.outroSeconds;
    const minValidTrigger = profile.autoSkipIntro ? profile.introSeconds + 5 : 5;
    const canHandleOutro =
      profile.autoSkipOutro &&
      profile.outroSeconds > 0 &&
      outroTriggerTime > minValidTrigger &&
      triggeredNextKey !== key &&
      cancelledOutroKey !== key;

    if (canHandleOutro) {
      const warnStart = Math.max(minValidTrigger, outroTriggerTime - PRE_OUTRO_WARN_SECONDS);
      if (current >= outroTriggerTime) {
        const justFastForwarded = Date.now() - lastUserSeekAt < 1500;
        if (
          !profile.showToast ||
          (outroWarnState.sawPreCountdown && !justFastForwarded && current <= outroTriggerTime + 2.5)
        ) {
          executeOutroSkip(video, profile, key);
          return;
        }
        // 直接拖到或处于片尾区（或快进越过触发点）：先给 5 秒缓冲倒计时
        if (outroWarnState.graceStartedAt === 0) {
          const availMs = Math.max(1000, Math.floor((duration - current - 0.3) * 1000));
          outroWarnState.graceDurationMs = Math.min(GRACE_OUTRO_SECONDS * 1000, availMs);
          outroWarnState.graceStartedAt = Date.now();
        }
        if (Date.now() - outroWarnState.graceStartedAt >= outroWarnState.graceDurationMs) {
          executeOutroSkip(video, profile, key);
          return;
        }
        showOutroCountdownBar(video, profile, {
          mode: 'grace',
          triggerTime: outroTriggerTime,
          warnStart,
          key,
        });
        return;
      }

      outroWarnState.graceStartedAt = 0;
      if (profile.showToast && current >= warnStart) {
        outroWarnState.sawPreCountdown = true;
        showOutroCountdownBar(video, profile, {
          mode: 'pre',
          triggerTime: outroTriggerTime,
          warnStart,
          key,
        });
        return;
      }
      outroWarnState.sawPreCountdown = false;
    }

    hideOutroCountdownBar();
  }

  function restartLoop() {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
    if (!ensureContextActive() || !effectiveState) return;
    // 即使当前剧集未开启跳过，也保留轻量循环以监听 SPA URL 变化或视频挂载
    const interval = effectiveState.profile.checkIntervalMs || 1000;
    timerId = setInterval(checkPlayback, interval);
  }

  async function resolveSeriesContext() {
    if (isTopFrame) {
      currentHostname = normalizeHostname(location.href);
      return extractSeriesInfo(location.href, document);
    }

    if (ensureContextActive()) {
      const topInfo = await safeSendMessage({ type: 'GET_TOP_SERIES_INFO' });
      if (topInfo && topInfo.seriesInfo && topInfo.seriesInfo.fingerprint) {
        currentHostname = topInfo.hostname || normalizeHostname(topInfo.tabUrl);
        return topInfo.seriesInfo;
      }
      if (topInfo && topInfo.tabUrl) {
        currentHostname = topInfo.hostname || normalizeHostname(topInfo.tabUrl);
        return extractSeriesInfo(topInfo.tabUrl, null);
      }
    }

    const fallbackUrl = document.referrer || location.href;
    currentHostname = normalizeHostname(fallbackUrl);
    return extractSeriesInfo(fallbackUrl, null);
  }

  async function refreshConfig() {
    if (!ensureContextActive()) return;
    try {
      const seriesInfo = await resolveSeriesContext();
      if (!ensureContextActive()) return;
      if (isTopFrame) {
        lastSeriesSignature = `${seriesInfo.fingerprint}::${seriesInfo.label}`;
      }
      const store = await loadStorage();
      if (!ensureContextActive()) return;
      effectiveState = resolveEffectiveProfile(store, currentHostname, seriesInfo);
      restartLoop();

      if (isTopFrame || findMainVideo()) {
        await safeSendMessage({
          type: 'UPDATE_TAB_BADGE',
          effectiveEnabled: effectiveState.effectiveEnabled,
          badgeText: effectiveState.effectiveEnabled
            ? 'ON'
            : effectiveState.matchMode === 'new'
              ? 'NEW'
              : 'OFF',
        });
      }
    } catch (err) {
      if (isContextInvalidatedError(err) || !isExtensionContextValid()) {
        cleanupInvalidatedContext();
      }
    }
  }

  // ================= 网页点选“下一集”按钮器 =================
  let pickerActive = false;
  let pickerHighlight = null;
  let pickerBanner = null;
  let pickerCleanup = null;

  function generateCssSelector(el) {
    if (!el || el.nodeType !== 1) return '';

    if (el.id && /^[A-Za-z_][\w-]*$/.test(el.id)) {
      const byId = `#${CSS.escape(el.id)}`;
      if (document.querySelectorAll(byId).length === 1) return byId;
    }

    const aria = el.getAttribute('aria-label');
    if (aria && aria.length <= 30) {
      const sel = `${el.tagName.toLowerCase()}[aria-label="${CSS.escape(aria)}"]`;
      if (document.querySelectorAll(sel).length === 1) return sel;
    }

    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 5) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && /^[A-Za-z_][\w-]*$/.test(cur.id)) {
        part = `#${CSS.escape(cur.id)}`;
        parts.unshift(part);
        break;
      }

      const validClasses = Array.from(cur.classList || [])
        .filter((c) => c && !/^(hover|active|focus|selected|open|show|hidden)/i.test(c) && c.length < 32)
        .slice(0, 2);

      if (validClasses.length > 0) {
        part += validClasses.map((c) => `.${CSS.escape(c)}`).join('');
      } else if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(
          (s) => s.tagName === cur.tagName
        );
        if (siblings.length > 1) {
          part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }

      parts.unshift(part);
      const candidate = parts.join(' > ');
      try {
        if (document.querySelectorAll(candidate).length === 1) {
          return candidate;
        }
      } catch {}
      cur = cur.parentElement;
    }

    return parts.join(' > ');
  }

  function stopPicker() {
    if (!pickerActive) return;
    pickerActive = false;
    if (pickerCleanup) {
      pickerCleanup();
      pickerCleanup = null;
    }
    if (pickerHighlight) {
      pickerHighlight.remove();
      pickerHighlight = null;
    }
    if (pickerBanner) {
      pickerBanner.remove();
      pickerBanner = null;
    }
  }

  function startPicker() {
    if (pickerActive) return;
    pickerActive = true;

    pickerHighlight = document.createElement('div');
    pickerHighlight.style.cssText = [
      'position:fixed',
      'z-index:2147483646',
      'pointer-events:none',
      'border:2px solid #6366f1',
      'background:rgba(99,102,241,0.18)',
      'border-radius:4px',
      'display:none',
    ].join(';');
    document.documentElement.appendChild(pickerHighlight);

    if (isTopFrame) {
      pickerBanner = document.createElement('div');
      pickerBanner.style.cssText = [
        'position:fixed',
        'top:14px',
        'left:50%',
        'transform:translateX(-50%)',
        'z-index:2147483647',
        'background:#1e1b4b',
        'color:#fff',
        'padding:8px 16px',
        'border-radius:999px',
        'font-size:13px',
        'font-family:system-ui,-apple-system,sans-serif',
        'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
        'border:1px solid #818cf8',
        'pointer-events:none',
      ].join(';');
      pickerBanner.textContent = 'AutoSkip 点选模式：请点击网页上的“下一集”按钮（按 Esc 取消）';
      document.documentElement.appendChild(pickerBanner);
    }

    const onMouseMove = (e) => {
      const target = e.target;
      if (!target || target === pickerHighlight || target === pickerBanner) return;
      const rect = target.getBoundingClientRect();
      pickerHighlight.style.display = 'block';
      pickerHighlight.style.left = `${rect.left}px`;
      pickerHighlight.style.top = `${rect.top}px`;
      pickerHighlight.style.width = `${rect.width}px`;
      pickerHighlight.style.height = `${rect.height}px`;
    };

    const onClick = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      const target = e.target;
      const selector = generateCssSelector(target);
      stopPicker();

      if (selector) {
        await safeSendMessage({
          type: 'SAVE_PICKED_SELECTOR',
          hostname: currentHostname,
          selector,
        });
        await refreshConfig();
        showPageToast(`已绑定下一集按钮: ${selector}`);
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        stopPicker();
        safeSendMessage({ type: 'BROADCAST_STOP_PICKER' });
      }
    };

    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);

    pickerCleanup = () => {
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }

  // ================= 消息监听 =================
  function onRuntimeMessage(message, sender, sendResponse) {
    if (!ensureContextActive()) return false;
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'GET_SERIES_INFO_FROM_TOP') {
      if (!isTopFrame) return false;
      sendResponse({
        hostname: normalizeHostname(location.href),
        tabUrl: location.href,
        seriesInfo: extractSeriesInfo(location.href, document),
      });
      return false;
    }

    if (message.type === 'GET_PLAYER_STATUS') {
      const video = findMainVideo();
      const seriesInfo = isTopFrame
        ? extractSeriesInfo(location.href, document)
        : effectiveState?.seriesInfo || { fingerprint: '', label: '', shortId: '', strategy: 'none' };

      if (video) {
        sendResponse({
          hasVideo: true,
          codeVersion: CODE_VERSION,
          currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
          duration: Number.isFinite(video.duration) ? video.duration : 0,
          paused: video.paused,
          hostname: currentHostname,
          episodeTitle: getActiveEpisodeHint(),
          seriesInfo,
          isTopFrame,
        });
        return false;
      }

      if (isTopFrame && document.querySelectorAll('iframe').length > 0) {
        setTimeout(() => {
          sendResponse({
            hasVideo: false,
            codeVersion: CODE_VERSION,
            hostname: currentHostname,
            seriesInfo,
            isTopFrame: true,
          });
        }, 120);
        return true;
      }

      if (isTopFrame) {
        sendResponse({
          hasVideo: false,
          codeVersion: CODE_VERSION,
          hostname: currentHostname,
          seriesInfo,
          isTopFrame: true,
        });
      }
      return false;
    }

    if (message.type === 'MANUAL_SKIP_INTRO') {
      const video = findMainVideo();
      if (!video) return false;
      const introSec = effectiveState?.profile?.introSeconds ?? 90;
      if (Number.isFinite(video.duration) && video.duration > introSec) {
        video.currentTime = introSec;
        introState = {
          key: getVideoKey(video),
          attempts: 1,
          confirmed: true,
          lastAttemptAt: Date.now(),
          toasted: true,
        };
        showPageToast(`已跳转至 ${introSec}s`);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false });
      }
      return false;
    }

    if (message.type === 'MANUAL_NEXT_EPISODE') {
      const prof = effectiveState?.profile || DEFAULT_SITE_CONFIG;
      const video = findMainVideo();
      if (!video && !isTopFrame) return false;
      if (!video && isTopFrame && document.querySelectorAll('iframe').length > 0) {
        const btn = findNextButton(prof);
        if (btn) {
          activateAndClick(btn);
          showPageToast('已切换下一集');
          sendResponse({ ok: true });
          return false;
        }
        return false;
      }
      triggerNextEpisode(video, prof).then((ok) => sendResponse({ ok }));
      return true;
    }

    if (message.type === 'TRIGGER_NEXT_EPISODE_IN_TOP') {
      if (!isTopFrame) {
        sendResponse({ ok: false });
        return false;
      }
      const prof = effectiveState?.profile || DEFAULT_SITE_CONFIG;
      const btn = findNextButton(prof);
      if (btn) {
        lastNextClickAt = Date.now();
        activateAndClick(btn);
        showPageToast('已自动切换下一集');
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false });
      }
      return false;
    }

    if (message.type === 'START_PICKER') {
      startPicker();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'STOP_PICKER') {
      stopPicker();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'CONFIG_UPDATED') {
      refreshConfig().then(() => sendResponse({ ok: true }));
      return true;
    }

    return false;
  }

  function onStorageChanged(changes, areaName) {
    if (!ensureContextActive()) return;
    if (areaName === 'local' && changes[STORAGE_KEY]) {
      refreshConfig();
    }
  }

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.storage.onChanged.addListener(onStorageChanged);

  refreshConfig();
})();
