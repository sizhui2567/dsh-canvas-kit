// Format options shared by queue submission and the OpenAI-compatible transport.
export function outputFields(input = {}, refs = []) {
  const { output_format, frame_count, frame_duration_ms } = input;
  function bad(message) {
    throw Object.assign(new Error(message), { code: 'BAD_OUTPUT_FORMAT' });
  }
  if (output_format !== undefined && output_format !== 'svg' && output_format !== 'gif') {
    bad('output_format 只支持 svg 或 gif；静态图请省略此字段');
  }
  if (output_format !== 'gif' && (frame_count !== undefined || frame_duration_ms !== undefined)) {
    bad('frame_count 和 frame_duration_ms 只适用于 GIF');
  }
  if (output_format === 'svg' && refs.length) bad('SVG 仅支持文生图；请移除参考图');
  if (output_format === 'gif') {
    if (frame_count !== undefined && (!Number.isInteger(frame_count) || frame_count < 2 || frame_count > 16)) {
      bad('GIF 帧数须为 2–16 的整数');
    }
    if (frame_duration_ms !== undefined && (!Number.isInteger(frame_duration_ms) || frame_duration_ms < 20 || frame_duration_ms > 2000)) {
      bad('GIF 帧时长须为 20–2000 毫秒的整数');
    }
  }
  return {
    ...(output_format === undefined ? {} : { output_format }),
    ...(frame_count === undefined ? {} : { frame_count }),
    ...(frame_duration_ms === undefined ? {} : { frame_duration_ms }),
  };
}

const GIF_HEADER = /^(GIF87a|GIF89a)$/;

// Walk GIF block boundaries (not byte-pattern matches inside compressed pixels).
export function gifInfo(buf) {
  if (buf.length < 14 || !GIF_HEADER.test(buf.toString('ascii', 0, 6))) return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) return null;
  const paletteSize = (packed) => packed & 0x80 ? 3 * (2 << (packed & 7)) : 0;
  let offset = 13 + paletteSize(buf[10]);
  let delay = 0;
  const frameDurationsMs = [];
  while (offset < buf.length) {
    const kind = buf[offset++];
    if (kind === 0x3b) {
      return frameDurationsMs.length ? { width, height, frameDurationsMs, frameCount: frameDurationsMs.length } : null;
    }
    if (kind === 0x21) {
      if (offset >= buf.length) return null;
      const label = buf[offset++];
      if (label === 0xf9) {
        if (offset + 6 > buf.length || buf[offset] !== 4 || buf[offset + 5] !== 0) return null;
        delay = buf.readUInt16LE(offset + 2) * 10;
      } else if (label === 0x01) {
        delay = 0;
      }
    } else if (kind === 0x2c) {
      if (offset + 9 > buf.length) return null;
      offset += 9 + paletteSize(buf[offset + 8]) + 1;
      frameDurationsMs.push(delay);
      delay = 0;
    } else {
      return null;
    }
    for (;;) {
      if (offset >= buf.length) return null;
      const size = buf[offset++];
      if (!size) break;
      offset += size;
    }
  }
  return null;
}

// Recognition only, not sanitization. SVG assets are served under an opaque,
// scriptless CSP and must be previewed as images, never injected as markup.
export function isSvg(buf) {
  if (buf.length > 4 * 1024 * 1024) return false;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return false; }
  if (text.includes('\0')) return false;
  text = text.trim().replace(/^<\?xml\s[^?]*\?>\s*/i, '').replace(/^(?:<!--[\s\S]*?-->\s*)+/, '');
  return /^<svg(?=[\s/>])[^>]*(?:\/>$|>[\s\S]*<\/svg\s*>$)/i.test(text);
}

export const MEDIA_EXTENSIONS = Object.freeze({
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
});
