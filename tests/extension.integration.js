"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const autoScrollPage = vm.runInNewContext(`${fs.readFileSync(path.join(root, "scroll.js"), "utf8")}\n;autoScrollPage;`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const SVG_ONE = size => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size * 0.625}" viewBox="0 0 320 200"><rect width="320" height="200" fill="#3569e8"/><circle cx="100" cy="90" r="40" fill="#fff"/></svg>`);
const SVG_TWO = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#26b8a4"/><path d="M0 200L160 30L320 200" fill="#173353"/></svg>`);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>完整链路测试</title></head><body>
<img src="/one.svg" alt="普通图"><img src="/two.svg" alt="风景图"><img src="/tiny.png" alt="小图">
<div style="height:1500px"></div><button id="more">显示更多</button>
<script>document.querySelector('#more').onclick = () => { const img = new Image(); img.src = '/large.svg'; img.alt = '高清相似图'; document.body.appendChild(img); document.querySelector('#more').remove(); };</script>
</body></html>`;

async function until(callback, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try { const value = await callback(); if (value) return value; } catch (error) { lastError = error; }
    await sleep(120);
  }
  throw lastError || new Error("等待测试条件超时");
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url); this.nextId = 0; this.pending = new Map();
    this.ws.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result);
    });
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", () => reject(new Error("CDP 连接失败")), { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const response = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  }
  close() { this.ws.close(); }
}

function startServer() {
  let recoverBroken = true;
  const recoverSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><metadata>${"A".repeat(200000)}</metadata><rect width="320" height="200" fill="#e67e22"/></svg>`);
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    res.setHeader("Cache-Control", "no-store");
    if (pathname === "/recover.svg") {
      const range = req.headers.range?.match(/bytes=(\d+)-/);
      const start = range ? Number(range[1]) : 0;
      if (recoverBroken) {
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Length": recoverSvg.length, "Accept-Ranges": "none" });
        res.write(recoverSvg.subarray(0, 4096));
        setTimeout(() => res.socket.destroy(), 30);
        return;
      }
      res.writeHead(range ? 206 : 200, {
        "Content-Type": "image/svg+xml", "Content-Length": recoverSvg.length - start, "Accept-Ranges": "bytes",
        ...(range ? { "Content-Range": `bytes ${start}-${recoverSvg.length - 1}/${recoverSvg.length}` } : {})
      });
      res.end(recoverSvg.subarray(start));
      return;
    }
    if (pathname === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(pageHtml); return; }
    if (pathname === "/one.svg") { res.writeHead(200, { "Content-Type": "image/svg+xml" }); res.end(SVG_ONE(320)); return; }
    if (pathname === "/large.svg") { res.writeHead(200, { "Content-Type": "image/svg+xml" }); res.end(SVG_ONE(640)); return; }
    if (pathname === "/two.svg") { res.writeHead(200, { "Content-Type": "image/svg+xml" }); res.end(SVG_TWO); return; }
    if (pathname === "/tiny.png") { res.writeHead(200, { "Content-Type": "image/png" }); res.end(PNG); return; }
    res.writeHead(404); res.end();
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({
    server,
    origin: `http://127.0.0.1:${server.address().port}`,
    recover: () => { recoverBroken = false; }
  })));
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true }).map(name => path.join(directory, name)).filter(file => fs.statSync(file).isFile());
}

