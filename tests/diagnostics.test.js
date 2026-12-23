"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const D = require("../diagnostics.js");

test("日志地址移除查询参数和片段，保留可用于定位的域名与路径", () => {
  const result = D.safeUrl("https://user:password@cdn.example.com/path/photo.jpg?token=secret&x=1#private");
  assert.equal(result, "https://cdn.example.com/path/photo.jpg");
  assert.equal(result.includes("secret"), false);
  assert.equal(result.includes("private"), false);
});

test("Data URL 不记录图片内容，Blob 标识被简化", () => {
  const data = D.safeUrl("data:image/png;base64,SECRET_IMAGE_CONTENT");
  assert.equal(data.includes("SECRET_IMAGE_CONTENT"), false);
  assert.match(data, /image\/png/);
  const blob = D.safeUrl("blob:https://example.com/12345678-private-id");
  assert.equal(blob.includes("12345678-private-id"), false);
  assert.match(blob, /https:\/\/example.com/);
});

test("日志文件名使用本地时间且适合 Windows 文件系统", () => {
  const name = D.createLogName(new Date(2026, 11, 23, 9, 8, 7));
  assert.equal(name, "图集助手-下载日志-20261223-090807.log");
  assert.equal(/[<>:"/\\|?*]/.test(name), false);
});

test("通用网络错误给出中文阶段判断，HTTP 错误给出对应建议", () => {
  const advice = D.adviceFor(new TypeError("Failed to fetch"), "发起网络请求");
  assert.match(advice, /跨域限制/);
  assert.match(advice, /不是文件夹写入错误/);
  assert.match(D.adviceFor(new Error("HTTP 403")), /拒绝访问/);
  assert.match(D.displayError(new TypeError("Failed to fetch")), /详见诊断日志/);
});

test("中文报告包含汇总、当前状态、重试事件且不会泄露 URL 查询参数", () => {
  const report = D.formatReport({
    version: "1.4.0", startedAt: "2026-12-23T01:00:00.000Z", logName: "诊断.log",
    page: { hostname: "example.com", title: "测试网页" }, directoryName: "图片目录",
    results: [{ name: "a.jpg", status: "complete", error: "" }, { name: "b.jpg", status: "error", error: "读取失败" }],
    events: [
      { time: "2026-12-23T01:00:01.000Z", title: "图片处理失败", file: "b.jpg", phase: "发起网络请求", sourceUrl: "https://cdn.example.com/b.jpg?token=do-not-record", error: "Failed to fetch" },
      { time: "2026-12-23T01:00:02.000Z", title: "开始重试失败项", message: "本次重试 1 张" }
    ]
  });
  assert.match(report, /共 2 张；完成 1 张；失败 1 张/);
  assert.match(report, /\[完成\] a\.jpg/);
  assert.match(report, /开始重试失败项/);
  assert.match(report, /https:\/\/cdn\.example\.com\/b\.jpg/);
  assert.equal(report.includes("do-not-record"), false);
});
