"use strict";
/* 用法：node tests/live-scan.js "https://example.com/gallery" */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");

const targetUrl = process.argv.find(argument => /^https?:\/\//i.test(argument));
const autoScrollEnabled = process.argv.includes("--scroll");
if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
  console.error('请提供 HTTP/HTTPS 页面地址，例如：node tests/live-scan.js "https://example.com"');
  process.exit(2);
}
const root = path.resolve(__dirname, "..");
const scanPageImages = vm.runInNewContext(`${fs.readFileSync(path.join(root, "scanner.js"), "utf8")}\n;scanPageImages;`);
const autoScrollPage = vm.runInNewContext(`${fs.readFileSync(path.join(root, "scroll.js"), "utf8")}\n;autoScrollPage;`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(callback, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const value = await callback(); if (value) return value; } catch { /* 继续等待 */ }
    await sleep(150);
  }
  throw new Error("等待页面或浏览器超时");
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url); this.id = 0; this.pending = new Map();
    this.ws.addEventListener("message", event => {
      const message = JSON.parse(event.data);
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
      this.ws.addEventListener("error", reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const response = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  }
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "image-batch-live-scan-"));
  const browser = spawn(process.env.CHROME || "chromium", [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "--window-size=1280,900", targetUrl
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  browser.stderr.on("data", chunk => { errors += chunk.toString(); });
  let cdp;
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    await until(() => fs.existsSync(portFile) && fs.statSync(portFile).size > 0);
    const port = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0];
    const page = await until(async () => {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
      return targets.find(target => target.type === "page" && !target.url.startsWith("chrome://"));
    });
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send("Runtime.enable");
    await until(() => cdp.eval(`document.readyState === 'complete' || document.readyState === 'interactive'`), 25000);
    await sleep(7000);
    const expression = `(${scanPageImages.toString()})({maxResults:3000,maxElements:50000})`;
    let result = await cdp.eval(expression);
    const baselineTotal = result.images.length;
    let scrollReport = null;
    if (autoScrollEnabled) {
      scrollReport = await cdp.eval(`(${autoScrollPage.toString()})({maxRounds:20,delayMs:900,stableRounds:3,clickLoadMore:true,maxClicks:10})`);
      await sleep(2000);
      result = await cdp.eval(expression);
    }
    const formatCounts = {};
    const hostCounts = {};
    for (const image of result.images) {
      let host = "data/blob";
      try { if (image.url.startsWith("http")) host = new URL(image.url).hostname; } catch { /* 保留默认值 */ }
      hostCounts[host] = (hostCounts[host] || 0) + 1;
      const ext = image.url.startsWith("data:") ? image.url.slice(5).split(/[;,]/, 1)[0] : "HTTP/未知";
      formatCounts[ext] = (formatCounts[ext] || 0) + 1;
    }
    const report = {
      requestedUrl: targetUrl,
      finalUrl: result.page.url,
      title: result.page.title,
      baselineTotal,
      total: result.images.length,
      addedByScroll: result.images.length - baselineTotal,
      autoScroll: scrollReport,
      truncated: result.meta.truncated,
      elementCount: result.meta.elementCount,
      sourceStats: result.meta.stats,
      hostCounts: Object.fromEntries(Object.entries(hostCounts).sort((a,b) => b[1]-a[1]).slice(0,10)),
      sample: result.images.slice(0,12).map(image => {
        let pathAndHost = image.url.slice(0,80);
        try { if (image.url.startsWith("http")) { const url = new URL(image.url); pathAndHost = url.hostname + url.pathname; } } catch { /* 忽略 */ }
        return { url: pathAndHost, width: image.width, height: image.height, sources: image.sources };
      }),
      bodyHint: await cdp.eval(`document.body.innerText.slice(0,500)`)
    };
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error);
    if (errors) console.error(errors.split("\n").slice(-8).join("\n"));
    process.exitCode = 1;
  } finally {
    if (cdp && browser.exitCode === null && browser.signalCode === null) {
      try { await cdp.send("Browser.close"); } catch { /* 忽略关闭错误 */ }
    }
    if (cdp) cdp.ws.close();
    if (browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise(resolve => browser.once("exit", resolve));
      browser.kill("SIGTERM"); await Promise.race([exited, sleep(4000)]);
    }
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
})();
