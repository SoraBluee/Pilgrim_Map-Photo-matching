export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_ORIGINAL_BYTES = 20 * 1024 * 1024;

export function imageDimensions(buffer) {
  const d = new DataView(buffer);
  const tag = (i, text) => i + text.length <= d.byteLength
    && [...text].every((letter, n) => d.getUint8(i + n) === letter.charCodeAt(0));
  if (d.byteLength < 24) return null;
  if (d.getUint32(0) === 0x89504e47 && d.getUint32(4) === 0x0d0a1a0a && tag(12, 'IHDR')) {
    return {format: 'png', width: d.getUint32(16), height: d.getUint32(20)};
  }
  if (tag(0, 'RIFF') && tag(8, 'WEBP')) {
    const u24 = i => d.getUint8(i) + 256 * d.getUint16(i + 1, true);
    if (d.byteLength >= 30 && tag(12, 'VP8X')) {
      return {format: 'webp', width: 1 + u24(24), height: 1 + u24(27), animated: !!(d.getUint8(20) & 2)};
    }
    if (d.byteLength >= 30 && tag(12, 'VP8 ') && d.getUint16(23) === 0x9d01 && d.getUint8(25) === 0x2a) {
      return {format: 'webp', width: d.getUint16(26, true) & 0x3fff, height: d.getUint16(28, true) & 0x3fff};
    }
    if (tag(12, 'VP8L') && d.byteLength >= 25 && d.getUint8(20) === 0x2f) {
      const bits = d.getUint32(21, true);
      return {format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1};
    }
  }
  if (d.getUint16(0) === 0xffd8) {
    let i = 2;
    while (i + 3 < d.byteLength && d.getUint8(i++) === 0xff) {
      while (i < d.byteLength && d.getUint8(i) === 0xff) i++;
      if (i + 2 >= d.byteLength) break;
      const marker = d.getUint8(i++);
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const size = d.getUint16(i);
      if (size < 2 || i + size > d.byteLength) break;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && size >= 8) {
        return {format: 'jpg', width: d.getUint16(i + 5), height: d.getUint16(i + 3)};
      }
      i += size;
    }
  }
  return null;
}

export function fit(width, height, maxEdge) {
  const ratio = Math.min(1, maxEdge / Math.max(width, height));
  return [Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio))];
}

export async function sha256(data) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await data.arrayBuffer()));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function previewWebp(blob) {
  if (blob.size > MAX_UPLOAD_BYTES) throw new Error('图片超出尺寸限制。');
  const data = imageDimensions(await blob.slice(0, 30).arrayBuffer());
  if (data?.format !== 'webp' || !data.width || !data.height || data.animated || Math.max(data.width, data.height) > 1600) {
    throw new Error('预览文件不是有效的静态 WebP。');
  }
  return URL.createObjectURL(new Blob([blob], {type: 'image/webp'}));
}
