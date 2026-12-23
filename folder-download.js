"use strict";

const $ = id => document.getElementById(id);
const U = globalThis.ImageBatchUtils;
const Writer = globalThis.ImageBatchFolderWriter;
const D = globalThis.ImageBatchDiagnostics;
const PENDING_KEY = "imageBatchFolderPendingV1";
const MAX_IMAGE_BYTES = 26214400;
const state = {
  batch: null,
  directory: null,
  taskId: "",
  running: false,
  stopRequested: false,
  results: new Map(),
  rows: new Map(),
  events: [],
  startedAt: "",
  logName: "",
  logHandle: null,
  logError: ""
};

function storageArea() { return chrome.storage.session || chrome.storage.local; }
function storageGet(key) {
  return new Promise((resolve, reject) => storageArea().get(key, result => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve(result[key]);
  }));
}
function sendRuntime(message) {
  return new Promise((resolve, reject) => chrome.runtime.sendMessage(message, response => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message));
    else if (response?.error) reject(new Error(response.error));
    else resolve(response);
  }));
}
function executeScript(details) {
  return new Promise((resolve, reject) => chrome.scripting.executeScript(details, results => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve(results || []);
  }));
}
function friendlyError(error, phase = "") {
  return D.displayError(error, phase);
}

function recordEvent(type, title, details = {}) {
  state.events.push({ time: new Date().toISOString(), type, title, ...details });
  // 防止用户长时间反复重试造成无限增长；正常 500 张任务远低于此上限。
  if (state.events.length > 4000) state.events.splice(0, state.events.length - 4000);
}

function buildLogText() {
  return D.formatReport({
    version: chrome.runtime.getManifest().version,
    startedAt: state.startedAt,
    page: state.batch?.page || null,
    directoryName: state.directory?.name || "",
    logName: state.logName,
    logError: state.logError,
    results: [...state.results.values()],
    events: state.events
  });
}

async function persistLog() {
  if (!state.directory) return false;
  try {
    if (!state.logHandle) {
      const desiredName = D.createLogName();
      state.logName = await Writer.uniqueNameInDirectory(state.directory, desiredName);
      state.logHandle = await state.directory.getFileHandle(state.logName, { create: true });
    }
    state.logError = "";
    await Writer.writeTextToHandle(state.logHandle, buildLogText());
    $("logStatus").classList.remove("error");
    $("logStatus").textContent = `诊断日志已保存：${state.logName}（与图片位于同一文件夹）`;
    return true;
  } catch (error) {
    state.logError = `${error?.name || "Error"}: ${error?.message || error}`;
    $("logStatus").classList.add("error");
    $("logStatus").textContent = `日志未能写入文件夹：${state.logError}。可点击“导出诊断日志”保存到浏览器下载目录。`;
    return false;
  }
}

async function exportLog() {
  const button = $("exportLogButton");
  button.disabled = true;
  const filename = state.logName || D.createLogName();
  const objectUrl = URL.createObjectURL(new Blob([buildLogText()], { type: "text/plain;charset=utf-8" }));
  try {
    await new Promise((resolve, reject) => {
      chrome.downloads.download({ url: objectUrl, filename, conflictAction: "uniquify", saveAs: false }, () => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message)); else resolve();
      });
    });
    $("logStatus").classList.remove("error");
    $("logStatus").textContent = `诊断日志“${filename}”已提交到浏览器默认下载目录。`;
  } catch (error) {
    $("logStatus").classList.add("error");
    $("logStatus").textContent = `导出日志失败：${friendlyError(error)}`;
  } finally {
    button.disabled = false;
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  }
}

