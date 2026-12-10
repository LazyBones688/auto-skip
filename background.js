importScripts('shared/config.js');

const { loadStorage, saveStorage, normalizeHostname, sanitizeSiteConfig } = globalThis.AutoSkipConfig;

async function updateActionBadge(tabId, enabled, textOverride) {
  try {
    const text = textOverride || (enabled ? 'ON' : 'OFF');
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: enabled ? '#4f46e5' : '#6b7280',
    });
  } catch {
    // 忽略内置页面
  }
}

async function syncTabBadgeFromMaster(tabId) {
  try {
    const store = await loadStorage();
    await updateActionBadge(tabId, store.masterEnabled, store.masterEnabled ? 'ON' : 'OFF');
  } catch {}
}

chrome.runtime.onInstalled.addListener(async () => {
  const store = await loadStorage();
  await saveStorage(store);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await syncTabBadgeFromMaster(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status === 'complete' || changeInfo.url) {
    await syncTabBadgeFromMaster(tabId);
  }
});

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== 'local') return;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab && activeTab.id) {
      await syncTabBadgeFromMaster(activeTab.id);
    }
  } catch {}
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  // 让 iframe 内脚本也能获知当前标签页的主域名和完整 URL
  if (message.type === 'GET_MY_TAB_HOST') {
    const tabUrl = (sender.tab && sender.tab.url) || '';
    sendResponse({
      hostname: normalizeHostname(tabUrl),
      tabUrl,
    });
    return false;
  }

  // iframe 向顶层页面获取精确的剧集指纹（含顶层 DOM 标题与 URL）
  if (message.type === 'GET_TOP_SERIES_INFO') {
    const tabId = sender.tab && sender.tab.id;
    const tabUrl = (sender.tab && sender.tab.url) || '';
    if (!tabId) {
      sendResponse(null);
      return false;
    }
    chrome.tabs
      .sendMessage(tabId, { type: 'GET_SERIES_INFO_FROM_TOP' }, { frameId: 0 })
      .then((res) => sendResponse(res || { tabUrl, hostname: normalizeHostname(tabUrl) }))
      .catch(() => sendResponse({ tabUrl, hostname: normalizeHostname(tabUrl) }));
    return true;
  }

  // 内容脚本通知更新当前标签页角标状态
  if (message.type === 'UPDATE_TAB_BADGE') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId) {
      updateActionBadge(tabId, Boolean(message.effectiveEnabled), message.badgeText);
    }
    sendResponse({ ok: true });
    return false;
  }

  // 子 iframe 触发片尾时，通知顶层页面尝试点击“下一集”按钮
  if (message.type === 'CROSS_FRAME_NEXT_EPISODE') {
    const tabId = sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: false });
      return false;
    }
    chrome.tabs
      .sendMessage(tabId, { type: 'TRIGGER_NEXT_EPISODE_IN_TOP' }, { frameId: 0 })
      .then((res) => sendResponse(res || { ok: false }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  // 网页点选器选中元素后，保存到当前网站的通用设置中并停止同标签页的点选状态
  if (message.type === 'SAVE_PICKED_SELECTOR') {
    (async () => {
      const tabId = sender.tab && sender.tab.id;
      const tabUrl = (sender.tab && sender.tab.url) || message.url || '';
      const host = normalizeHostname(tabUrl || message.hostname);
      if (!host) {
        sendResponse({ ok: false, error: '无法识别当前网站域名' });
        return;
      }
      const store = await loadStorage();
      const base = store.sites[host] || store.globalSite;
      store.sites[host] = sanitizeSiteConfig(
        { ...base, nextBtnSelector: message.selector || '' },
        store.globalSite
      );
      await saveStorage(store);

      if (tabId) {
        chrome.tabs.sendMessage(tabId, { type: 'STOP_PICKER' }).catch(() => {});
      }
      sendResponse({ ok: true, hostname: host, selector: message.selector });
    })();
    return true;
  }

  if (message.type === 'BROADCAST_STOP_PICKER') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId) {
      chrome.tabs.sendMessage(tabId, { type: 'STOP_PICKER' }).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
