/* 图集助手弹窗逻辑：扫描、筛选、预览和提交浏览器下载任务。 */
"use strict";

const $ = id => document.getElementById(id);
const U = globalThis.ImageBatchUtils;
const PAGE_SIZE = 90;
const SETTINGS_KEY = "image-batch-helper-settings-v1";
const FOLDER_PENDING_KEY = "imageBatchFolderPendingV1";
const SOURCE_NAMES = Object.freeze({
  img: "图片元素",
  srcset: "srcset",
  lazy: "懒加载",
  css: "CSS 背景",
  performance: "加载记录"
});

const state = {
  tabId: null,
  page: null,
  images: [],
  filtered: [],
  selected: new Set(),
  visibleCount: PAGE_SIZE,
  busy: false,
  truncated: false,
  dedupActive: false,
  tasks: [],
  tasksRefreshTimer: null,
  toastTimer: null
};

function queryTabs(query) {
  return new Promise((resolve, reject) => {
    chrome.tabs.query(query, tabs => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(tabs);
    });
  });
}

function executeScript(details) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(details, results => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(results || []);
    });
  });
}

function startBrowserDownload(options) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(options, downloadId => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(downloadId);
    });
  });
}

function savePendingFolderBatch(value) {
  const area = chrome.storage.session || chrome.storage.local;
  return new Promise((resolve, reject) => area.set({ [FOLDER_PENDING_KEY]: value }, () => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve();
  }));
}

function createTab(url) {
  return new Promise((resolve, reject) => chrome.tabs.create({ url }, tab => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve(tab);
  }));
}

function sendRuntime(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, response => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else if (response?.error) reject(new Error(response.error));
      else resolve(response);
    });
  });
}

function requestPermissions(origins) {
  return new Promise((resolve, reject) => {
    if (!origins.length) { resolve(true); return; }
    chrome.permissions.request({ origins }, granted => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(granted);
    });
  });
}

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveSettings() {
  const settings = {
    includeCss: $("includeCss").checked,
    includeSrcset: $("includeSrcset").checked,
    includePerformance: $("includePerformance").checked,
    includeLazy: $("includeLazy").checked,
    clickLoadMore: $("clickLoadMore").checked,
    scrollRounds: Number($("scrollRounds").value) || 20,
    scrollDelay: Number($("scrollDelay").value) || 900
  };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // 无法保存偏好不影响扫描和下载。
  }
}

function restoreSettings() {
  const settings = loadSettings();
  for (const key of ["includeCss", "includeSrcset", "includePerformance", "includeLazy", "clickLoadMore"]) {
    if (typeof settings[key] === "boolean") $(key).checked = settings[key];
  }
  if (Number.isFinite(settings.scrollRounds)) $("scrollRounds").value = Math.min(100, Math.max(1, settings.scrollRounds));
  if (Number.isFinite(settings.scrollDelay)) $("scrollDelay").value = Math.min(10000, Math.max(300, settings.scrollDelay));
}

function setEmptyState(title, description, visible = true) {
  $("emptyState").hidden = !visible;
  $("emptyState").querySelector("h2").textContent = title;
  $("emptyState").querySelector("p").textContent = description;
}

