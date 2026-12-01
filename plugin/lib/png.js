/**
 * 最小 PNG 编解码（纯 Node，只用 zlib）——为了在不解码整库的前提下裁剪/缩放截图。
 *
 * 为什么自己写：插件不能依赖 sharp/canvas（link 安装解析不到原生模块，还要编译），
 * 而 `phone_shot {crop, scale}` 要省 token 就必须在把图交给上下文之前裁好。
 *
 * 只支持 `screencap` 会产出的那几种：8 位深、颜色类型 2(RGB)/6(RGBA)、非隔行。
 * 遇到不支持的形态明确报 `unsupported-png`，不要猜。
 */
import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sizeOf(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (!buf.subarray(0, 8).equals(SIGNATURE)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 解码成 { width, height, channels, data }（data 为未过滤的原始字节）。 */
export function decode(buf) {
  const sz = sizeOf(buf);
  if (!sz) return { ok: false, err: '不是 PNG（签名不符）' };
  let off = 8;
  let ihdr = null;
  const idat = [];
  let palette = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const body = buf.subarray(off + 8, off + 8 + len);
    if (off + 12 + len > buf.length) break;
    if (type === 'IHDR') {
      ihdr = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        bitDepth: body[8],
        colorType: body[9],
        interlace: body[12],
      };
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'PLTE') palette = body;
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!ihdr) return { ok: false, err: 'PNG 没有 IHDR' };
  if (ihdr.bitDepth !== 8) return { ok: false, err: `unsupported-png: bitDepth=${ihdr.bitDepth}` };
  if (ihdr.interlace !== 0) return { ok: false, err: 'unsupported-png: interlaced' };
  const channels = ihdr.colorType === 6 ? 4 : ihdr.colorType === 2 ? 3 : ihdr.colorType === 0 ? 1 : 0;
  if (!channels) return { ok: false, err: `unsupported-png: colorType=${ihdr.colorType}` };

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch (e) {
    return { ok: false, err: `inflate 失败：${e.message}` };
  }
  const { width, height } = ihdr;
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return { ok: false, err: 'PNG 数据不完整' };

  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const dst = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? dst[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= channels ? prev[i - channels] : 0;
      let v = src[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) return { ok: false, err: `未知 PNG filter=${filter} (行 ${y})` };
      dst[i] = v & 0xff;
    }
  }
  return { ok: true, width, height, channels, palette, data: out };
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, body) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, body])), 0);
  return Buffer.concat([len, t, body, crc]);
}

