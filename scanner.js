/*
 * 通过 chrome.scripting.executeScript 注入当前标签页。
 * 此函数会被序列化，因此所需辅助函数都定义在函数内部。
 */
"use strict";

function scanPageImages(options = {}) {

  const settings = {
    includeCss: true,
    includeSrcset: true,
    includePerformance: true,
    includeLazy: true,
    maxElements: 20000,
    maxResults: 2000,
    ...options
  };
  const images = new Map();
  const stats = { img: 0, srcset: 0, lazy: 0, css: 0, performance: 0 };
  let nextId = 0;
  let elementCount = 0;
  let truncated = false;

  function normalize(rawUrl) {
    const raw = String(rawUrl ?? "").trim();
    if (!raw || raw === "about:blank") return "";
    if (/^data:image\//i.test(raw)) return raw;
    try {
      const url = new URL(raw, location.href);
      if (["http:", "https:", "blob:"].includes(url.protocol)) return url.href;
    } catch {
      return "";
    }
    return "";
  }

  function addImage(rawUrl, source, element = null) {
    const url = normalize(rawUrl);
    if (!url) return;
    const width = Number(element?.naturalWidth || 0);
    const height = Number(element?.naturalHeight || 0);
    const alt = String(element?.alt || element?.getAttribute?.("aria-label") || "").trim();
    const existing = images.get(url);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      existing.width = Math.max(existing.width, width);
      existing.height = Math.max(existing.height, height);
      if (!existing.alt && alt) existing.alt = alt;
      return;
    }
    if (images.size >= settings.maxResults) {
      truncated = true;
      return;
    }
    stats[source] = (stats[source] || 0) + 1;
    images.set(url, {
      id: `page-image-${++nextId}`,
      url,
      width,
      height,
      alt,
      source,
      sources: [source]
    });
  }

  function parseSrcset(value) {
    const result = [];
    for (const part of String(value || "").split(",")) {
      const candidate = part.trim();
      if (!candidate || /^data:/i.test(candidate)) continue;
      const url = candidate.split(/\s+/, 1)[0];
      if (url) result.push(url);
    }
    return result;
  }

  function extractCssUrls(value) {
    const urls = [];
    const css = String(value || "");
    const pattern = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^\)"']+))\s*\)/gi;
    let match;
    while ((match = pattern.exec(css))) {
      const url = (match[1] || match[2] || match[3] || "").trim();
      if (url) urls.push(url);
    }
    return urls;
  }

  function collectElements(root, output) {
    for (const element of root.querySelectorAll("*")) {
      if (elementCount >= settings.maxElements) {
        truncated = true;
        return;
      }
      elementCount++;
      output.push(element);
      if (element.shadowRoot) collectElements(element.shadowRoot, output);
      if (elementCount >= settings.maxElements) return;
    }
  }

  const elements = [];
  collectElements(document, elements);

  for (const element of elements) {
    if (element.tagName === "IMG") {
      addImage(element.currentSrc || element.src, "img", element);
      if (settings.includeLazy) {
        for (const attribute of ["data-src", "data-original", "data-lazy-src", "data-image"]) {
          if (element.hasAttribute(attribute)) addImage(element.getAttribute(attribute), "lazy", element);
        }
      }
      if (settings.includeSrcset && element.srcset) {
        for (const url of parseSrcset(element.srcset)) addImage(url, "srcset", element);
      }
    }

    if (settings.includeSrcset && element.tagName === "SOURCE" && element.srcset) {
      for (const url of parseSrcset(element.srcset)) addImage(url, "srcset");
    }

    if (settings.includeCss) {
      let backgroundImage = "";
      try {
        backgroundImage = getComputedStyle(element).backgroundImage;
      } catch {
        // 某些特殊元素无法读取计算样式，忽略即可。
      }
      if (backgroundImage && backgroundImage !== "none") {
        for (const url of extractCssUrls(backgroundImage)) addImage(url, "css");
      }
    }
  }

  if (settings.includePerformance && performance?.getEntriesByType) {
    for (const entry of performance.getEntriesByType("resource")) {
      const type = String(entry.initiatorType || "").toLowerCase();
      const looksLikeImage = /(?:\.jpe?g|\.png|\.gif|\.webp|\.avif|\.svg|\.bmp|\.tiff?|\.ico)(?:$|[?#])/i.test(entry.name);
      if (["img", "image"].includes(type) || (type === "css" && looksLikeImage)) {
        addImage(entry.name, "performance");
      }
    }
  }

  return {
    page: {
      title: document.title || location.hostname,
      url: location.href,
      hostname: location.hostname
    },
    images: [...images.values()],
    meta: {
      elementCount,
      total: images.size,
      truncated,
      stats
    }
  };
}

/* Blob URL 需要在原页面上下文中读取；下载器只在直接下载失败时使用它。 */
async function readBlobImageAsDataUrl(blobUrl, maxBytes = 26214400) {
  const response = await fetch(blobUrl);
  if (!response.ok) throw new Error(`读取 Blob 失败：HTTP ${response.status}`);
  const blob = await response.blob();
  if (blob.size > maxBytes) throw new Error("Blob 图片超过 25MB，未进行内存转换");
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("读取 Blob 失败"));
    reader.readAsDataURL(blob);
  });
  return { dataUrl, mime: blob.type || response.headers.get("content-type") || "" };
}