function buildRows() {
  $("fileList").replaceChildren();
  state.rows.clear();
  state.results.clear();
  state.batch.images.forEach((image, index) => {
    const id = String(image.id || `image-${index}`);
    const name = U.filenameFromImage(image, index, state.batch.page?.title || "网页图片");
    state.results.set(id, { status: "queued", name, error: "" });
    const row = document.createElement("li");
    const nameNode = document.createElement("span");
    nameNode.className = "name";
    nameNode.textContent = name;
    nameNode.title = image.url;
    const status = document.createElement("span");
    status.className = "status";
    status.textContent = "等待";
    row.append(nameNode, status);
    $("fileList").appendChild(row);
    state.rows.set(id, row);
  });
}

function updateRow(image, index, status, message = "", filename = "") {
  const id = String(image.id || `image-${index}`);
  const result = state.results.get(id) || {};
  result.status = status;
  result.error = message;
  if (filename) result.name = filename;
  state.results.set(id, result);
  const row = state.rows.get(id);
  if (row) {
    row.className = status === "complete" ? "complete" : status === "error" || status === "interrupted" ? "failed" : "";
    row.querySelector(".name").textContent = result.name;
    row.querySelector(".status").textContent = message || ({ queued: "等待", downloading: "下载中", complete: "已完成", error: "失败", interrupted: "已停止" }[status] || status);
  }
  updateProgress();
}

function updateProgress() {
  const values = [...state.results.values()];
  const complete = values.filter(item => item.status === "complete").length;
  const failed = values.filter(item => item.status === "error" || item.status === "interrupted").length;
  const processed = complete + failed;
  $("progress").max = Math.max(1, values.length);
  $("progress").value = processed;
  $("batchSummary").textContent = `共 ${values.length} 张 · 已完成 ${complete} 张${failed ? ` · 失败/停止 ${failed} 张` : ""}`;
  return { complete, failed, processed };
}

async function fetchImage(image) {
  let url = image.url;
  let convertedMime = image.mime || "";
  let phase = "准备图片";
  const diagnostics = { sourceUrl: D.safeUrl(image.url), httpStatus: "", responseUrl: "", redirected: false, mime: "" };
  try {
    if (url.startsWith("blob:")) {
      phase = "读取原网页 Blob";
      if (!state.batch.tabId) throw new Error("缺少原网页信息，无法读取 Blob");
      const results = await executeScript({
        target: { tabId: state.batch.tabId },
        func: readBlobImageAsDataUrl,
        args: [url, MAX_IMAGE_BYTES]
      });
      const converted = results[0]?.result;
      if (!converted?.dataUrl) throw new Error("Blob 已失效，请回到原网页重新扫描");
      url = converted.dataUrl;
      convertedMime = converted.mime || convertedMime;
    }
    phase = "发起网络请求";
    const response = await fetch(url, { credentials: "include", redirect: "follow" });
    diagnostics.httpStatus = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
    diagnostics.responseUrl = D.safeUrl(response.url);
    diagnostics.redirected = response.redirected;
    diagnostics.mime = response.headers.get("content-type") || convertedMime;
    phase = "检查 HTTP 响应";
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const declaredLength = Number(response.headers.get("content-length") || 0);
    if (declaredLength > MAX_IMAGE_BYTES) throw new Error("图片超过 25MB，未进行内存读取");
    const mime = response.headers.get("content-type") || convertedMime;
    if (/text\/html|application\/json/i.test(mime)) throw new Error(`返回内容不是图片：${mime}`);
    phase = "读取响应内容";
    const blob = await response.blob();
    if (blob.size > MAX_IMAGE_BYTES) throw new Error("图片超过 25MB，未进行内存读取");
    return { blob, mime: blob.type || mime, diagnostics };
  } catch (error) {
    error.phase = error.phase || phase;
    error.diagnostics = { ...diagnostics, ...(error.diagnostics || {}) };
    throw error;
  }
}

async function createTask() {
  if (state.taskId) return;
  const response = await sendRuntime({
    type: "createFolderTask",
    page: state.batch.page,
    items: state.batch.images.map((image, index) => ({
      id: String(image.id || `image-${index}`),
      url: image.url,
      name: U.filenameFromImage(image, index, state.batch.page?.title || "网页图片")
    }))
  });
  state.taskId = response.task.id;
}

