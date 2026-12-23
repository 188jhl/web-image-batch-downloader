/* 文件夹写入的独立辅助函数，便于用模拟目录句柄做自动化测试。 */
(function initFolderWriter(root) {
  "use strict";

  async function fileExists(directory, name) {
    try {
      await directory.getFileHandle(name, { create: false });
      return true;
    } catch (error) {
      if (error?.name === "NotFoundError") return false;
      throw error;
    }
  }

  async function uniqueNameInDirectory(directory, filename) {
    let name = filename;
    let index = 2;
    while (await fileExists(directory, name)) {
      const dot = filename.lastIndexOf(".");
      name = dot > 0 ? `${filename.slice(0, dot)} (${index})${filename.slice(dot)}` : `${filename} (${index})`;
      index++;
    }
    return name;
  }

  async function writeBlobToDirectory(directory, filename, blob) {
    const name = await uniqueNameInDirectory(directory, filename);
    const handle = await directory.getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    try {
      await writable.write(blob);
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* 保留原始错误 */ }
      throw error;
    }
    return { name, bytes: blob.size };
  }

  async function writeTextToHandle(handle, text) {
    const blob = new Blob([String(text)], { type: "text/plain;charset=utf-8" });
    const writable = await handle.createWritable({ keepExistingData: false });
    try {
      await writable.write(blob);
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* 保留原始错误 */ }
      throw error;
    }
    return { bytes: blob.size };
  }

  const api = { fileExists, uniqueNameInDirectory, writeBlobToDirectory, writeTextToHandle };
  root.ImageBatchFolderWriter = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
