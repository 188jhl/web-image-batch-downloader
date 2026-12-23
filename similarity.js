/* 感知哈希与相似分组。纯函数同时供 Node.js 测试使用。 */
(function initSimilarity(root) {
  "use strict";

  function hammingDistance(left, right) {
    let value = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
    let count = 0;
    while (value) {
      count += Number(value & 1n);
      value >>= 1n;
    }
    return count;
  }

  function groupSimilar(images, threshold = 5, aspectTolerance = 0.08) {
    const parents = images.map((_, index) => index);
    function find(index) {
      if (parents[index] !== index) parents[index] = find(parents[index]);
      return parents[index];
    }
    function join(a, b) {
      const left = find(a), right = find(b);
      if (left !== right) parents[right] = left;
    }
    const unhashed = [];
    images.forEach((image, index) => { if (!image.hash) unhashed.push(image.id); });

    for (let a = 0; a < images.length; a++) {
      if (!images[a].hash) continue;
      for (let b = a + 1; b < images.length; b++) {
        if (!images[b].hash) continue;
        const first = images[a], second = images[b];
        if (first.width && first.height && second.width && second.height) {
          const aspectA = first.width / first.height;
          const aspectB = second.width / second.height;
          if (Math.abs(aspectA - aspectB) / Math.max(aspectA, aspectB) > aspectTolerance) continue;
        }
        if (hammingDistance(first.hash, second.hash) <= threshold) join(a, b);
      }
    }

    const buckets = new Map();
    images.forEach((image, index) => {
      if (!image.hash) return;
      const rootIndex = find(index);
      if (!buckets.has(rootIndex)) buckets.set(rootIndex, []);
      buckets.get(rootIndex).push(image);
    });
    const groups = [];
    const duplicateIds = [];
    let groupNumber = 0;
    for (const items of buckets.values()) {
      if (items.length < 2) continue;
      groupNumber++;
      const sorted = [...items].sort((a, b) => (b.width * b.height) - (a.width * a.height));
      const keep = sorted[0];
      const duplicates = sorted.slice(1);
      for (const item of items) {
        item.similarGroup = groupNumber;
        item.similarKept = item.id === keep.id;
      }
      duplicateIds.push(...duplicates.map(item => item.id));
      groups.push({
        id: groupNumber,
        keepId: keep.id,
        duplicateIds: duplicates.map(item => item.id),
        itemIds: items.map(item => item.id)
      });
    }
    return { groups, duplicateIds, unhashed };
  }

  async function blobToDhash(blob) {
    if (typeof OffscreenCanvas !== "function") throw new Error("当前浏览器不支持像素分析");
    let source = null;
    let objectUrl = "";
    try {
      if (typeof createImageBitmap === "function") {
        try { source = await createImageBitmap(blob); } catch { /* SVG 等格式回退到 HTMLImageElement */ }
      }
      if (!source) {
        objectUrl = URL.createObjectURL(blob);
        source = await new Promise((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error("图片像素解码失败"));
          image.src = objectUrl;
        });
      }
      const canvas = new OffscreenCanvas(9, 8);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(source, 0, 0, 9, 8);
      const pixels = context.getImageData(0, 0, 9, 8).data;
      const gray = new Uint8Array(72);
      for (let index = 0; index < gray.length; index++) {
        const offset = index * 4;
        gray[index] = Math.round(pixels[offset] * 0.299 + pixels[offset + 1] * 0.587 + pixels[offset + 2] * 0.114);
      }
      let hash = 0n;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const left = gray[y * 9 + x];
          const right = gray[y * 9 + x + 1];
          hash = (hash << 1n) | (left >= right ? 1n : 0n);
        }
      }
      return {
        hash: hash.toString(16).padStart(16, "0"),
        width: source.naturalWidth || source.width,
        height: source.naturalHeight || source.height
      };
    } finally {
      source?.close?.();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }

  const api = { hammingDistance, groupSimilar, blobToDhash };
  root.ImageBatchSimilarity = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
