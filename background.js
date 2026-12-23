"use strict";

const TASKS_KEY = "imageBatchTasksV1";
const MAX_TASKS = 20;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
let tasks = [];
let loadPromise;
let saveQueue = Promise.resolve();

function storageGet(key) {
  return new Promise((resolve, reject) => chrome.storage.local.get(key, result => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve(result[key]);
  }));
}
function storageSet(value) {
  return new Promise((resolve, reject) => chrome.storage.local.set({ [TASKS_KEY]: value }, () => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve();
  }));
}
function downloadsDownload(options) {
  return new Promise((resolve, reject) => chrome.downloads.download(options, id => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve(id);
  }));
}
function downloadsSearch(query) {
  return new Promise((resolve, reject) => chrome.downloads.search(query, items => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve(items);
  }));
}
function downloadsResume(id) {
  return new Promise((resolve, reject) => chrome.downloads.resume(id, () => {
    const error = chrome.runtime.lastError;
    if (error) reject(new Error(error.message)); else resolve();
  }));
}

async function ready() {
  if (!loadPromise) {
    loadPromise = (async () => {
      tasks = (await storageGet(TASKS_KEY)) || [];
      const cutoff = Date.now() - RETENTION_MS;
      tasks = tasks.filter(task => task.updatedAt >= cutoff).slice(0, MAX_TASKS);
      await reconcileTasks();
    })().catch(error => {
      console.error("任务记录初始化失败", error);
      tasks = [];
    });
  }
  return loadPromise;
}

function taskStats(task) {
  const stats = { total: task.items.length, complete: 0, active: 0, failed: 0 };
  for (const item of task.items) {
    if (item.status === "complete") stats.complete++;
    else if (["interrupted", "error"].includes(item.status)) stats.failed++;
    else stats.active++;
  }
  return stats;
}

function publicTask(task) {
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    pageUrl: task.pageUrl,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    stats: taskStats(task),
    items: task.items.map(item => ({
      id: item.id,
      name: item.name,
      filename: item.filename,
      status: item.status,
      error: item.error || "",
      resumeable: task.kind === "files" && Boolean(item.url || item.downloadId),
      receivedBytes: item.receivedBytes || 0,
      totalBytes: item.totalBytes || 0
    }))
  };
}

function notify() {
  chrome.runtime.sendMessage({ type: "tasksChanged" }, () => void chrome.runtime.lastError);
}

function persist() {
  const snapshot = tasks.map(task => ({ ...task, updatedAt: task.updatedAt || Date.now() }));
  saveQueue = saveQueue.then(async () => {
    await storageSet(snapshot);
    notify();
  }).catch(error => console.error("保存任务记录失败", error));
  return saveQueue;
}