async function updateTask(image, index, status, details = {}) {
  if (!state.taskId) return;
  await sendRuntime({
    type: "updateFolderItem",
    taskId: state.taskId,
    itemId: String(image.id || `image-${index}`),
    status,
    ...details
  });
}

async function processImages(images) {
  if (!state.directory || state.running || !images.length) return;
  state.running = true;
  state.stopRequested = false;
  $("chooseButton").hidden = true;
  $("retryButton").hidden = true;
  $("stopButton").hidden = false;
  $("stopButton").disabled = false;
  try {
    for (const image of images) {
      if (state.stopRequested) break;
      const index = state.batch.images.indexOf(image);
      const started = Date.now();
      const originalName = U.filenameFromImage(image, index, state.batch.page?.title || "网页图片");
      updateRow(image, index, "downloading");
      $("currentItem").textContent = `正在处理第 ${index + 1} 张：${image.alt || image.url}`;
      try {
        const { blob, mime, diagnostics } = await fetchImage(image);
        const filename = U.filenameFromImage(image, index, state.batch.page?.title || "网页图片", mime);
        let written;
        try {
          written = await Writer.writeBlobToDirectory(state.directory, filename, blob);
        } catch (error) {
          error.phase = "写入文件夹";
          throw error;
        }
        updateRow(image, index, "complete", `${written.name} · ${U.formatBytes(written.bytes)}`, written.name);
        await updateTask(image, index, "complete", { filename: written.name, receivedBytes: written.bytes, totalBytes: written.bytes });
        recordEvent("image_complete", "图片保存完成", {
          ...diagnostics, file: originalName, savedAs: written.name, bytes: written.bytes, durationMs: Date.now() - started
        });
      } catch (error) {
        const phase = error.phase || "读取或写入图片";
        const message = friendlyError(error, phase);
        updateRow(image, index, "error", message);
        await updateTask(image, index, "error", { error: message });
        recordEvent("image_error", "图片处理失败", {
          ...(error.diagnostics || { sourceUrl: D.safeUrl(image.url) }),
          file: originalName, phase, errorName: error?.name || "Error", error: String(error?.message || error),
          advice: D.adviceFor(error, phase), durationMs: Date.now() - started
        });
      }
      // 每处理完一张就重写一次小型文本日志，关闭页面后也能保留最近进度。
      await persistLog();
    }
    if (state.stopRequested) {
      let interrupted = 0;
      for (const image of state.batch.images) {
        const index = state.batch.images.indexOf(image);
        const id = String(image.id || `image-${index}`);
        if (["queued", "downloading"].includes(state.results.get(id)?.status)) {
          updateRow(image, index, "interrupted", "已停止");
          interrupted++;
        }
      }
      recordEvent("stop", "用户停止下载", { message: `本轮剩余 ${interrupted} 张标记为停止，已完成文件保持不变` });
      await sendRuntime({ type: "interruptFolderTask", taskId: state.taskId });
    }
  } finally {
    const stats = updateProgress();
    recordEvent("batch_end", "本轮处理结束", { message: `完成 ${stats.complete} 张，失败或停止 ${stats.failed} 张` });
    await persistLog();
    state.running = false;
    $("stopButton").hidden = true;
    const failedImages = state.batch.images.filter((image, index) => state.results.get(String(image.id || `image-${index}`))?.status === "error");
    $("retryButton").hidden = failedImages.length === 0;
    $("currentItem").textContent = stats.failed
      ? `已保存到“${state.directory.name}”；${stats.complete} 张完成，${stats.failed} 张失败或停止。失败说明见诊断日志。`
      : `全部 ${stats.complete} 张已保存到“${state.directory.name}”。诊断日志也在此目录。`;
  }
}

