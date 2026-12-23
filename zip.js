/* 无压缩 ZIP（Store）：图片本身已压缩，无需再引入第三方压缩库。 */
(function initZipBuilder(root) {
  "use strict";
  const encoder = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let k = 0; k < 8; k++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    crcTable[n] = value >>> 0;
  }

  function crc32(data) {
    let crc = 0xffffffff;
    for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(dateValue) {
    const date = dateValue instanceof Date ? dateValue : new Date();
    const year = Math.max(1980, date.getFullYear());
    return {
      time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
      date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
    };
  }

  function setHeader(target, signature) {
    const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
    view.setUint32(0, signature, true);
    return view;
  }

  function concat(parts, total) {
    const output = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { output.set(part, offset); offset += part.length; }
    return output;
  }

  function createZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    let centralSize = 0;
    for (const entry of entries) {
      const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
      const name = encoder.encode(String(entry.name).replace(/\\/g, "/").replace(/^\/+/, ""));
      if (!name.length) throw new Error("ZIP 条目名不能为空");
      if (data.length > 0xffffffff || offset > 0xffffffff) throw new Error("超过 ZIP32 大小限制");
      const checksum = crc32(data);
      const { time, date } = dosDateTime(entry.date);

      const local = new Uint8Array(30 + name.length + data.length);
      const lv = setHeader(local, 0x04034b50);
      lv.setUint16(4, 20, true); lv.setUint16(6, 0x800, true); lv.setUint16(8, 0, true);
      lv.setUint16(10, time, true); lv.setUint16(12, date, true);
      lv.setUint32(14, checksum, true); lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true);
      lv.setUint16(26, name.length, true); lv.setUint16(28, 0, true);
      local.set(name, 30); local.set(data, 30 + name.length);
      localParts.push(local);

      const central = new Uint8Array(46 + name.length);
      const cv = setHeader(central, 0x02014b50);
      cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x800, true); cv.setUint16(10, 0, true);
      cv.setUint16(12, time, true); cv.setUint16(14, date, true);
      cv.setUint32(16, checksum, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
      central.set(name, 46);
      centralParts.push(central);
      centralSize += central.length;
      offset += local.length;
    }
    const end = new Uint8Array(22);
    const ev = setHeader(end, 0x06054b50);
    ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true); ev.setUint16(20, 0, true);
    return concat([...localParts, ...centralParts, end], offset + centralSize + end.length);
  }

  function uniqueName(filename, usedNames) {
    let name = filename;
    let index = 2;
    const key = value => value.toLowerCase();
    while (usedNames.has(key(name))) {
      const dot = filename.lastIndexOf(".");
      name = dot > 0 ? `${filename.slice(0, dot)} (${index})${filename.slice(dot)}` : `${filename} (${index})`;
      index++;
    }
    usedNames.add(key(name));
    return name;
  }

  function shouldStartNewPack(count, bytes, incomingBytes, maxCount = 50, maxBytes = 104857600) {
    return count > 0 && (count >= maxCount || bytes + incomingBytes > maxBytes);
  }

  const api = { crc32, createZip, uniqueName, shouldStartNewPack };
  root.ImageBatchZip = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
