"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.version, "1.4.0");
assert.deepEqual([...manifest.permissions].sort(), ["activeTab", "downloads", "scripting", "storage"]);
assert.equal(Object.hasOwn(manifest, "host_permissions"), false, "默认版本不应请求全站永久权限");
assert.deepEqual(manifest.optional_host_permissions, ["https://*/*", "http://*/*"], "跨域图片读取只能作为按需可选权限");
assert.equal(manifest.background?.service_worker, "background.js");

const references = [
  manifest.action.default_popup,
  manifest.background.service_worker,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon)
];
const html = fs.readFileSync(path.join(root, manifest.action.default_popup), "utf8");
const folderHtml = fs.readFileSync(path.join(root, "folder-download.html"), "utf8");
references.push("folder-download.html");
for (const page of [html, folderHtml]) {
  for (const match of page.matchAll(/(?:src|href)="([^"]+)"/g)) references.push(match[1]);
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(page), "扩展页面不应包含内联脚本");
}
for (const reference of references) {
  assert.ok(!/^https?:/i.test(reference), `不允许远程扩展资源：${reference}`);
  assert.ok(fs.existsSync(path.join(root, reference)), `缺少文件：${reference}`);
}
assert.ok(!html.includes('id="folderInput"'), "不应再提供手填保存路径");
assert.ok(html.includes('id="revealSavedButton"'), "缺少下载目录入口");
assert.ok(folderHtml.includes('id="chooseButton"'), "缺少系统目录选择按钮");
assert.ok(folderHtml.includes('id="exportLogButton"'), "缺少诊断日志导出按钮");
assert.ok(folderHtml.includes('id="logStatus"'), "缺少日志写入状态");

for (const file of ["utils.js", "scanner.js", "scroll.js", "similarity.js", "zip.js", "diagnostics.js", "folder-writer.js", "folder-download.js", "background.js", "popup.js", "tests/check-project.js", "tests/background.test.js", "tests/diagnostics.test.js", "tests/folder-writer.test.js", "tests/utils.test.js", "tests/similarity.test.js", "tests/zip.test.js", "tests/scanner.integration.js", "tests/extension.integration.js", "tests/live-scan.js"]) {
  const result = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf8" });
  assert.equal(result.status, 0, `${file} 语法检查失败：${result.stderr}`);
}
console.log(`PASS 项目结构、权限、CSP、资源引用及 JS 语法检查（${manifest.name} v${manifest.version}）`);