/** 编码（每行 filter=0，够用且简单）。 */
export function encode(img) {
  const { width, height, channels, data } = img;
  const colorType = channels === 4 ? 6 : channels === 3 ? 2 : 0;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 裁剪：crop = { x, y, w, h }（按图片像素坐标，自动夹到图内）。 */
export function crop(img, rect) {
  const x0 = Math.max(0, Math.min(img.width - 1, Math.round(Number(rect.x ?? 0))));
  const y0 = Math.max(0, Math.min(img.height - 1, Math.round(Number(rect.y ?? 0))));
  const w0 = Math.max(1, Math.round(Number(rect.w ?? img.width)));
  const h0 = Math.max(1, Math.round(Number(rect.h ?? img.height)));
  const w = Math.min(w0, img.width - x0);
  const h = Math.min(h0, img.height - y0);
  const ch = img.channels;
  const stride = img.width * ch;
  const out = Buffer.alloc(w * h * ch);
  for (let y = 0; y < h; y += 1) {
    const src = (y0 + y) * stride + x0 * ch;
    img.data.copy(out, y * w * ch, src, src + w * ch);
  }
  return { width: w, height: h, channels: ch, data: out };
}

/** 缩放：factor<1 用盒式平均（截图缩小最自然），>1 用最近邻。 */
export function scale(img, factor) {
  const f = Number(factor);
  if (!Number.isFinite(f) || f <= 0 || Math.abs(f - 1) < 1e-6) return img;
  const ch = img.channels;
  const dw = Math.max(1, Math.round(img.width * f));
  const dh = Math.max(1, Math.round(img.height * f));
  const out = Buffer.alloc(dw * dh * ch);
  if (f < 1) {
    const sx = img.width / dw;
    const sy = img.height / dh;
    for (let y = 0; y < dh; y += 1) {
      const ys = Math.floor(y * sy);
      const ye = Math.max(ys + 1, Math.min(img.height, Math.floor((y + 1) * sy)));
      for (let x = 0; x < dw; x += 1) {
        const xs = Math.floor(x * sx);
        const xe = Math.max(xs + 1, Math.min(img.width, Math.floor((x + 1) * sx)));
        const acc = new Array(ch).fill(0);
        let n = 0;
        for (let yy = ys; yy < ye; yy += 1) {
          for (let xx = xs; xx < xe; xx += 1) {
            const i = (yy * img.width + xx) * ch;
            for (let c = 0; c < ch; c += 1) acc[c] += img.data[i + c];
            n += 1;
          }
        }
        const o = (y * dw + x) * ch;
        for (let c = 0; c < ch; c += 1) out[o + c] = Math.round(acc[c] / Math.max(1, n));
      }
    }
  } else {
    for (let y = 0; y < dh; y += 1) {
      const sy0 = Math.min(img.height - 1, Math.floor(y / f));
      for (let x = 0; x < dw; x += 1) {
        const sx0 = Math.min(img.width - 1, Math.floor(x / f));
        const i = (sy0 * img.width + sx0) * ch;
        const o = (y * dw + x) * ch;
        img.data.copy(out, o, i, i + ch);
      }
    }
  }
  return { width: dw, height: dh, channels: ch, data: out };
}

/** 一步到位：decode → crop → scale → encode。失败时返回 { ok:false, err }。 */
export function cropScalePng(buf, rect, factor) {
  const d = decode(buf);
  if (!d.ok) return d;
  let img = d;
  if (rect) img = crop(img, rect);
  if (factor) img = scale(img, factor);
  return { ok: true, buf: encode(img), width: img.width, height: img.height, srcWidth: d.width, srcHeight: d.height };
}

/**
 * RGBA（screencap 裸帧）→ 指定块 → RGB 图像对象。
 *
 * 为什么整屏 `screencap -p` 慢（实测 1.80s 传 3.55MB）而裸帧快（0.77s 传 10.4MB）：
 * 慢的不是传输，是设备端把整屏压成 PNG。所以改成"裸帧拉回来、主机侧裁块"——
 * 这个函数就是那条路径的第一步（裁块 + 丢掉 alpha，一次遍历完成）。
 *
 * rect 缺省 = 整帧；越界自动夹紧（和 crop 同语义）。
 */
export function rgbaToRgb(img, rect = null) {
  const w = img.width;
  const h = img.height;
  const data = img.data;
  const x0 = rect ? Math.max(0, Math.min(w - 1, Math.round(Number(rect.x ?? 0)))) : 0;
  const y0 = rect ? Math.max(0, Math.min(h - 1, Math.round(Number(rect.y ?? 0)))) : 0;
  const cw = rect ? Math.max(1, Math.min(Math.round(Number(rect.w ?? w)), w - x0)) : w;
  const ch = rect ? Math.max(1, Math.min(Math.round(Number(rect.h ?? h)), h - y0)) : h;
  const out = Buffer.allocUnsafe(cw * ch * 3);
  for (let y = 0; y < ch; y += 1) {
    let si = ((y0 + y) * w + x0) * 4;
    let di = y * cw * 3;
    for (let x = 0; x < cw; x += 1) {
      out[di] = data[si];
      out[di + 1] = data[si + 1];
      out[di + 2] = data[si + 2];
      si += 4;
      di += 3;
    }
  }
  return { width: cw, height: ch, channels: 3, data: out };
}