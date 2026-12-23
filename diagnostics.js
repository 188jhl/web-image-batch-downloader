/* 中文诊断日志：脱敏地址、错误建议与可读文本报告。 */
(function initDiagnostics(root) {
  "use strict";

  function safeUrl(value) {
    const input = String(value || "");
    if (!input) return "";
    if (/^data:/i.test(input)) {
      const mime = input.slice(5).split(/[;,]/, 1)[0] || "未知类型";
      return `data:${mime};（图片内容未记录）`;
    }
    try {
      const url = new URL(input);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      if (url.protocol === "blob:") return `blob:${url.origin}/（Blob 标识已简化）`;
      return url.toString();
    } catch {
      return input.split(/[?#]/, 1)[0].slice(0, 1000);
    }
  }

  function createLogName(date = new Date()) {
    const pad = value => String(value).padStart(2, "0");
    const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    return `图集助手-下载日志-${stamp}.log`;
  }

  function adviceFor(error, phase = "") {
    const message = String(error?.message || error || "未知错误");
    if (/failed to fetch|networkerror|load failed/i.test(message)) {
      return "浏览器未提供可读取的响应或更详细的网络原因。优先检查跨域限制、网络/代理、证书、广告拦截及重定向后的域名；这不是文件夹写入错误。";
    }
    if (/HTTP 401|HTTP 403/i.test(message)) return "图片服务器拒绝访问。检查地址是否过期、是否需要登录，或是否触发了防盗链。";
    if (/HTTP 404|HTTP 410/i.test(message)) return "图片可能已删除或地址已经失效。回到原网页重新扫描后再试。";
    if (/HTTP 429/i.test(message)) return "请求过于频繁，服务器暂时限流。稍后重试，或减少单批图片数量。";
    if (/返回内容不是图片|text\/html|application\/json/i.test(message)) return "地址返回了网页或 JSON，而不是图片。可能需要登录、地址已失效，或服务器返回了错误页面。";
    if (/Blob.*失效|缺少原网页/i.test(message)) return "Blob 只存在于原网页内存中。请保持原网页打开并重新扫描；已释放的 Blob 无法通过重试恢复。";
    if (/超过 25MB/i.test(message)) return "单张图片超过本扩展的 25MB 内存读取上限，可改用浏览器直接下载该图片。";
    if (phase === "写入文件夹" || /NotAllowedError|QuotaExceededError/i.test(`${error?.name || ""} ${message}`)) {
      return "检查目录写入权限、磁盘剩余空间，以及目录是否被移动或删除。也可以在下载页导出日志后重新选择目录。";
    }
    return "请结合本日志中的失败阶段、HTTP 状态和脱敏地址排查；浏览器未暴露的底层网络细节仍需开发者工具辅助。";
  }

  function displayError(error, phase = "") {
    const message = String(error?.message || error || "未知错误");
    if (/failed to fetch|networkerror|load failed/i.test(message)) return "读取失败：浏览器未提供详细原因，详见诊断日志";
    if (error?.name === "NotAllowedError" || /not allowed|permission/i.test(message)) return "没有获得文件夹或图片读取权限";
    if (/cannot access|cannot script|missing host permission/i.test(message)) return "无法读取原网页，请保持原页面打开并重新从扩展进入";
    if (phase === "写入文件夹") return `写入失败：${message}`;
    return message;
  }

  function formatEvent(event) {
    const labels = [
      ["file", "文件"], ["phase", "阶段"], ["sourceUrl", "请求地址（已脱敏）"],
      ["httpStatus", "HTTP 状态"], ["responseUrl", "最终地址（已脱敏）"],
      ["redirected", "发生跳转"], ["mime", "内容类型"], ["bytes", "字节数"],
      ["durationMs", "耗时（毫秒）"], ["savedAs", "保存为"], ["errorName", "错误类型"],
      ["error", "原始错误"], ["advice", "排查建议"], ["message", "说明"]
    ];
    const lines = [`[${event.time || new Date().toISOString()}] ${event.title || event.type || "事件"}`];
    for (const [key, label] of labels) {
      const value = event[key];
      if (value === undefined || value === null || value === "") continue;
      const safeValue = key === "sourceUrl" || key === "responseUrl" ? safeUrl(value) : value;
      lines.push(`  ${label}：${typeof safeValue === "boolean" ? (safeValue ? "是" : "否") : safeValue}`);
    }
    return lines.join("\r\n");
  }

  function formatReport(session) {
    const results = Array.isArray(session.results) ? session.results : [];
    const events = Array.isArray(session.events) ? session.events : [];
    const statusName = { queued: "等待", downloading: "下载中", complete: "完成", error: "失败", interrupted: "停止" };
    const complete = results.filter(item => item.status === "complete").length;
    const failed = results.filter(item => item.status === "error").length;
    const interrupted = results.filter(item => item.status === "interrupted").length;
    const lines = [
      "图集助手 · 文件夹下载诊断日志",
      "================================",
      `扩展版本：${session.version || "未知"}`,
      `开始时间：${session.startedAt || "未开始"}`,
      `报告生成：${new Date().toISOString()}`,
      `来源网站：${session.page?.hostname || "未知"}`,
      `网页标题：${session.page?.title || "未知"}`,
      `保存目录：${session.directoryName || "尚未选择"}`,
      `日志文件：${session.logName || "尚未写入"}`,
      `结果汇总：共 ${results.length} 张；完成 ${complete} 张；失败 ${failed} 张；停止 ${interrupted} 张`,
      "隐私说明：HTTP/Blob 地址已移除查询参数和片段；Data URL 不记录图片内容；不记录 Cookie、账号或密码。",
      ""
    ];
    if (session.logError) lines.push(`日志写入警告：${session.logError}`, "");
    lines.push("一、当前文件状态", "--------------------------------");
    if (!results.length) lines.push("尚无文件状态。");
    for (const item of results) {
      lines.push(`[${statusName[item.status] || item.status}] ${item.name || "未命名"}`);
      if (item.error) lines.push(`  ${item.error}`);
    }
    lines.push("", "二、事件明细", "--------------------------------");
    if (!events.length) lines.push("尚无事件。请先选择文件夹并开始下载。");
    for (const event of events) lines.push(formatEvent(event), "");
    return `\ufeff${lines.join("\r\n")}\r\n`;
  }

  const api = { safeUrl, createLogName, adviceFor, displayError, formatEvent, formatReport };
  root.ImageBatchDiagnostics = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
