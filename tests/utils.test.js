"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const U = require("../utils.js");

test("清理 Windows 非法文件名字符和保留名称", () => {
  assert.equal(U.sanitizeFilename('a<b>:c"/d\\e|f?g*h'), "a-b--c--d-e-f-g-h");
  assert.equal(U.sanitizeFilename("CON"), "_CON");
  assert.equal(U.sanitizeFilename("name. "), "name");
  assert.equal(U.sanitizeFilename("..", "fallback"), "fallback");
});

test("保存目录阻止路径穿越并保留多层目录", () => {
  assert.equal(U.sanitizeFolder("网页图片/example.com"), "网页图片/example.com");
  assert.equal(U.sanitizeFolder("../safe/./images"), "safe/images");
  assert.equal(U.sanitizeFolder(".."), "");
});

test("逐张下载自动目录使用固定根目录和安全网站名", () => {
  assert.equal(U.automaticFolder({ hostname: "yandex.ru" }), "图集助手/yandex.ru");
  assert.equal(U.automaticFolder({ hostname: "../bad\\host" }), "图集助手/-bad-host");
  assert.equal(U.automaticFolder({}), "图集助手/当前网站");
});

test("从 URL 和 MIME 推断格式，查询参数不影响路径后缀", () => {
  assert.equal(U.extensionFromUrl("https://example.com/a.JPEG?x=1"), "jpg");
  assert.equal(U.extensionFromUrl("https://example.com/image.php?x=1"), "");
  assert.equal(U.extensionFromUrl("data:image/svg+xml,<svg/>"), "svg");
  assert.equal(U.extensionFromMime("image/webp; charset=binary"), "webp");
});

test("生成文件名时不把动态接口后缀误认为图片格式", () => {
  const dynamic = { url: "https://example.com/photo.php?id=7", alt: "动态图片" };
  assert.equal(U.filenameFromImage(dynamic, 0, "页面"), "动态图片");
  assert.equal(U.filenameFromImage(dynamic, 0, "页面", "image/png"), "动态图片.png");
  const normal = { url: "https://example.com/photo.png", alt: "" };
  assert.equal(U.filenameFromImage(normal, 0, "页面"), "photo.png");
});

test("Data URL 和无路径图片使用标题、序号和正确格式", () => {
  const image = { url: "data:image/png;base64,AAAA", alt: "" };
  assert.equal(U.filenameFromImage(image, 4, "测试页"), "测试页-005.png");
});

test("图片地址识别和 HTTP URL 标准化", () => {
  assert.equal(U.isProbablyImageUrl("https://example.com/a.avif?w=100"), true);
  assert.equal(U.isProbablyImageUrl("https://example.com/api"), false);
  assert.equal(U.normalizeHttpUrl("/a b.png", "https://example.com/root/"), "https://example.com/a%20b.png");
  assert.equal(U.normalizeHttpUrl("javascript:alert(1)", "https://example.com"), "");
});

test("文件大小格式稳定", () => {
  assert.equal(U.formatBytes(0), "0 B");
  assert.equal(U.formatBytes(1024), "1.00 KB");
  assert.equal(U.formatBytes(1536), "1.50 KB");
  assert.equal(U.formatBytes(-1), "未知大小");
});
