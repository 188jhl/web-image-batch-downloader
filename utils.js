/* 通用纯函数：弹窗和 Node.js 测试共用，不依赖浏览器扩展 API。 */
(function initImageBatchUtils(root) {
  "use strict";

  const MIME_EXTENSIONS = Object.freeze({
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/svg+xml": "svg",
    "image/bmp": "bmp",
    "image/tiff": "tif",
    "image/x-icon": "ico",
    "image/vnd.microsoft.icon": "ico"
  });

  const EXTENSIONS = new Set([
    "jpg", "jpeg", "png", "gif", "webp", "avif", "svg", "bmp", "tif", "tiff", "ico"
  ]);

  function cleanText(value) {
    return String(value ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function sanitizeFilename(value, fallback = "image") {
    let name = cleanText(value)
      .replace(/[<>:"/\\|?*]/g, "-")
      .replace(/[. ]+$/g, "")
      .replace(/^\.+/, "")
      .slice(0, 140)
      .trim();
    if (!name || name === "." || name === "..") name = fallback;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
      name = `_${name}`;
    }
    return name;
  }

  function sanitizeFolder(value) {
    const parts = String(value ?? "")
      .replace(/\\/g, "/")
      .split("/")
      .map(part => sanitizeFilename(part, ""))
      .filter(part => part && part !== "." && part !== "..")
      .slice(0, 6);
    return parts.join("/").slice(0, 180);
  }

  function automaticFolder(page) {
    const hostname = sanitizeFilename(cleanText(page?.hostname).slice(0, 120), "当前网站");
    return sanitizeFolder(`图集助手/${hostname}`) || "图集助手";
  }

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function extensionFromMime(mime) {
    const normalized = String(mime ?? "").split(";", 1)[0].trim().toLowerCase();
    return MIME_EXTENSIONS[normalized] || "";
  }

  function extensionFromUrl(rawUrl) {
    const url = String(rawUrl ?? "");
    if (/^data:/i.test(url)) {
      return extensionFromMime(url.slice(5).split(",", 1)[0]);
    }
    if (!/^https?:/i.test(url)) return "";
    try {
      const parsed = new URL(url);
      const match = /\.([a-z0-9]{1,8})$/i.exec(parsed.pathname);
      if (!match) return "";
      const extension = match[1].toLowerCase();
      if (!EXTENSIONS.has(extension)) return "";
      return extension === "jpeg" ? "jpg" : extension === "tiff" ? "tif" : extension;
    } catch {
      return "";
    }
  }

  function extensionLabel(image) {
    return extensionFromMime(image.mime) || extensionFromUrl(image.url) || "未知";
  }

  function filenameFromImage(image, index = 0, pageTitle = "网页图片", mime = "") {
    const urlExtension = extensionFromUrl(image.url);
    const extension = extensionFromMime(mime) || extensionFromMime(image.mime) || urlExtension;
    let basename = "";

    if (/^https?:/i.test(image.url || "")) {
      try {
        const parsed = new URL(image.url);
        basename = safeDecode(parsed.pathname.split("/").pop() || "");
        const match = /\.([a-z0-9]{1,8})$/i.exec(basename);
        if (match) basename = basename.slice(0, -match[0].length);
      } catch {
        basename = "";
      }
    }

    if (!urlExtension && /^(?:i|img|image|photo|picture|download|api|index|default)$/i.test(basename)) basename = "";
    if (!basename) basename = cleanText(image.alt).slice(0, 80);
    if (!basename) basename = `${cleanText(pageTitle) || "网页图片"}-${String(index + 1).padStart(3, "0")}`;

    basename = sanitizeFilename(basename, `image-${String(index + 1).padStart(3, "0")}`);
    if (extension && !basename.toLowerCase().endsWith(`.${extension}`)) {
      return `${basename}.${extension}`;
    }
    return basename;
  }

  function isProbablyImageUrl(rawUrl) {
    const url = String(rawUrl ?? "");
    if (/^data:image\//i.test(url)) return true;
    return Boolean(extensionFromUrl(url));
  }

  function normalizeHttpUrl(rawUrl, baseUrl) {
    try {
      const url = new URL(String(rawUrl ?? "").trim(), baseUrl);
      return ["http:", "https:"].includes(url.protocol) ? url.href : "";
    } catch {
      return "";
    }
  }

  function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return "未知大小";
    const units = ["B", "KB", "MB", "GB"];
    let size = bytes;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit++;
    }
    const digits = unit === 0 || size >= 100 ? 0 : size >= 10 ? 1 : 2;
    return `${size.toFixed(digits)} ${units[unit]}`;
  }

  const api = {
    cleanText,
    sanitizeFilename,
    sanitizeFolder,
    automaticFolder,
    extensionFromMime,
    extensionFromUrl,
    extensionLabel,
    filenameFromImage,
    isProbablyImageUrl,
    normalizeHttpUrl,
    formatBytes
  };

  root.ImageBatchUtils = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
