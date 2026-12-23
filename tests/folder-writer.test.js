"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Writer = require("../folder-writer.js");

function memoryDirectory(initial = {}) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    async getFileHandle(name, options = {}) {
      if (!files.has(name) && !options.create) throw new DOMException("不存在", "NotFoundError");
      return {
        async createWritable() {
          let pending = null;
          return {
            async write(blob) { pending = blob; },
            async close() { files.set(name, await pending.text()); },
            async abort() { pending = null; }
          };
        }
      };
    }
  };
}

test("目录内同名文件自动编号且不覆盖原文件", async () => {
  const directory = memoryDirectory({ "photo.png": "old", "photo (2).png": "second" });
  const result = await Writer.writeBlobToDirectory(directory, "photo.png", new Blob(["new"], { type: "image/png" }));
  assert.equal(result.name, "photo (3).png");
  assert.equal(directory.files.get("photo.png"), "old");
  assert.equal(directory.files.get("photo (3).png"), "new");
});

test("没有同名文件时保留清理后的文件名和字节数", async () => {
  const directory = memoryDirectory();
  const blob = new Blob(["<svg></svg>"], { type: "image/svg+xml" });
  const result = await Writer.writeBlobToDirectory(directory, "image.svg", blob);
  assert.equal(result.name, "image.svg");
  assert.equal(result.bytes, blob.size);
  assert.equal(directory.files.get("image.svg"), "<svg></svg>");
});

test("诊断日志可重复写入同一文件且不会追加重复旧内容", async () => {
  const directory = memoryDirectory();
  const handle = await directory.getFileHandle("诊断.log", { create: true });
  await Writer.writeTextToHandle(handle, "第一次：失败 1 张");
  await Writer.writeTextToHandle(handle, "第二次：重试后全部完成");
  assert.equal(directory.files.get("诊断.log"), "第二次：重试后全部完成");
  assert.equal(directory.files.size, 1);
});
