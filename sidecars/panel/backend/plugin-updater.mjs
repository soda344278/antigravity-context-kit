import {
  CLOUD_CATALOG_URLS,
  CLOUD_SYNC_RETRY_COOLDOWN_MS,
  CLOUD_SYNC_TTL_MS,
  LEGACY_GITHUB_REPOS,
  LS_ADDR,
  OFFICIAL_GITHUB_REPO,
  REMOTE_CATALOG_CACHE_FILE,
  cloudSyncState,
  loadSettings,
  lsRuntimeEndpoint,
  pluginUpdateState,
  saveJson,
} from './config.mjs';
import {
  getCloudStatus,
  rebuildActiveCatalog,
  sanitizeCatalogPayload,
} from './pricing-catalog.mjs';

let customSidecarRestartHandler = null;

/**
 * 注册自定义运行时热重载回调（例如 `main.mjs` 的 `Worker` 热替换或 `bridge-daemon.mjs` 的平滑退出），
 * 避免直接调用 `process.exit(0)` 导致宿主 `SidecarApp` 固定端口失联。
 *
 * @param {(() => void)|null} handler
 */
export function setSidecarRestartHandler(handler) {
  customSidecarRestartHandler = typeof handler === 'function' ? handler : null;
}

/**
 * 更新完成后调度 Sidecar 运行时热重载（若未注册自定义处理器，则回退平滑退出供父监督器拉起）。
 * 在单元测试环境（`!LS_ADDR || LS_ADDR === 'test.invalid'`）下自动跳过。
 *
 * @param {number} [delayMs=350] 延迟毫秒数，确保当前 HTTP 响应先发回前端
 */
export function scheduleSidecarRestart(delayMs = 350) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (!activeAddr || activeAddr === 'test.invalid') return;
  if (typeof customSidecarRestartHandler === 'function') {
    const fn = customSidecarRestartHandler;
    setTimeout(() => {
      try {
        fn();
      } catch {
        // 忽略自定义热重载回调异常
      }
    }, delayMs);
    return;
  }
  if (typeof process?.exit !== 'function') return;
  setTimeout(() => {
    try {
      process.exit(0);
    } catch {
      // 忽略退出异常
    }
  }, delayMs);
}

/**
 * 若本地 Git 仓库的 `origin` 仍指向已迁移的旧官方仓库地址，返回同协议的新官方仓库地址；
 * 对于非旧官方仓库（如已是新地址或用户自建 Fork）返回空字符串，不做改动。
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function resolveMigratedGitRemoteUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  for (const legacyRepo of LEGACY_GITHUB_REPOS) {
    const escaped = legacyRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`^https://github\\.com/${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `https://github.com/${OFFICIAL_GITHUB_REPO}.git`;
    }
    if (new RegExp(`^git@github\\.com:${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `git@github.com:${OFFICIAL_GITHUB_REPO}.git`;
    }
    if (new RegExp(`^ssh://git@github\\.com/${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `ssh://git@github.com/${OFFICIAL_GITHUB_REPO}.git`;
    }
  }
  return '';
}

export async function performPluginUpdate() {
  return { updated: false, skipped: true, reason: 'custom_bundle_updater_disabled' };
}

/**
 * 同步云端 `pricing-catalog.json` 目录并在满足条件时触发插件自动更新。
 *
 * @param {{ force?: boolean, urls?: string[] }} [options]
 * @returns {Promise<ReturnType<typeof getCloudStatus>>}
 */
export async function syncCloudCatalog({ force = false, urls = CLOUD_CATALOG_URLS } = {}) {
  if (cloudSyncState.inFlight) return cloudSyncState.inFlight;
  const now = Date.now();
  if (!force) {
    if (cloudSyncState.fetchedAtMs > 0 && now - cloudSyncState.fetchedAtMs < CLOUD_SYNC_TTL_MS) {
      return getCloudStatus();
    }
    if (
      cloudSyncState.lastAttemptMs > 0 &&
      now - cloudSyncState.lastAttemptMs < CLOUD_SYNC_RETRY_COOLDOWN_MS
    ) {
      return getCloudStatus();
    }
  }

  cloudSyncState.inFlight = (async () => {
    cloudSyncState.isSyncing = true;
    cloudSyncState.lastAttemptMs = Date.now();
    let lastErr = null;
    try {
      for (const url of urls) {
        try {
          const sep = url.includes('?') ? '&' : '?';
          const reqUrl = force ? `${url}${sep}_t=${Date.now()}` : url;
          const res = await fetch(reqUrl, {
            method: 'GET',
            headers: {
              Accept: url.startsWith('https://api.github.com/')
                ? 'application/vnd.github.raw+json'
                : 'application/json',
              'Cache-Control': 'no-cache',
            },
            signal: AbortSignal.timeout(4500),
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const raw = await res.json();
          const sanitized = sanitizeCatalogPayload(raw);
          if (!sanitized) {
            throw new Error('Invalid cloud catalog schema');
          }
          const persisted = {
            ...sanitized,
            fetchedAtMs: Date.now(),
            sourceUrl: url,
          };
          saveJson(REMOTE_CATALOG_CACHE_FILE, persisted);
          cloudSyncState.fetchedAtMs = persisted.fetchedAtMs;
          cloudSyncState.sourceUrl = url;
          cloudSyncState.lastError = null;
          rebuildActiveCatalog();

          const statusAfter = getCloudStatus();
          const settings = loadSettings();
          const allowAutoUpdate =
            settings.pluginUpdateMode !== undefined
              ? settings.pluginUpdateMode === 'auto'
              : Boolean(settings.autoUpdatePlugin);
          if (
            statusAfter.updateAvailable &&
            allowAutoUpdate &&
            !pluginUpdateState.isUpdating &&
            pluginUpdateState.lastAutoAttemptVersion !== statusAfter.latestPluginVersion
          ) {
            pluginUpdateState.lastAutoAttemptVersion = statusAfter.latestPluginVersion;
            performPluginUpdate({ isAuto: true }).catch(() => {});
          }
          return statusAfter;
        } catch (err) {
          lastErr = err;
        }
      }
      cloudSyncState.lastError = lastErr?.message || '云端价格表同步失败';
      return getCloudStatus();
    } finally {
      cloudSyncState.isSyncing = false;
      cloudSyncState.inFlight = null;
    }
  })();

  return cloudSyncState.inFlight;
}
