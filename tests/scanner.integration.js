"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const scannerSource = fs.readFileSync(path.join(root, "scanner.js"), "utf8");
const scanPageImages = vm.runInNewContext(`${scannerSource}\n;scanPageImages;`);
const readBlobImageAsDataUrl = vm.runInNewContext(`${scannerSource}\n;readBlobImageAsDataUrl;`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
const SVG = color => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="${color}"/></svg>`);

const html = `<!doctype html><html><head><meta charset="utf-8"><title>扫描测试</title>
<style>#background { width: 20px; height: 20px; background-image: url('/background.svg'); }</style></head>
<body>
<img id="photo" src="/photo.svg" alt="示例照片">
<img src="/photo.svg" alt="重复图片">
<img data-src="/lazy.svg" src="data:image/gif;base64,${GIF.toString("base64")}" alt="懒加载">
<picture><source srcset="/large.webp 2x"><img src="/small.png" srcset="/small.png 1x, /large.png 2x"></picture>
<div id="background"></div><div id="shadow-host"></div>
<script>
const shadow = document.querySelector('#shadow-host').attachShadow({mode:'open'});
const shadowImage = document.createElement('img');
shadowImage.src = '/shadow.svg'; shadowImage.alt = 'Shadow 图片'; shadow.appendChild(shadowImage);
const dynamic = new Image(); dynamic.alt = '动态图片'; dynamic.src = '/dynamic.gif';
dynamic.onload = () => dynamic.remove(); document.body.appendChild(dynamic);
const blob = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#7656d6"/></svg>'], {type:'image/svg+xml'});
const blobImage = new Image(); blobImage.src = URL.createObjectURL(blob); blobImage.alt = 'Blob 图片'; document.body.appendChild(blobImage);
const embedded = new Image(); embedded.src = 'data:image/gif;base64,${GIF.toString("base64")}'; embedded.alt = 'Data URL 图片'; document.body.appendChild(embedded);
</script></body></html>`;

function startServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    res.setHeader("Cache-Control", "no-store");
    if (pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (pathname.endsWith(".svg") || pathname.endsWith(".webp")) {
      res.writeHead(200, { "Content-Type": pathname.endsWith(".svg") ? "image/svg+xml" : "image/webp" });
      res.end(SVG(pathname === "/photo.svg" ? "#3569e8" : "#26b8a4"));
      return;
    }
    if (pathname.endsWith(".png")) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG);
      return;
    }
    if (pathname.endsWith(".gif")) {
      res.writeHead(200, { "Content-Type": "image/gif" });
      res.end(GIF);
      return;
    }
    res.writeHead(404); res.end();
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function until(callback, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await callback();
    if (value) return value;
    await sleep(100);
  }
  throw new Error("等待浏览器测试环境超时");
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连接失败")), { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { this.ws.close(); }
}

(async () => {
  const { server, origin } = await startServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "image-batch-helper-test-"));
  const executable = process.env.CHROME || "chromium";
  const browser = spawn(executable, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "--window-size=1000,800", origin
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let browserErrors = "";
  browser.stderr.on("data", chunk => { browserErrors += chunk.toString(); });
  let cdp;

  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    await until(() => fs.existsSync(portFile) && fs.statSync(portFile).size > 0);
    const port = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0];
    const page = await until(async () => {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
      return pages.find(target => target.type === "page" && target.url.startsWith(origin));
    });
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send("Runtime.enable");
    await sleep(1000);

    async function scan(options = {}) {
      const expression = `(${scanPageImages.toString()})(${JSON.stringify(options)})`;
      const response = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
      return response.result.value;
    }

    const result = await scan();
    const urls = result.images.map(image => image.url);
    const pathnameSet = new Set(urls.map(url => url.startsWith("http") ? new URL(url).pathname : url));
    for (const expected of ["/photo.svg", "/lazy.svg", "/large.webp", "/small.png", "/large.png", "/background.svg", "/shadow.svg", "/dynamic.gif"]) {
      assert.ok(pathnameSet.has(expected), `扫描结果缺少 ${expected}`);
    }
    assert.equal(urls.filter(url => url.includes("/photo.svg")).length, 1, "重复 URL 应只保留一条");
    const photo = result.images.find(image => image.url.includes("/photo.svg"));
    assert.equal(photo.alt, "示例照片");
    assert.equal(photo.width, 320);
    assert.equal(photo.height, 200);
    assert.ok(photo.sources.includes("img"));
    assert.equal(result.page.title, "扫描测试");
    const blobImage = result.images.find(image => image.url.startsWith("blob:"));
    assert.ok(blobImage, "应收集 DOM 中仍有效的 Blob URL");
    assert.ok(result.images.some(image => image.url.startsWith("data:image/")), "应收集 Data URL 图片");
    const blobResponse = await cdp.send("Runtime.evaluate", {
      expression: `(${readBlobImageAsDataUrl.toString()})(${JSON.stringify(blobImage.url)})`,
      returnByValue: true, awaitPromise: true
    });
    assert.equal(blobResponse.exceptionDetails, undefined, JSON.stringify(blobResponse.exceptionDetails));
    assert.ok(blobResponse.result.value.dataUrl.startsWith("data:image/svg+xml;base64,"));
    assert.equal(blobResponse.result.value.mime, "image/svg+xml");

    const withoutCss = await scan({ includeCss: false, includePerformance: false });
    assert.ok(!withoutCss.images.some(image => image.url.includes("/background.svg")), "关闭 CSS 后不应从 DOM 样式收集背景图");

    const limited = await scan({ maxResults: 3 });
    assert.equal(limited.images.length, 3);
    assert.equal(limited.meta.truncated, true);

    console.log(`PASS Chromium 页面扫描集成测试：${result.images.length} 条去重结果，覆盖 HTTP、Blob 与 Data URL`);
    console.log("PASS 重复 URL、图片尺寸、srcset、懒加载、CSS 开关、动态资源、Shadow DOM 和 Blob 转换断言");
  } catch (error) {
    console.error(error);
    if (browserErrors) console.error(browserErrors.split("\n").slice(-8).join("\n"));
    process.exitCode = 1;
  } finally {
    if (cdp && browser.exitCode === null && browser.signalCode === null) {
      try { await cdp.send("Browser.close"); } catch { /* 浏览器已关闭时无需处理 */ }
    }
    if (cdp) cdp.close();
    if (browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise(resolve => browser.once("exit", resolve));
      browser.kill("SIGTERM");
      await Promise.race([exited, sleep(5000)]);
    }
    if (browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise(resolve => browser.once("exit", resolve));
      browser.kill("SIGKILL");
      await Promise.race([exited, sleep(2000)]);
    }
    await new Promise(resolve => server.close(resolve));
    await sleep(500);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
