/* 自动滚动函数会被序列化注入页面，所有辅助逻辑均放在函数内部。 */
"use strict";

async function autoScrollPage(options = {}) {
  const settings = { maxRounds: 20, delayMs: 900, stableRounds: 3, clickLoadMore: true, maxClicks: 10, restoreScroll: false, ...options };
  const tokenKey = "__imageBatchHelperScrollToken";
  if (window[tokenKey]) window[tokenKey].cancelled = true;
  const token = { cancelled: false };
  window[tokenKey] = token;
  const root = document.scrollingElement || document.documentElement;
  const originalTop = window.scrollY;
  const startedAt = Date.now();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let rounds = 0;
  let clicks = 0;
  let stable = 0;
  let lastSignature = "";
  let stoppedReason = "maxRounds";

  function loadMoreButton() {
    const labels = new Set([
      "show more", "load more", "load more images", "more images",
      "加载更多", "查看更多", "更多图片", "显示更多", "加载更多图片",
      "показать ещё", "показать еще", "ещё", "еще", "もっと見る"
    ]);
    for (const element of document.querySelectorAll("button, a, [role='button']")) {
      const text = String(element.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!labels.has(text) || element.disabled || element.getAttribute("aria-disabled") === "true") continue;
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return element;
    }
    return null;
  }

  try {
    while (rounds < settings.maxRounds && !token.cancelled) {
      rounds++;
      window.scrollBy(0, Math.max(400, window.innerHeight * 0.85));
      await wait(Math.max(200, settings.delayMs));
      if (token.cancelled) { stoppedReason = "cancelled"; break; }

      const atBottom = window.scrollY + window.innerHeight >= root.scrollHeight - 80;
      if (atBottom && settings.clickLoadMore && clicks < settings.maxClicks) {
        const button = loadMoreButton();
        if (button) {
          button.click();
          clicks++;
          await wait(Math.max(400, settings.delayMs * 1.5));
        }
      }
      if (atBottom) window.scrollTo(0, root.scrollHeight);

      const resourceCount = performance?.getEntriesByType ? performance.getEntriesByType("resource").length : 0;
      const signature = `${root.scrollHeight}:${document.images.length}:${resourceCount}`;
      // 尚未到底时，数量不变只是静态长页面，不能据此提前结束。
      if (atBottom && signature === lastSignature) stable++;
      else stable = 0;
      lastSignature = signature;
      if (stable >= settings.stableRounds) { stoppedReason = "stable"; break; }
    }
  } finally {
    if (settings.restoreScroll) window.scrollTo(0, originalTop);
    if (window[tokenKey] === token) delete window[tokenKey];
  }

  return {
    rounds,
    clicks,
    stable,
    cancelled: token.cancelled,
    stoppedReason,
    elapsedMs: Date.now() - startedAt,
    scrollHeight: root.scrollHeight,
    imageElements: document.images.length
  };
}

function stopAutoScrollPage() {
  const token = window.__imageBatchHelperScrollToken;
  if (token) token.cancelled = true;
  return Boolean(token);
}