function showToast(message, duration = 3000) {
  clearTimeout(state.toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  state.toastTimer = setTimeout(() => {
    $("toast").hidden = true;
  }, duration);
}

function friendlyError(error) {
  const message = String(error?.message || error || "未知错误");
  if (/file:\/\//i.test(message)) {
    return "扫描本地文件前，请在扩展管理页允许访问文件网址。";
  }
  if (/cannot access|cannot script|missing host permission|cannot be scripted/i.test(message)) {
    return "当前页面不允许扩展注入。浏览器内部页面、扩展商店等页面无法扫描。";
  }
  if (/download.*cancel|cancel.*download|user.*cancel/i.test(message)) return "已取消保存";
  return message;
}

function showErrors(errors) {
  $("errorDetails").hidden = errors.length === 0;
  const list = $("errorList");
  list.replaceChildren();
  for (const item of errors.slice(0, 20)) {
    const li = document.createElement("li");
    li.textContent = `${item.name}: ${item.message}`;
    li.title = item.url || "";
    list.appendChild(li);
  }
  if (errors.length > 20) {
    const li = document.createElement("li");
    li.textContent = `另有 ${errors.length - 20} 项错误未显示`;
    list.appendChild(li);
  }
}

function setBusy(busy, mode = "") {
  state.busy = busy;
  state.busyMode = mode;
  $("scanButton").disabled = busy;
  $("scanButton").textContent = busy && mode === "scan" ? "扫描中…" : "重新扫描";
  $("autoScrollButton").disabled = busy;
  $("autoScrollButton").textContent = busy && mode === "scroll" ? "滚动中…" : "自动滚动并扫描";
  $("stopScrollButton").hidden = !(busy && mode === "scroll");
  $("dedupButton").textContent = busy && mode === "dedup" ? "分析中…" : state.dedupActive ? "取消相似去重" : "相似图去重";
  $("zipButton").textContent = busy && mode === "zip" ? "正在分包…" : "ZIP 自动分包";
  $("downloadButton").disabled = busy || state.selected.size === 0;
  $("zipButton").disabled = busy || state.selected.size === 0;
  $("dedupButton").disabled = busy || state.filtered.length < 2;
  if (!busy) updateSummary();
}

async function scanCurrentPage() {
  if (state.busy) return;
  setBusy(true, "scan");
  state.truncated = false;
  showErrors([]);
  setEmptyState("正在扫描当前页面", "正在读取图片元素、样式和资源记录，请稍候。", true);
  $("summary").textContent = "扫描中…";
  $("imageGrid").replaceChildren();
  $("filters").hidden = true;
  $("loadMoreButton").hidden = true;

  try {
    let tab;
    if (state.tabId && state.page) {
      tab = { id: state.tabId, url: state.page.url, title: state.page.title };
    } else {
      [tab] = await queryTabs({ active: true, currentWindow: true });
    }
    if (!tab?.id) throw new Error("没有找到可扫描的当前标签页");
    if (/^(chrome|edge|about|devtools|chrome-extension):/i.test(tab.url || "")) {
      throw new Error("浏览器内部页面不支持扫描，请切换到普通网页");
    }
    state.tabId = tab.id;

    const results = await executeScript({
      target: { tabId: tab.id },
      func: scanPageImages,
      args: [{
        includeCss: $("includeCss").checked,
        includeSrcset: $("includeSrcset").checked,
        includePerformance: $("includePerformance").checked,
        includeLazy: $("includeLazy").checked
      }]
    });
    const result = results[0]?.result;
    if (!result || !Array.isArray(result.images)) throw new Error("页面没有返回扫描结果，请刷新网页后重试");

    state.page = result.page;
    state.images = result.images;
    state.dedupActive = false;
    state.selected = new Set(result.images.map(image => image.id));
    state.visibleCount = PAGE_SIZE;
    $("pageLabel").textContent = `${result.page.hostname || "当前页面"} · ${result.page.title}`;
    $("pageLabel").title = result.page.url;

    $("savePathHint").textContent = "逐张下载：点击后选择本机文件夹";

    rebuildFormatFilter();
    applyFilters();
    showErrors([]);
    state.truncated = result.meta.truncated;
    if (result.meta.truncated) showToast("结果已达到扫描上限，建议使用筛选或分批处理", 4500);
  } catch (error) {
    state.images = [];
    state.filtered = [];
    state.selected.clear();
    state.truncated = false;
    const message = friendlyError(error);
    $("summary").textContent = "扫描失败";
    setEmptyState("无法扫描当前页面", message, true);
    $("pageLabel").textContent = "扫描失败";
    showErrors([{ name: "扫描", message, url: "" }]);
  } finally {
    setBusy(false);
  }
}

function rebuildFormatFilter() {
  const select = $("formatFilter");
  const previous = select.value || "all";
  const formats = [...new Set(state.images.map(image => U.extensionLabel(image)))];
  formats.sort((a, b) => a.localeCompare(b, "zh-CN"));
  select.replaceChildren(new Option("全部", "all"));
  for (const format of formats) select.appendChild(new Option(format, format));
  select.value = formats.includes(previous) ? previous : "all";
}

function applyFilters() {
  const query = $("searchInput").value.trim().toLowerCase();
  const minWidth = Math.max(0, Number($("minWidth").value) || 0);
  const minHeight = Math.max(0, Number($("minHeight").value) || 0);
  const format = $("formatFilter").value;

  state.filtered = state.images.filter(image => {
    if (state.dedupActive && image.similarGroup && image.similarKept === false) return false;
    if (minWidth && (!image.width || image.width < minWidth)) return false;
    if (minHeight && (!image.height || image.height < minHeight)) return false;
    if (format !== "all" && U.extensionLabel(image) !== format) return false;
    if (query) {
      const haystack = `${image.url} ${image.alt || ""} ${image.sources.join(" ")}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  state.visibleCount = PAGE_SIZE;
  renderGrid();
}

function sourceText(image) {
  return image.sources.map(source => SOURCE_NAMES[source] || source).join(" + ");
}

function createImageCard(image) {
  const card = document.createElement("article");
  card.className = `image-card${state.selected.has(image.id) ? " selected" : ""}`;
  card.dataset.imageId = image.id;

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "image-card-checkbox";
  checkbox.checked = state.selected.has(image.id);
  checkbox.setAttribute("aria-label", `选择 ${image.alt || image.url}`);
  card.appendChild(checkbox);

  const preview = document.createElement("div");
  preview.className = "preview";
  const img = document.createElement("img");
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.alt = image.alt || "图片预览";
  const badge = document.createElement("span");
  badge.className = "format-badge";
  badge.textContent = U.extensionLabel(image) + (image.similarGroup ? image.similarKept ? ` · 保留${image.similarGroup}` : ` · 副本${image.similarGroup}` : "");
  preview.append(img, badge);

  img.addEventListener("error", () => {
    img.remove();
    if (!preview.querySelector(".preview-fallback")) {
      const fallback = document.createElement("span");
      fallback.className = "preview-fallback";
      fallback.textContent = image.url.startsWith("blob:") ? "Blob 预览不可用\n仍可尝试下载" : "预览加载失败\n不影响尝试下载";
      fallback.style.whiteSpace = "pre-line";
      preview.prepend(fallback);
    }
  });
  img.src = image.url;

  const body = document.createElement("div");
  body.className = "card-body";
  const name = document.createElement("div");
  name.className = "file-name";
  name.textContent = U.filenameFromImage(image, state.images.indexOf(image), state.page?.title || "网页图片");
  name.title = image.url;
  const meta = document.createElement("div");
  meta.className = "card-meta";
  const dimensions = document.createElement("span");
  const source = document.createElement("span");
  source.className = "source-label";
  source.textContent = sourceText(image);
  source.title = sourceText(image);
  const updateDimensions = () => {
    dimensions.textContent = image.width && image.height ? `${image.width}×${image.height}` : "尺寸未知";
  };
  updateDimensions();
  img.addEventListener("load", () => {
    if (!image.width && img.naturalWidth) image.width = img.naturalWidth;
    if (!image.height && img.naturalHeight) image.height = img.naturalHeight;
    updateDimensions();
  });
  meta.append(dimensions, source);
  body.append(name, meta);
  card.append(preview, body);

  function toggle() {
    if (checkbox.checked) state.selected.add(image.id);
    else state.selected.delete(image.id);
    card.classList.toggle("selected", checkbox.checked);
    updateSummary();
  }
  checkbox.addEventListener("change", toggle);
  card.addEventListener("click", event => {
    if (event.target === checkbox) return;
    checkbox.checked = !checkbox.checked;
    toggle();
  });
  return card;
}

function renderGrid() {
  const grid = $("imageGrid");
  grid.replaceChildren();
  $("filters").hidden = state.images.length === 0;

  if (state.filtered.length === 0) {
    if (state.images.length === 0) {
      setEmptyState("没有发现图片", "可以尝试向下滚动页面触发懒加载，然后点击“重新扫描”。", true);
    } else {
      setEmptyState("没有符合筛选条件的图片", "降低最小尺寸、更换格式或清空搜索关键词后再试。", true);
    }
  } else {
    setEmptyState("", "", false);
    const fragment = document.createDocumentFragment();
    for (const image of state.filtered.slice(0, state.visibleCount)) fragment.appendChild(createImageCard(image));
    grid.appendChild(fragment);
  }

  const remaining = Math.max(0, state.filtered.length - state.visibleCount);
  $("loadMoreButton").hidden = remaining === 0;
  $("loadMoreButton").textContent = remaining ? `显示更多（还有 ${remaining} 张）` : "显示更多";
  updateSummary();
}

function updateSummary() {
  if (!state.busy && state.images.length) {
    const suffix = state.truncated ? " · 扫描已按上限截断" : "";
    $("summary").textContent = `共 ${state.images.length} 张 · 筛选后 ${state.filtered.length} 张 · 当前显示 ${Math.min(state.visibleCount, state.filtered.length)} 张${suffix}`;
  }
  $("selectedCount").textContent = `已选 ${state.selected.size} 张`;
  $("downloadButton").textContent = state.busy ? "处理中…" : state.selected.size ? `下载已选 ${state.selected.size} 张` : "批量下载";
  $("downloadButton").disabled = state.busy || state.selected.size === 0;
  $("zipButton").disabled = state.busy || state.selected.size === 0;
  $("dedupButton").disabled = state.busy || state.filtered.length < 2;
  $("dedupButton").textContent = state.busy && state.busyMode === "dedup" ? "分析中…" : state.dedupActive ? "取消相似去重" : "相似图去重";
}

function selectFiltered(mode) {
  for (const image of state.filtered) {
    if (mode === "select") state.selected.add(image.id);
    if (mode === "clear") state.selected.delete(image.id);
    if (mode === "invert") {
      if (state.selected.has(image.id)) state.selected.delete(image.id);
      else state.selected.add(image.id);
    }
  }
  renderGrid();
}

async function prepareBlobImage(image) {
  const results = await executeScript({
    target: { tabId: state.tabId },
    func: readBlobImageAsDataUrl,
    args: [image.url, 26214400]
  });
  const result = results[0]?.result;
  if (!result?.dataUrl) throw new Error("Blob 已失效或页面未返回图片数据");
  return result;
}

async function ensureImagePermissions(images) {
  const origins = [...new Set(images.flatMap(image => {
    if (!/^https?:\/\//i.test(image.url)) return [];
    try { return [`${new URL(image.url).origin}/*`]; } catch { return []; }
  }))];
  const granted = await requestPermissions(origins);
  if (!granted) throw new Error("未获得图片所在域名的读取权限，已取消操作");
}

async function fetchImageBlob(image, maxBytes = 26214400) {
  let url = image.url;
  let convertedMime = "";
  if (url.startsWith("blob:")) {
    const converted = await prepareBlobImage(image);
    url = converted.dataUrl;
    convertedMime = converted.mime || "";
  }
  const response = await fetch(url, { credentials: "include", redirect: "follow" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  if (maxBytes && blob.size > maxBytes) throw new Error(`图片超过 ${Math.round(maxBytes / 1048576)}MB 限制`);
  const mime = blob.type || response.headers.get("content-type") || convertedMime;
  if (/text\/html|application\/json/i.test(mime)) throw new Error(`返回内容不是图片：${mime}`);
  if (mime) image.mime = mime;
  return { blob, mime };
}

async function deduplicateSimilar() {
  if (state.busy) return;
  if (state.dedupActive) {
    state.dedupActive = false;
    applyFilters();
    showToast("已显示全部图片；被取消选择的副本不会自动重新勾选");
    return;
  }
  const candidates = state.filtered.slice(0, 300);
  if (candidates.length < 2) return;
  try {
    await ensureImagePermissions(candidates);
    setBusy(true, "dedup");
    showErrors([]);
    const errors = [];
    for (let index = 0; index < candidates.length; index++) {
      const image = candidates[index];
      $("actionHint").textContent = `正在分析相似图 ${index + 1}/${candidates.length}`;
      if (!image.hash) {
        try {
          const { blob } = await fetchImageBlob(image, 20971520);
          const result = await ImageBatchSimilarity.blobToDhash(blob);
          image.hash = result.hash;
          image.width = result.width;
          image.height = result.height;
        } catch (error) {
          errors.push({ name: U.filenameFromImage(image, index, state.page?.title), url: image.url, message: friendlyError(error) });
        }
      }
    }
    for (const image of state.images) {
      delete image.similarGroup;
      delete image.similarKept;
    }
    const result = ImageBatchSimilarity.groupSimilar(candidates, 5);
    showErrors(errors);
    if (!result.groups.length) {
      showToast(errors.length ? `未发现相似组；${errors.length} 张无法读取像素` : "未发现相似图片组", 4500);
      return;
    }
    if (confirm(`发现 ${result.groups.length} 组相似图片，将取消选择并隐藏 ${result.duplicateIds.length} 张较低分辨率副本。继续吗？`)) {
      state.dedupActive = true;
      for (const id of result.duplicateIds) state.selected.delete(id);
      applyFilters();
      showToast(`已保留各组最高分辨率图片，隐藏 ${result.duplicateIds.length} 张副本`, 4500);
    }
  } catch (error) {
    showErrors([{ name: "相似图去重", message: friendlyError(error), url: "" }]);
    showToast(friendlyError(error));
  } finally {
    setBusy(false);
    $("actionHint").textContent = "相似图无法读取像素时会保留，不会强行去重";
  }
}

async function downloadSelected() {
  if (state.busy || state.selected.size === 0) return;
  const selectedImages = state.images.filter(image => state.selected.has(image.id));
  if (selectedImages.length > 500) { showToast("单次最多处理 500 张，请先筛选"); return; }
  if (selectedImages.length > 100 && !confirm(`即将把 ${selectedImages.length} 张图片写入你选择的文件夹，确定继续吗？`)) return;
  setBusy(true, "download");
  showErrors([]);
  try {
    await ensureImagePermissions(selectedImages);
    await savePendingFolderBatch({
      createdAt: Date.now(),
      tabId: state.tabId,
      page: state.page,
      images: selectedImages.map(image => ({
        id: image.id, url: image.url, alt: image.alt || "", mime: image.mime || "",
        width: image.width || 0, height: image.height || 0
      }))
    });
    await createTab(chrome.runtime.getURL("folder-download.html"));
    showToast(`已准备 ${selectedImages.length} 张，请在新页面选择保存文件夹`, 4500);
  } catch (error) {
    showErrors([{ name: "文件夹下载", message: friendlyError(error), url: "" }]);
    showToast(friendlyError(error));
  } finally {
    $("actionHint").textContent = "文件夹下载在独立页面进行，可查看进度并重试失败项";
    setBusy(false);
  }
}

async function zipSelected() {
  if (state.busy || state.selected.size === 0) return;
  const selectedImages = state.images.filter(image => state.selected.has(image.id));
  if (selectedImages.length > 500) { showToast("单次最多处理 500 张，请先筛选"); return; }
  if (selectedImages.length > 50) {
    const minimumPacks = Math.ceil(selectedImages.length / 50);
    if (!confirm(`已选 ${selectedImages.length} 张，将按每包最多 50 张或 100MB 自动分包（至少 ${minimumPacks} 个 ZIP），保存到浏览器默认下载目录。继续吗？`)) return;
  }
  const errors = [];
  setBusy(true, "zip");
  showErrors([]);
  try {
    await ensureImagePermissions(selectedImages);
    const usedNames = new Set();
    let entries = [];
    let entriesBytes = 0;
    let packIndex = 0;
    let packedCount = 0;
    let totalZipBytes = 0;

    async function flushPack() {
      if (!entries.length) return;
      packIndex++;
      $("actionHint").textContent = `正在生成并保存第 ${packIndex} 个 ZIP`;
      const zipData = ImageBatchZip.createZip(entries);
      const zipName = U.sanitizeFilename(`${state.page?.title || "网页图片"}-图片-${String(packIndex).padStart(2, "0")}.zip`, `images-${packIndex}.zip`);
      const objectUrl = URL.createObjectURL(new Blob([zipData], { type: "application/zip" }));
      try {
        const downloadId = await startBrowserDownload({ url: objectUrl, filename: zipName, conflictAction: "uniquify", saveAs: false });
        await sendRuntime({
          type: "trackDownload", downloadId, filename: zipName, name: zipName,
          title: `${state.page?.title || "网页图片"} ZIP ${packIndex}`, pageUrl: state.page?.url || ""
        });
        setTimeout(() => URL.revokeObjectURL(objectUrl), 300000);
      } catch (error) {
        URL.revokeObjectURL(objectUrl);
        throw error;
      }
      packedCount += entries.length;
      totalZipBytes += zipData.length;
      entries = [];
      entriesBytes = 0;
    }

    for (let index = 0; index < selectedImages.length; index++) {
      const image = selectedImages[index];
      $("actionHint").textContent = `正在读取 ZIP 图片 ${index + 1}/${selectedImages.length}`;
      try {
        const { blob, mime } = await fetchImageBlob(image, 26214400);
        if (ImageBatchZip.shouldStartNewPack(entries.length, entriesBytes, blob.size)) await flushPack();
        const name = U.filenameFromImage(image, index, state.page?.title || "网页图片", mime);
        entries.push({ name: ImageBatchZip.uniqueName(name, usedNames), data: new Uint8Array(await blob.arrayBuffer()) });
        entriesBytes += blob.size;
      } catch (error) {
        errors.push({ name: U.filenameFromImage(image, index, state.page?.title), url: image.url, message: friendlyError(error) });
      }
    }
    await flushPack();
    if (!packIndex) throw new Error("没有可写入 ZIP 的图片");
    showErrors(errors);
    $("taskPanel").open = true;
    await loadTasks();
    showToast(`已提交 ${packIndex} 个 ZIP：共 ${packedCount} 张，${U.formatBytes(totalZipBytes)}${errors.length ? `；${errors.length} 张失败` : ""}`, 5500);
  } catch (error) {
    errors.push({ name: "ZIP 打包", message: friendlyError(error), url: "" });
    showErrors(errors);
    showToast(friendlyError(error));
  } finally {
    $("actionHint").textContent = "ZIP 自动分包并保存到浏览器默认下载目录";
    setBusy(false);
  }
}

async function startAutoScroll() {
  if (state.busy) return;
  setBusy(true, "scroll");
  showErrors([]);
  $("summary").textContent = "正在自动滚动并等待新图片加载…";
  let result;
  try {
    const [tab] = await queryTabs({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("没有找到当前标签页");
    state.tabId = tab.id;
    saveSettings();
    const results = await executeScript({
      target: { tabId: tab.id },
      func: autoScrollPage,
      args: [{
        maxRounds: Math.min(100, Math.max(1, Number($("scrollRounds").value) || 20)),
        delayMs: Math.min(10000, Math.max(300, Number($("scrollDelay").value) || 900)),
        clickLoadMore: $("clickLoadMore").checked,
        stableRounds: 3,
        restoreScroll: false
      }]
    });
    result = results[0]?.result;
    if (!result) throw new Error("页面未返回滚动结果");
  } catch (error) {
    showErrors([{ name: "自动滚动", message: friendlyError(error), url: "" }]);
    showToast(friendlyError(error));
  } finally {
    setBusy(false);
  }
  if (result) {
    showToast(`滚动完成：${result.rounds} 轮，点击“显示更多” ${result.clicks} 次；开始重新扫描`, 4000);
    await scanCurrentPage();
  }
}

async function stopAutoScroll() {
  if (!state.tabId) return;
  try {
    await executeScript({ target: { tabId: state.tabId }, func: stopAutoScrollPage });
    $("actionHint").textContent = "正在停止滚动，停止后仍会执行一次扫描";
  } catch (error) {
    showToast(friendlyError(error));
  }
}

async function loadTasks() {
  try {
    const response = await sendRuntime({ type: "getTasks" });
    state.tasks = response.tasks || [];
    renderTasks();
  } catch (error) {
    $("taskSummary").textContent = "（后台暂不可用）";
  }
}

async function revealSavedImages() {
  try {
    const response = await sendRuntime({ type: "revealSaved", pageUrl: state.page?.url || "" });
    showToast(response.mode === "file" ? `已定位：${response.name}` : "已打开浏览器默认下载目录");
  } catch (error) {
    showToast(friendlyError(error));
  }
}

function renderTasks() {
  const list = $("taskList");
  list.replaceChildren();
  const active = state.tasks.reduce((sum, task) => sum + task.stats.active, 0);
  const failed = state.tasks.reduce((sum, task) => sum + task.stats.failed, 0);
  $("taskSummary").textContent = state.tasks.length ? `（${active} 进行中，${failed} 失败）` : "";
  if (!state.tasks.length) {
    const empty = document.createElement("p");
    empty.className = "task-empty";
    empty.textContent = "暂无任务记录";
    list.appendChild(empty);
    return;
  }
  const statusNames = { complete: "已完成", downloading: "下载中", submitting: "提交中", queued: "等待中", interrupted: "已中断", error: "失败", paused: "已暂停" };
  for (const task of state.tasks) {
    const record = document.createElement("section");
    record.className = "task-record";
    const head = document.createElement("div");
    head.className = "task-head";
    const title = document.createElement("strong");
    title.textContent = task.title;
    title.title = task.pageUrl;
    const stats = document.createElement("span");
    stats.textContent = `${task.stats.complete}/${task.stats.total} 完成${task.stats.failed ? ` · ${task.stats.failed} 失败` : ""}`;
    head.append(title, stats);
    const meta = document.createElement("div");
    meta.className = "task-meta";
    const kindName = task.kind === "zip" ? "ZIP" : task.kind === "folder" ? "文件夹" : "图片";
    meta.textContent = `${kindName} · ${new Date(task.updatedAt).toLocaleString("zh-CN")}`;
    const actions = document.createElement("div");
    actions.className = "task-actions";
    if (task.stats.failed && task.kind === "files") {
      const retry = document.createElement("button");
      retry.className = "text-button";
      retry.textContent = "恢复/重试失败项";
      retry.addEventListener("click", async () => {
        retry.disabled = true;
        try {
          const response = await sendRuntime({ type: "retryTask", taskId: task.id });
          showToast(`已恢复 ${response.resumed} 项，重新下载 ${response.restarted} 项，无法恢复 ${response.unavailable} 项`, 4500);
          await loadTasks();
        } catch (error) { showToast(friendlyError(error)); }
        finally { retry.disabled = false; }
      });
      actions.appendChild(retry);
    }
    const remove = document.createElement("button");
    remove.className = "text-button";
    remove.textContent = "删除记录";
    remove.addEventListener("click", async () => {
      if (!confirm("只删除任务记录，不取消浏览器下载。继续吗？")) return;
      await sendRuntime({ type: "removeTask", taskId: task.id });
      await loadTasks();
    });
    actions.appendChild(remove);
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "文件明细";
    details.appendChild(summary);
    const items = document.createElement("ul");
    items.className = "task-items";
    for (const item of task.items.slice(0, 40)) {
      const row = document.createElement("li");
      row.textContent = `${item.name} — ${statusNames[item.status] || item.status}${item.error ? `：${item.error}` : ""}`;
      items.appendChild(row);
    }
    if (task.items.length > 40) {
      const row = document.createElement("li");
      row.textContent = `其余 ${task.items.length - 40} 项未展开`;
      items.appendChild(row);
    }
    details.appendChild(items);
    record.append(head, meta, actions, details);
    list.appendChild(record);
  }
}


function bindEvents() {
  $("scanButton").addEventListener("click", scanCurrentPage);
  $("autoScrollButton").addEventListener("click", startAutoScroll);
  $("stopScrollButton").addEventListener("click", stopAutoScroll);
  $("downloadButton").addEventListener("click", downloadSelected);
  $("zipButton").addEventListener("click", zipSelected);
  $("revealSavedButton").addEventListener("click", revealSavedImages);
  $("dedupButton").addEventListener("click", deduplicateSimilar);
  $("selectFiltered").addEventListener("click", () => selectFiltered("select"));
  $("invertFiltered").addEventListener("click", () => selectFiltered("invert"));
  $("clearSelection").addEventListener("click", () => {
    state.selected.clear();
    renderGrid();
  });
  $("loadMoreButton").addEventListener("click", () => {
    state.visibleCount += PAGE_SIZE;
    renderGrid();
  });

  for (const id of ["searchInput", "minWidth", "minHeight", "formatFilter"]) {
    $(id).addEventListener(id === "searchInput" ? "input" : "change", applyFilters);
  }
  for (const id of ["includeCss", "includeSrcset", "includePerformance", "includeLazy", "clickLoadMore", "scrollRounds", "scrollDelay"]) {
    $(id).addEventListener("change", saveSettings);
  }
  chrome.runtime.onMessage.addListener(message => {
    if (message?.type !== "tasksChanged") return;
    clearTimeout(state.tasksRefreshTimer);
    state.tasksRefreshTimer = setTimeout(loadTasks, 120);
  });
}

async function init() {
  restoreSettings();
  bindEvents();
  await Promise.all([scanCurrentPage(), loadTasks()]);
}

init();
