"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { crc32, createZip, uniqueName, shouldStartNewPack } = require("../zip.js");

function u32(bytes, offset) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true); }
function u16(bytes, offset) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, true); }

test("CRC32 与标准测试向量一致", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array()), 0);
});

test("ZIP Store 结构、UTF-8 文件名、条目数量及 CRC 正确", () => {
  const first = new TextEncoder().encode("first-image");
  const second = new Uint8Array([0, 1, 2, 3, 255]);
  const bytes = createZip([
    { name: "图片.png", data: first, date: new Date(2026, 0, 2, 3, 4, 5) },
    { name: "second.svg", data: second, date: new Date(2026, 0, 2, 3, 4, 5) }
  ]);
  assert.equal(u32(bytes, 0), 0x04034b50);
  assert.equal(u16(bytes, 6), 0x800, "应设置 UTF-8 文件名标志");
  assert.equal(u32(bytes, 14), crc32(first));
  assert.equal(u32(bytes, 18), first.length);
  assert.ok(bytes.some((value, index) => value === 0x50 && bytes[index + 1] === 0x4b && bytes[index + 2] === 0x01 && bytes[index + 3] === 0x02));
  const eocd = bytes.length - 22;
  assert.equal(u32(bytes, eocd), 0x06054b50);
  assert.equal(u16(bytes, eocd + 8), 2);
  assert.equal(u16(bytes, eocd + 10), 2);
  assert.equal(bytes.length, u32(bytes, eocd + 16) + u32(bytes, eocd + 12) + 22);
});

test("ZIP 内重名按大小写不敏感方式自动编号", () => {
  const used = new Set();
  assert.equal(uniqueName("Photo.png", used), "Photo.png");
  assert.equal(uniqueName("photo.PNG", used), "photo (2).PNG");
  assert.equal(uniqueName("photo.PNG", used), "photo (3).PNG");
});

test("ZIP 按 50 张或 100MB 自动分包且不在空包时分包", () => {
  assert.equal(shouldStartNewPack(0, 0, 104857601), false);
  assert.equal(shouldStartNewPack(49, 1000, 1000), false);
  assert.equal(shouldStartNewPack(50, 1000, 1000), true);
  assert.equal(shouldStartNewPack(2, 104857500, 100), false);
  assert.equal(shouldStartNewPack(2, 104857500, 101), true);
});