(async () => {
  const { server, origin, recover } = await startServer();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "image-batch-extension-e2e-"));
  const extensionDir = path.join(temp, "extension");
  const profile = path.join(temp, "profile");
  const downloads = path.join(temp, "downloads");
  fs.mkdirSync(downloads, { recursive: true });
  fs.cpSync(root, extensionDir, { recursive: true, filter: source => !source.includes(`${path.sep}tests`) });
  const manifestPath = path.join(extensionDir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.host_permissions = ["http://127.0.0.1/*"];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  // 仅在临时测试副本中模拟系统目录句柄，生产代码不包含此测试实现。
  fs.appendFileSync(path.join(extensionDir, "folder-download.js"), `
window.__folderFiles = new Map([["one.svg", "existing"]]);
window.showDirectoryPicker = async () => ({
  name: "测试目录",
  async queryPermission() { return "granted"; },
  async getFileHandle(name, options = {}) {
    if (!window.__folderFiles.has(name) && !options.create) throw new DOMException("不存在", "NotFoundError");
    return { async createWritable() {
      let pending = null;
      return {
        async write(blob) { pending = blob; },
        async close() { window.__folderFiles.set(name, await pending.text()); },
        async abort() { pending = null; }
      };
    } };
  }
});
`);

  const browser = spawn(process.env.CHROME || "chromium", [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, `--load-extension=${extensionDir}`,
    `--disable-extensions-except=${extensionDir}`, "--window-size=1100,850", origin
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let browserErrors = "";
  browser.stderr.on("data", chunk => { browserErrors += chunk.toString(); });
  let pageCdp, popupCdp, folderCdp;
  const folderTargetIds = new Set();

  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    await until(() => fs.existsSync(portFile) && fs.statSync(portFile).size > 0);
    const port = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0];
    const targets = () => fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
    const pageTarget = await until(async () => (await targets()).find(target => target.type === "page" && target.url.startsWith(origin)));
    pageCdp = new Cdp(pageTarget.webSocketDebuggerUrl); await pageCdp.open();
    await pageCdp.send("Runtime.enable");
    await pageCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, eventsEnabled: true });

    const extensionId = await until(() => {
      const preferencesPath = path.join(profile, "Default", "Preferences");
      if (!fs.existsSync(preferencesPath)) return "";
      const settings = JSON.parse(fs.readFileSync(preferencesPath, "utf8")).extensions?.settings || {};
      return Object.keys(settings).find(id => settings[id].path && path.resolve(settings[id].path) === extensionDir) || "";
    });
    const created = await pageCdp.send("Target.createTarget", { url: `chrome-extension://${extensionId}/popup.html`, background: true });
    const popupTarget = await until(async () => (await targets()).find(target => target.targetId === created.targetId || target.url === `chrome-extension://${extensionId}/popup.html`));
    popupCdp = new Cdp(popupTarget.webSocketDebuggerUrl); await popupCdp.open();
    await popupCdp.send("Runtime.enable");

    await until(() => popupCdp.eval(`document.querySelectorAll('.image-card').length >= 3`));
    assert.match(await popupCdp.eval(`document.querySelector('#summary').textContent`), /共 3 张/);
    assert.equal(await popupCdp.eval(`document.querySelector('#folderInput')`), null);
    assert.match(await popupCdp.eval(`document.querySelector('#savePathHint').textContent`), /选择本机文件夹/);
    assert.match(await popupCdp.eval(`document.querySelector('#zipButton').textContent`), /自动分包/);
    const footerLayout = await popupCdp.eval(`(() => {
      const selected = document.querySelector('#selectedCount');
      return {
        whiteSpace: getComputedStyle(selected).whiteSpace,
        height: selected.getBoundingClientRect().height,
        direction: getComputedStyle(document.querySelector('.action-bar')).flexDirection,
        buttonLayout: getComputedStyle(document.querySelector('.action-buttons')).display
      };
    })()`);
    assert.equal(footerLayout.whiteSpace, "nowrap");
    assert.ok(footerLayout.height < 30, JSON.stringify(footerLayout));
    assert.equal(footerLayout.direction, "column");
    assert.equal(footerLayout.buttonLayout, "grid");
    await popupCdp.eval(`(() => {
      document.querySelector('#scrollRounds').value = 5;
      document.querySelector('#scrollDelay').value = 300;
      document.querySelector('#autoScrollButton').click(); return true;
    })()`);
    await until(() => popupCdp.eval(`document.querySelectorAll('.image-card').length >= 4`));
    assert.match(await popupCdp.eval(`document.querySelector('#summary').textContent`), /共 4 张/);
    console.log("PASS 自动滚动点击“显示更多”并扫描到新图片");

    await popupCdp.eval(`(() => { const input = document.querySelector('#minWidth'); input.value = 300; input.dispatchEvent(new Event('change')); window.confirm = () => true; return true; })()`);
    assert.equal(await popupCdp.eval(`document.querySelectorAll('.image-card').length`), 3);
    await popupCdp.eval(`document.querySelector('#dedupButton').click(); true`);
    await until(() => popupCdp.eval(`state.dedupActive === true`)).catch(async error => {
      console.error('DEDUP DEBUG', JSON.stringify(await popupCdp.eval(`({
        busy: state.busy, mode: state.busyMode, toast: document.querySelector('#toast').textContent,
        errors: document.querySelector('#errorDetails').textContent,
        images: state.images.map(image => ({url:image.url,hash:image.hash,width:image.width,height:image.height,mime:image.mime}))
      })`), null, 2));
      throw error;
    });
    assert.equal(await popupCdp.eval(`document.querySelectorAll('.image-card').length`), 2);
    const duplicateCheck = await popupCdp.eval(`({
      small: state.images.find(image => image.url.includes('/one.svg')).similarKept,
      large: state.images.find(image => image.url.includes('/large.svg')).similarKept
    })`);
    assert.equal(duplicateCheck.small, false);
    assert.equal(duplicateCheck.large, true);
    console.log("PASS dHash 相似分组并保留 640×400 高分辨率图片");

    await popupCdp.eval(`document.querySelector('#dedupButton').click(); true`);
    await until(() => popupCdp.eval(`document.querySelectorAll('.image-card').length === 3`));
    await popupCdp.eval(`(() => {
      document.querySelector('#clearSelection').click();
      document.querySelectorAll('.image-card')[0].click();
      document.querySelectorAll('.image-card')[1].click();
      document.querySelector('#downloadButton').click(); return true;
    })()`);
    const folderTarget = await until(async () => (await targets()).find(target => target.type === 'page' && target.url === `chrome-extension://${extensionId}/folder-download.html` && !folderTargetIds.has(target.id)));
    folderTargetIds.add(folderTarget.id);
    folderCdp = new Cdp(folderTarget.webSocketDebuggerUrl); await folderCdp.open(); await folderCdp.send('Runtime.enable');
    await until(() => folderCdp.eval(`document.querySelector('#batchSummary').textContent.includes('共 2 张')`));
    await folderCdp.eval(`document.querySelector('#chooseButton').click(); true`);
    await until(() => folderCdp.eval(`[...state.results.values()].filter(item => item.status === 'complete').length === 2`));
    const folderFiles = await folderCdp.eval(`Object.fromEntries(window.__folderFiles)`);
    assert.equal(folderFiles['one.svg'], 'existing');
    assert.ok(folderFiles['one (2).svg'].includes('<svg'));
    assert.ok(folderFiles['two.svg'].includes('<svg'));
    const successLogEntry = Object.entries(folderFiles).find(([name]) => /^图集助手-下载日志-.*\.log$/.test(name));
    assert.ok(successLogEntry, '图片目录中应存在诊断日志');
    assert.ok(successLogEntry[1].includes('结果汇总：共 2 张；完成 2 张；失败 0 张'));
    assert.ok(successLogEntry[1].includes('one (2).svg'));
    assert.ok(successLogEntry[1].includes('HTTP 状态：200'));
    assert.match(await folderCdp.eval(`document.querySelector('#logStatus').textContent`), /诊断日志已保存/);
    await folderCdp.eval(`document.querySelector('#exportLogButton').click(); true`);
    // 某些无头 Chromium 会把文本日志安全重命名为随机 .txt；验证实际内容与提交状态。
    const exportedLog = await until(() => listFiles(downloads).find(file => /\.(log|txt)$/i.test(file) && !file.endsWith('.crdownload'))).catch(async error => {
      console.error('LOG EXPORT DEBUG', await folderCdp.eval(`({status:document.querySelector('#logStatus').textContent, disabled:document.querySelector('#exportLogButton').disabled})`));
      console.error('LOG EXPORT FILES', listFiles(downloads));
      throw error;
    });
    assert.ok(fs.readFileSync(exportedLog, 'utf8').includes('图集助手 · 文件夹下载诊断日志'));
    const folderTask = await until(async () => {
      const response = await popupCdp.eval(`sendRuntime({type:'getTasks'})`);
      return response.tasks.find(task => task.kind === 'folder' && task.stats.total === 2 && task.stats.complete === 2);
    });
    assert.ok(folderTask.items.some(item => item.filename === 'one (2).svg'));
    console.log('PASS 系统目录交接、模拟目录真实写入、同名编号、中文日志及导出');
    folderCdp.close(); folderCdp = null;

    await pageCdp.eval(`(() => { const image = new Image(); image.src = '/recover.svg'; image.alt = '断点恢复测试'; document.body.appendChild(image); return true; })()`);
    await popupCdp.eval(`scanCurrentPage()`);
    await until(() => popupCdp.eval(`state.images.some(image => image.url.includes('/recover.svg'))`));
    await popupCdp.eval(`(() => {
      const width = document.querySelector('#minWidth'); width.value = 0; width.dispatchEvent(new Event('change'));
      document.querySelector('#clearSelection').click();
      const index = state.filtered.findIndex(image => image.url.includes('/recover.svg'));
      document.querySelectorAll('.image-card')[index].click();
      document.querySelector('#downloadButton').click(); return true;
    })()`);
    const retryTarget = await until(async () => (await targets()).find(target => target.type === 'page' && target.url === `chrome-extension://${extensionId}/folder-download.html` && !folderTargetIds.has(target.id))).catch(async error => {
      console.error('SECOND FOLDER DEBUG', JSON.stringify(await popupCdp.eval(`({selected:[...state.selected], filtered:state.filtered.map(i=>({id:i.id,url:i.url})), busy:state.busy, toast:document.querySelector('#toast').textContent})`), null, 2));
      console.error('TARGETS', await targets());
      throw error;
    });
    folderTargetIds.add(retryTarget.id);
    folderCdp = new Cdp(retryTarget.webSocketDebuggerUrl); await folderCdp.open(); await folderCdp.send('Runtime.enable');
    await until(() => folderCdp.eval(`document.querySelector('#batchSummary').textContent.includes('共 1 张')`));
    await folderCdp.eval(`document.querySelector('#chooseButton').click(); true`);
    await until(() => folderCdp.eval(`[...state.results.values()][0]?.status === 'error'`), 30000);
    await until(() => folderCdp.eval(`[...window.__folderFiles.values()].some(text => text.includes('原始错误：Failed to fetch'))`));
    const failureLog = await folderCdp.eval(`[...window.__folderFiles.values()].find(text => text.includes('原始错误：Failed to fetch'))`);
    assert.match(failureLog, /阶段：(发起网络请求|读取响应内容)/);
    assert.ok(failureLog.includes('这不是文件夹写入错误'));
    recover();
    await folderCdp.eval(`document.querySelector('#retryButton').click(); true`);
    await until(() => folderCdp.eval(`[...state.results.values()][0]?.status === 'complete'`), 30000);
    await until(() => folderCdp.eval(`[...window.__folderFiles.values()].some(text => text.includes('结果汇总：共 1 张；完成 1 张；失败 0 张') && text.includes('开始重试失败项'))`));
    const retryLog = await folderCdp.eval(`[...window.__folderFiles.values()].find(text => text.includes('开始重试失败项'))`);
    assert.ok(retryLog.includes('原始错误：Failed to fetch'), '重试后仍应保留首次失败历史');
    assert.ok(retryLog.includes('图片保存完成'));
    const recoveredText = await folderCdp.eval(`window.__folderFiles.get('recover.svg')`);
    assert.ok(recoveredText.length > 200000);
    assert.ok(recoveredText.includes('</svg>'));
    console.log('PASS 文件夹下载网络失败日志、页面内重试、历史保留及完整内容校验');
    folderCdp.close(); folderCdp = null;

    await pageCdp.eval(`(() => {
      for (let index = 0; index < 51; index++) {
        const image = new Image(); image.src = '/tiny.png?pack=' + index; image.alt = '分包图片'; document.body.appendChild(image);
      } return true;
    })()`);
    await popupCdp.eval(`scanCurrentPage()`);
    await until(() => popupCdp.eval(`state.images.filter(image => image.alt === '分包图片').length === 51`));
    await popupCdp.eval(`(() => {
      document.querySelector('#clearSelection').click();
      for (const image of state.images) if (image.alt === '分包图片') state.selected.add(image.id);
      renderGrid();
      window.__zipDownloadOptions = [];
      const original = startBrowserDownload;
      startBrowserDownload = options => { window.__zipDownloadOptions.push(options); return original(options); };
      document.querySelector('#zipButton').click(); return true;
    })()`);
    await until(() => popupCdp.eval(`document.querySelector('#toast').textContent.includes('已提交 2 个 ZIP：共 51 张')`), 60000);
    const zipOptions = await popupCdp.eval(`window.__zipDownloadOptions`);
    assert.equal(zipOptions.length, 2);
    assert.ok(zipOptions.every(options => options.saveAs === false && !options.filename.includes('/')));
    const zipFiles = await until(() => { const found = listFiles(downloads).filter(file => file.endsWith('.zip')); return found.length === 2 ? found : null; });
    for (const file of zipFiles) {
      const bytes = fs.readFileSync(file);
      assert.equal(bytes.subarray(0, 4).toString('binary'), 'PK\u0003\u0004');
      assert.ok(bytes.includes(PNG.subarray(0, 8)));
    }
    await until(async () => {
      const response = await popupCdp.eval(`sendRuntime({type:'getTasks'})`);
      return response.tasks.filter(task => task.kind === 'zip' && task.stats.complete === 1).length === 2;
    });
    console.log('PASS 51 张自动分成 2 个 ZIP、默认目录参数、实际落盘及后台状态');

    await pageCdp.eval(`document.body.innerHTML = '<div style="height:9000px"></div>'; true`);
    const longScroll = await pageCdp.eval(`(${autoScrollPage.toString()})({maxRounds:20,delayMs:200,stableRounds:3,clickLoadMore:false})`);
    assert.equal(longScroll.stoppedReason, "stable");
    assert.ok(longScroll.rounds > 3, `长静态页面不应在第 3 轮提前停止：${JSON.stringify(longScroll)}`);
    assert.equal(await pageCdp.eval(`window.scrollY + window.innerHeight >= document.scrollingElement.scrollHeight - 100`), true);
    console.log(`PASS 长静态页面滚动到底后才稳定停止（${longScroll.rounds} 轮）`);

    console.log("PASS v1.4.0 扩展完整链路全部完成");
  } catch (error) {
    console.error(error);
    if (browserErrors) console.error(browserErrors.split("\n").slice(-10).join("\n"));
    process.exitCode = 1;
  } finally {
    if (pageCdp && browser.exitCode === null && browser.signalCode === null) {
      try { await pageCdp.send("Browser.close"); } catch { /* 已关闭 */ }
    }
    if (folderCdp) folderCdp.close();
    if (popupCdp) popupCdp.close();
    if (pageCdp) pageCdp.close();
    if (browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise(resolve => browser.once("exit", resolve)); browser.kill("SIGTERM"); await Promise.race([exited, sleep(5000)]);
    }
    if (browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise(resolve => browser.once("exit", resolve)); browser.kill("SIGKILL"); await Promise.race([exited, sleep(2000)]);
    }
    await new Promise(resolve => server.close(resolve));
    await sleep(500);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