async function chooseDirectory() {
  if (state.running || !state.batch) return;
  if (typeof window.showDirectoryPicker !== "function") {
    $("currentItem").textContent = "当前浏览器不支持目录选择，请使用桌面版 Chrome 或 Edge，或改用 ZIP。";
    return;
  }
  let directory;
  try {
    // 必须作为点击处理中的第一个异步操作，避免丢失用户激活状态。
    directory = await window.showDirectoryPicker({ id: "image-batch-downloader", mode: "readwrite", startIn: "downloads" });
  } catch (error) {
    if (error?.name !== "AbortError") $("currentItem").textContent = friendlyError(error);
    return;
  }
  state.directory = directory;
  state.logHandle = null;
  state.logName = "";
  state.logError = "";
  $("directoryName").textContent = `保存到：${directory.name}`;
  if (!state.startedAt) state.startedAt = new Date().toISOString();
  recordEvent("directory_selected", "选择保存目录", { message: `目录名称：${directory.name}；未读取或映射本机绝对路径` });
  try {
    await createTask();
    recordEvent("batch_start", "开始下载", { message: `待处理 ${state.batch.images.length} 张，逐张读取并写入` });
    await persistLog();
    const pending = state.batch.images.filter((image, index) => state.results.get(String(image.id || `image-${index}`))?.status !== "complete");
    await processImages(pending);
  } catch (error) {
    recordEvent("task_error", "任务初始化或调度失败", { phase: "任务调度", errorName: error?.name || "Error", error: String(error?.message || error), advice: D.adviceFor(error, "任务调度") });
    await persistLog();
    $("currentItem").textContent = friendlyError(error);
    $("chooseButton").hidden = false;
  }
}

async function retryFailed() {
  if (!state.directory || state.running) return;
  try {
    if (state.directory.queryPermission && await state.directory.queryPermission({ mode: "readwrite" }) !== "granted") {
      if (await state.directory.requestPermission({ mode: "readwrite" }) !== "granted") throw new Error("没有获得文件夹写入权限");
    }
    const failed = state.batch.images.filter((image, index) => state.results.get(String(image.id || `image-${index}`))?.status === "error");
    recordEvent("retry_start", "开始重试失败项", { message: `本次重试 ${failed.length} 张；保留之前的失败事件` });
    await persistLog();
    await processImages(failed);
  } catch (error) {
    recordEvent("retry_error", "重试无法开始", { phase: "重试准备", errorName: error?.name || "Error", error: String(error?.message || error), advice: D.adviceFor(error, "重试准备") });
    await persistLog();
    $("currentItem").textContent = friendlyError(error);
  }
}

async function init() {
  try {
    const batch = await storageGet(PENDING_KEY);
    if (!batch?.images?.length) {
      $("batchSummary").textContent = "没有待下载图片";
      $("currentItem").textContent = "请回到图集助手弹窗，重新选择图片并点击“选择文件夹下载”。";
      $("chooseButton").disabled = true;
      return;
    }
    state.batch = batch;
    $("pageLabel").textContent = `${batch.page?.hostname || "当前网页"} · ${batch.page?.title || "网页图片"}`;
    $("batchSummary").textContent = `已准备 ${batch.images.length} 张图片`;
    buildRows();
    updateProgress();
  } catch (error) {
    $("batchSummary").textContent = "读取任务失败";
    $("currentItem").textContent = friendlyError(error);
    $("chooseButton").disabled = true;
  }
}

$("chooseButton").addEventListener("click", chooseDirectory);
$("retryButton").addEventListener("click", retryFailed);
$("exportLogButton").addEventListener("click", exportLog);
$("stopButton").addEventListener("click", () => {
  state.stopRequested = true;
  $("stopButton").disabled = true;
  $("currentItem").textContent = "将在当前图片处理后停止…";
});
window.addEventListener("pagehide", () => {
  if (state.running && state.taskId) chrome.runtime.sendMessage({ type: "interruptFolderTask", taskId: state.taskId });
});
init();
