"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { hammingDistance, groupSimilar } = require("../similarity.js");

test("汉明距离按不同比特位计数", () => {
  assert.equal(hammingDistance("0000000000000000", "0000000000000000"), 0);
  assert.equal(hammingDistance("0000000000000000", "ffffffffffffffff"), 64);
  assert.equal(hammingDistance("00000000000000f0", "000000000000000f"), 8);
});

test("相同感知哈希分组并保留最高分辨率", () => {
  const images = [
    { id: "small", hash: "abcdef0123456789", width: 320, height: 200 },
    { id: "large", hash: "abcdef0123456789", width: 1280, height: 800 },
    { id: "other", hash: "0000000000000000", width: 500, height: 500 },
    { id: "unknown", width: 100, height: 100 }
  ];
  const result = groupSimilar(images, 5);
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].keepId, "large");
  assert.deepEqual(result.duplicateIds, ["small"]);
  assert.deepEqual(result.unhashed, ["unknown"]);
  assert.equal(images[1].similarKept, true);
  assert.equal(images[0].similarKept, false);
});

test("宽高比差异过大时不合并为相似图", () => {
  const images = [
    { id: "wide", hash: "aaaaaaaaaaaaaaaa", width: 1600, height: 200 },
    { id: "square", hash: "aaaaaaaaaaaaaaaa", width: 500, height: 500 }
  ];
  const result = groupSimilar(images, 5);
  assert.equal(result.groups.length, 0);
  assert.equal(result.duplicateIds.length, 0);
});
