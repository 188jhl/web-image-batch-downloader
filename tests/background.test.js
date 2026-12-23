"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const source = fs.readFileSync(path.resolve(__dirname, "../background.js"), "utf8");
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

function createHarness() {
  const stored = {};
  const downloads = new Map();
  const listeners = {};
  let nextId = 0;
  let resumeCalls = 0;
  let shownId = 0;
  let defaultFolderShows = 0;
  let nextState = "in_progress";
  let nextError = "NETWORK_FAILED";
  const chrome = {
    storage: { local: {
      get(key, callback) { callback({ [key]: stored[key] }); },
      set(value, callback) { Object.assign(stored, structuredClone(value)); callback(); }
    } },
    downloads: {
      download(options, callback) {
        const id = ++nextId;
        downloads.set(id, { id, state: nextState, canResume: true, error: nextError, bytesReceived: 0, totalBytes: 100 });
        callback(id);
      },
      search(query, callback) { callback([downloads.get(query.id)].filter(Boolean)); },
      resume(id, callback) { resumeCalls++; downloads.get(id).state = "in_progress"; callback(); },
      show(id) { shownId = id; },
      showDefaultFolder() { defaultFolderShows++; },
      onChanged: { addListener(listener) { listeners.downloadChanged = listener; } }
    },
    runtime: {
      lastError: undefined,
      sendMessage() {},
      onMessage: { addListener(listener) { listeners.message = listener; } }
    }
  };
  vm.runInNewContext(source, { chrome, crypto: webcrypto, console, setTimeout, clearTimeout, structuredClone });
  const send = message => new Promise(resolve => listeners.message(message, {}, resolve));
  return {
    send, downloads,
    setNextFailure(error = "NETWORK_FAILED") { nextState = "interrupted"; nextError = error; },
    resumeCalls: () => resumeCalls,
    shownId: () => shownId,
    defaultFolderShows: () => defaultFolderShows,
    async changed(id, state) { listeners.downloadChanged({ id, state: { current: state } }); await tick(); }
  };
}

function batch(url = "https://example.com/photo.jpg") {
  return {
    type: "downloadBatch", page: { title: "测试", url: "https://example.com/" },
    items: [{ url, name: "photo.jpg", filename: "测试/photo.jpg" }]
  };
}

test("可续传的浏览器中断优先调用 downloads.resume，并同步完成状态", async () => {
  const harness = createHarness();
  harness.setNextFailure("NETWORK_FAILED");
  const created = await harness.send(batch());
  const item = created.task.items[0];
  const browserId = [...harness.downloads.keys()][0];
  assert.equal(item.status, "interrupted");
  const retried = await harness.send({ type: "retryTask", taskId: created.task.id });
  assert.equal(retried.resumed, 1);
  assert.equal(retried.restarted, 0);
  assert.equal(harness.resumeCalls(), 1);
  await harness.changed(browserId, "complete");
  const current = await harness.send({ type: "getTasks" });
  assert.equal(current.tasks[0].stats.complete, 1);
});

test("内容长度不一致时放弃旧响应并重新创建下载", async () => {
  const harness = createHarness();
  harness.setNextFailure("SERVER_CONTENT_LENGTH_MISMATCH");
  const created = await harness.send(batch());
  const retried = await harness.send({ type: "retryTask", taskId: created.task.id });
  assert.equal(retried.resumed, 0);
  assert.equal(retried.restarted, 1);
  assert.equal(harness.resumeCalls(), 0);
  assert.equal(harness.downloads.size, 2);
});

test("临时 Data URL 在浏览器下载项已消失时给出不可恢复提示", async () => {
  const harness = createHarness();
  harness.setNextFailure("NETWORK_FAILED");
  const created = await harness.send(batch("data:image/png;base64,iVBORw0KGgo="));
  harness.downloads.clear();
  const retried = await harness.send({ type: "retryTask", taskId: created.task.id });
  assert.equal(retried.unavailable, 1);
  assert.match(retried.task.items[0].error, /无法跨会话恢复/);
});

test("极小 ZIP 在登记前已完成时通过主动对账记录完成", async () => {
  const harness = createHarness();
  harness.setNextFailure("NETWORK_FAILED");
  // 先建立一个下载项，再改成完成状态，模拟 trackDownload 收到 ID 时已经完成。
  const created = await harness.send(batch());
  const id = [...harness.downloads.keys()][0];
  harness.downloads.get(id).state = "complete";
  const tracked = await harness.send({
    type: "trackDownload", title: "测试 ZIP", filename: "测试/images.zip", name: "images.zip", downloadId: id
  });
  assert.equal(tracked.task.stats.complete, 1);
});

test("查看保存图片优先定位当前网站已完成的文件", async () => {
  const harness = createHarness();
  const created = await harness.send(batch());
  const id = [...harness.downloads.keys()][0];
  harness.downloads.get(id).state = "complete";
  await harness.changed(id, "complete");
  const revealed = await harness.send({ type: "revealSaved", pageUrl: "https://example.com/" });
  assert.equal(revealed.mode, "file");
  assert.equal(harness.shownId(), id);
  assert.equal(harness.defaultFolderShows(), 0);
});

test("没有可定位文件时打开浏览器默认下载目录", async () => {
  const harness = createHarness();
  const revealed = await harness.send({ type: "revealSaved", pageUrl: "https://example.com/" });
  assert.equal(revealed.mode, "default");
  assert.equal(harness.shownId(), 0);
  assert.equal(harness.defaultFolderShows(), 1);
});

test("文件夹任务记录完成状态并中断未处理项目", async () => {
  const harness = createHarness();
  const created = await harness.send({
    type: "createFolderTask", page: { title: "文件夹测试", url: "https://example.com/" },
    items: [
      { id: "a", url: "https://example.com/a.jpg", name: "a.jpg" },
      { id: "b", url: "https://example.com/b.jpg", name: "b.jpg" }
    ]
  });
  assert.equal(created.task.kind, "folder");
  const updated = await harness.send({
    type: "updateFolderItem", taskId: created.task.id, itemId: "a", status: "complete",
    filename: "a (2).jpg", receivedBytes: 123, totalBytes: 123
  });
  assert.equal(updated.task.items[0].filename, "a (2).jpg");
  assert.equal(updated.task.stats.complete, 1);
  const interrupted = await harness.send({ type: "interruptFolderTask", taskId: created.task.id });
  assert.equal(interrupted.task.items[1].status, "interrupted");
  assert.equal(interrupted.task.stats.failed, 1);
});
