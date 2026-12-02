import {fit, imageDimensions, MAX_ORIGINAL_BYTES, MAX_UPLOAD_BYTES} from './image-spec.mjs?v=053c8d7e6f52e09b';
import profile from './image-profile.mjs?v=053c8d7e6f52e09b';

let codecs;
async function compress(file) {
  const ext = /\.(jpg|jpeg|jfif|png|webp)$/i.exec(file.name)?.[1]?.toLowerCase();
  if (!ext || !file.size || file.size > MAX_ORIGINAL_BYTES) throw new Error('请选择不超过 20 MB 的 JPG、JFIF、PNG 或 WebP。');
  const header = imageDimensions(await file.arrayBuffer());
  const expected = ['jpeg', 'jfif'].includes(ext) ? 'jpg' : ext;
  if (!header || header.format !== expected || !header.width || !header.height || header.animated) {
    throw new Error('图片内容与文件格式不符，或不是可用的静态图片。');
  }
  if (header.width * header.height > 80_000_000) throw new Error('图片像素过大。');
  codecs ||= Promise.all([import('./vendor/resize/index.js'), import('./vendor/webp/encode.js')]);
  const [{default: resize}, {default: encode}] = await codecs;
  const decoded = await createImageBitmap(file, {imageOrientation: 'from-image'});
  try {
    const canvas = new OffscreenCanvas(decoded.width, decoded.height);
    const context = canvas.getContext('2d', {willReadFrequently: true});
    context.drawImage(decoded, 0, 0);
    const pixels = context.getImageData(0, 0, decoded.width, decoded.height);
    canvas.width = 1;
    canvas.height = 1;
    const sizes = [profile.maxEdge, profile.thumbnailMaxEdge];
    const quality = [profile.quality, profile.thumbnailQuality];
    const variations = [];
    for (const [i, maxEdge] of sizes.entries()) {
      const [width, height] = fit(pixels.width, pixels.height, maxEdge);
      const image = width === pixels.width && height === pixels.height ? pixels
        : await resize(pixels, {width, height, method: 'lanczos3', fitMethod: 'stretch', premultiply: true, linearRGB: false});
      const data = await encode(image, {quality: quality[i], method: profile.method, lossless: 0});
      if (data.byteLength > MAX_UPLOAD_BYTES) throw new Error('压缩后的图片超过存储上限。');
      const verified = imageDimensions(data);
      if (verified?.format !== 'webp' || verified.width !== width || verified.height !== height) {
        throw new Error('WebP 编码结果尺寸不符。');
      }
      variations.push({width, height, data});
    }
    return variations;
  } finally { decoded.close(); }
}

self.onmessage = async ({data: {index, file}}) => {
  try {
    const images = await compress(file);
    self.postMessage({index, images}, images.map(image => image.data));
  } catch (error) {
    self.postMessage({index, error: error instanceof Error && !/^[\x00-\x7f]+$/.test(error.message)
      ? error.message : '无法处理这张图片，请检查格式或稍后重试。'});
  }
};