function newId(prefix = "task") {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

function validateFilename(filename) {
  const value = String(filename || "");
  if (!value || value.startsWith("/") || /^[a-z]:/i.test(value) || /[\u0000-\u001f]/.test(value)) {
    throw new Error("下载文件名不安全");
  }
  if (value.replace(/\\/g, "/").split("/").includes("..")) throw new Error("下载路径不能包含上级目录");
  return value.replace(/\\/g, "/");
}

async function startItem(task, item, url) {
  item.status = "submitting";
  item.error = "";
  try {
    const id = await downloadsDownload({ url, filename: item.filename, conflictAction: "uniquify", saveAs: false });
    item.downloadId = id;
    item.status = "downloading";
  } catch (error) {
    item.status = "error";
    item.error = error.message;
  }
  task.updatedAt = Date.now();
}

async function createBatch(message) {
  if (!Array.isArray(message.items) || !message.items.length) throw new Error("没有可下载的图片");
  if (message.items.length > 500) throw new Error("单批最多提交 500 张图片");
  const task = {
    id: newId(),
    kind: "files",
    title: String(message.page?.title || "网页图片").slice(0, 200),
    pageUrl: String(message.page?.url || "").slice(0, 2000),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    items: message.items.map((entry, index) => {
      const isHttp = /^https?:\/\//i.test(entry.url);
      return {
        id: `${Date.now().toString(36)}-${index}`,
        name: String(entry.name || `image-${index + 1}`).slice(0, 200),
        filename: validateFilename(entry.filename),
        url: isHttp ? entry.url : "",
        sourceKind: isHttp ? "http" : entry.url.startsWith("blob:") ? "blob" : "data",
        downloadId: null,
        status: "queued",
        error: "",
        receivedBytes: 0,
        totalBytes: 0
      };
    })
  };
  tasks.unshift(task);
  tasks = tasks.slice(0, MAX_TASKS);
  await persist();
  for (let index = 0; index < task.items.length; index++) {
    await startItem(task, task.items[index], message.items[index].url);
    if (index % 5 === 4) await persist();
  }
  await persist();
  // 很小的文件可能在下载 ID 写入任务前就已经完成；主动对账避免永久停留在“下载中”。
  await reconcileTasks();
  return { task: publicTask(task) };
}

async function trackDownload(message) {
  const task = {
    id: newId("zip"),
    kind: "zip",
    title: String(message.title || "图片 ZIP").slice(0, 200),
    pageUrl: String(message.pageUrl || "").slice(0, 2000),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    items: [{
      id: newId("item"),
      name: String(message.name || "images.zip"),
      filename: validateFilename(message.filename),
      url: "",
      sourceKind: "zip",
      downloadId: message.downloadId,
      status: "downloading",
      error: "",
      receivedBytes: 0,
      totalBytes: 0
    }]
  };
  tasks.unshift(task);
  tasks = tasks.slice(0, MAX_TASKS);
  await persist();
  await reconcileTasks();
  return { task: publicTask(task) };
}

async function createFolderTask(message) {
  if (!Array.isArray(message.items) || !message.items.length) throw new Error("没有可写入文件夹的图片");
  if (message.items.length > 500) throw new Error("单批最多处理 500 张图片");
  const task = {
    id: newId("folder"),
    kind: "folder",
    title: String(message.page?.title || "网页图片").slice(0, 200),
    pageUrl: String(message.page?.url || "").slice(0, 2000),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    items: message.items.map((entry, index) => {
      const sourceUrl = String(entry.url || "");
      const isHttp = /^https?:\/\//i.test(sourceUrl);
      return {
        id: String(entry.id || `folder-${index}`).slice(0, 120),
        name: String(entry.name || `image-${index + 1}`).slice(0, 200),
        filename: validateFilename(entry.name || `image-${index + 1}`),
        url: isHttp ? sourceUrl : "",
        sourceKind: isHttp ? "http" : sourceUrl.startsWith("blob:") ? "blob" : "data",
        downloadId: null,
        status: "queued",
        error: "",
        receivedBytes: 0,
        totalBytes: 0
      };
    })
  };
  tasks.unshift(task);
  tasks = tasks.slice(0, MAX_TASKS);
  await persist();
  return { task: publicTask(task) };
}

async function updateFolderItem(message) {
  const task = tasks.find(entry => entry.id === message.taskId && entry.kind === "folder");
  if (!task) throw new Error("文件夹任务已过期或不存在");
  const item = task.items.find(entry => entry.id === String(message.itemId));
  if (!item) throw new Error("文件夹任务中没有该图片");
  if (!["complete", "error"].includes(message.status)) throw new Error("不支持的文件夹任务状态");
  item.status = message.status;
  item.error = String(message.error || "").slice(0, 500);
  if (message.filename) {
    item.filename = validateFilename(message.filename);
    item.name = item.filename;
  }
  item.receivedBytes = Math.max(0, Number(message.receivedBytes) || 0);
  item.totalBytes = Math.max(0, Number(message.totalBytes) || item.receivedBytes);
  task.updatedAt = Date.now();
  await persist();
  return { task: publicTask(task) };
}

async function interruptFolderTask(taskId) {
  const task = tasks.find(entry => entry.id === taskId && entry.kind === "folder");
  if (!task) return { ok: true };
  for (const item of task.items) {
    if (["queued", "downloading"].includes(item.status)) {
      item.status = "interrupted";
      item.error = "文件夹下载页已关闭或用户停止";
    }
  }
  task.updatedAt = Date.now();
  await persist();
  return { task: publicTask(task) };
}

async function retryTask(taskId) {
  const task = tasks.find(entry => entry.id === taskId);
  if (!task) throw new Error("任务已过期或不存在");
  if (task.kind === "zip") throw new Error("ZIP 是临时生成的文件，请重新选择图片后打包");
  if (task.kind === "folder") throw new Error("请在文件夹下载页重试失败项");
  let resumed = 0, restarted = 0, unavailable = 0;
  for (const item of task.items) {
    if (!["interrupted", "error", "queued"].includes(item.status)) continue;
    let canResume = false;
    // 内容长度不一致说明旧响应本身不可靠；即使浏览器给出 canResume，也重新请求完整文件。
    if (item.downloadId && item.error !== "SERVER_CONTENT_LENGTH_MISMATCH") {
      const [download] = await downloadsSearch({ id: item.downloadId });
      if (download?.state === "interrupted" && download.canResume) {
        try {
          await downloadsResume(item.downloadId);
          item.status = "downloading";
          item.error = "";
          resumed++;
          canResume = true;
        } catch (error) {
          item.error = error.message;
        }
      }
    }
    if (canResume) continue;
    if (item.url) {
      await startItem(task, item, item.url);
      if (item.status === "downloading") restarted++;
      else unavailable++;
    } else {
      item.status = "error";
      const previousError = item.error;
      item.error = `临时 Blob/Data 图片无法跨会话恢复，请回到原页面重新扫描${previousError ? `（原错误：${previousError}）` : ""}`;
      unavailable++;
    }
    task.updatedAt = Date.now();
    await persist();
  }
  return { task: publicTask(task), resumed, restarted, unavailable };
}

async function reconcileTasks() {
  const activeItems = tasks.flatMap(task => task.items
    .filter(item => item.downloadId && !["complete", "error"].includes(item.status))
    .map(item => ({ task, item })));
  let changed = false;
  for (const { task, item } of activeItems) {
    const [download] = await downloadsSearch({ id: item.downloadId });
    if (!download) continue;
    if (download.state === "complete") item.status = "complete";
    else if (download.state === "interrupted") { item.status = "interrupted"; item.error = download.error || ""; }
    else item.status = download.paused ? "paused" : "in_progress" === download.state ? "downloading" : item.status;
    item.receivedBytes = download.bytesReceived || 0;
    item.totalBytes = download.totalBytes || 0;
    task.updatedAt = Date.now();
    changed = true;
  }
  if (changed) await persist();
}

async function revealSaved(message) {
  const completed = tasks.flatMap(task => task.items
    .filter(item => item.status === "complete" && item.downloadId)
    .map(item => ({ task, item })));
  completed.sort((a, b) => b.task.updatedAt - a.task.updatedAt);
  const ordered = [
    ...completed.filter(entry => entry.task.kind === "files" && entry.task.pageUrl === message.pageUrl),
    ...completed.filter(entry => entry.task.kind === "files" && entry.task.pageUrl !== message.pageUrl),
    ...completed.filter(entry => entry.task.kind === "zip")
  ];
  for (const { item } of ordered) {
    const [download] = await downloadsSearch({ id: item.downloadId });
    if (download?.state !== "complete" || download.exists === false) continue;
    if (typeof chrome.downloads.show !== "function") break;
    chrome.downloads.show(item.downloadId);
    return { mode: "file", name: item.name };
  }
  if (typeof chrome.downloads.showDefaultFolder !== "function") throw new Error("当前浏览器不支持打开下载目录");
  chrome.downloads.showDefaultFolder();
  return { mode: "default" };
}

chrome.downloads.onChanged.addListener(delta => {
  (async () => {
    await ready();
    for (const task of tasks) {
      const item = task.items.find(entry => entry.downloadId === delta.id);
      if (!item) continue;
      if (delta.state?.current === "complete") item.status = "complete";
      if (delta.state?.current === "interrupted") item.status = "interrupted";
      if (delta.state?.current === "in_progress") item.status = "downloading";
      if (delta.paused) item.status = delta.paused.current ? "paused" : "downloading";
      if (delta.error) item.error = delta.error.current || "";
      if (delta.receivedBytes) item.receivedBytes = delta.receivedBytes.current;
      if (delta.totalBytes) item.totalBytes = delta.totalBytes.current;
      task.updatedAt = Date.now();
      await persist();
      break;
    }
  })().catch(error => console.error("更新下载状态失败", error));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message?.type) return;
  (async () => {
    await ready();
    if (message.type === "downloadBatch") return createBatch(message);
    if (message.type === "trackDownload") return trackDownload(message);
    if (message.type === "createFolderTask") return createFolderTask(message);
    if (message.type === "updateFolderItem") return updateFolderItem(message);
    if (message.type === "interruptFolderTask") return interruptFolderTask(message.taskId);
    if (message.type === "retryTask") return retryTask(message.taskId);
    if (message.type === "getTasks") return { tasks: tasks.map(publicTask) };
    if (message.type === "revealSaved") return revealSaved(message);
    if (message.type === "removeTask") {
      tasks = tasks.filter(task => task.id !== message.taskId);
      await persist();
      return { ok: true };
    }
    throw new Error("未知后台消息");
  })().then(sendResponse).catch(error => sendResponse({ error: error.message }));
  return true;
});

ready();
