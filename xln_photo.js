// Photo upload for the XLN "magnet" firmware: image conversion and the BLE upload protocol.
// No DOM access here except through the canvas passed in, so Node can test the pure parts
// (web_xln/test_node.mjs). The numbers match xln_firmware/common/xln_layout.h (checked by
// the test).

export const W = 400, H = 300, ROW = 50, IMG_BYTES = 15000, GREY_BYTES = 30000;
export const FMT_BW = 0, FMT_GREY4 = 2;
// Grey value of each panel level (0 black, 1 dark grey, 2 light grey, 3 white) for dithering;
// as GREY_LEVELS in tools/xln_images.py.
export const GREY_LEVELS = [0, 85, 170, 255];
export const STATUS_BYTES = 8;
export const NAME_PREFIX = "XLN-";

const uuid = (x) => `ff56${x}-fe76-48e7-96ef-854f1c8b28eb`;
export const UUID_SERVICE = uuid("9680");
export const UUID_CONTROL = uuid("9681");
export const UUID_DATA = uuid("9682");
export const UUID_STATUS = uuid("9683");

export const STATE = ["idle", "receiving", "done", "failed"];
export const ERRORS = {
  0: "ok", 1: "command not valid now", 2: "wrong size", 3: "unknown format",
  4: "offset mismatch", 5: "data past the end", 6: "upload incomplete",
  7: "CRC mismatch", 8: "flash erase or write failed", 9: "flash verify failed",
  10: "unknown command",
};

// ------------------------------------------------------------------ CRC-32 (zlib)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, crc = 0) {
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// ------------------------------------------------------------------ image
// Source rectangle for a photo of iw x ih (after rotation): fit "cover" fills the panel and
// crops, "contain" shows everything with white bars. zoom >= 1, panX/panY 0..1 (0.5 = centre).
export function placement(iw, ih, fit, zoom, panX, panY) {
  const base = fit === "contain" ? Math.min(W / iw, H / ih) : Math.max(W / iw, H / ih);
  const s = base * zoom;
  const dw = iw * s, dh = ih * s;                  // drawn size on the panel
  const dx = dw > W ? -(dw - W) * panX : (W - dw) * panX;
  const dy = dh > H ? -(dh - H) * panY : (H - dh) * panY;
  return { dx, dy, dw, dh };
}

// Gray values (0..255, floats) from RGBA, with the luma weights of Pillow's convert("L").
export function toGray(rgba) {
  const g = new Float64Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const r = rgba[4 * i], gg = rgba[4 * i + 1], b = rgba[4 * i + 2], a = rgba[4 * i + 3] / 255;
    const l = (r * 299 + gg * 587 + b * 114) / 1000;
    g[i] = l * a + 255 * (1 - a);                    // transparent = white
  }
  return g;
}

// Contrast around the mean (as Pillow's ImageEnhance.Contrast) and brightness as a factor.
export function adjust(gray, contrast, brightness) {
  if (contrast === 1 && brightness === 1) return gray;
  let mean = 0;
  for (const v of gray) mean += v;
  mean /= gray.length;
  const out = new Float64Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    let v = (mean + (gray[i] - mean) * contrast) * brightness;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

// Sharpen (unsharp mask with a 3 x 3 box blur): v + amount * (v - blur), clamped. amount 0
// returns the input unchanged.
export function sharpen(gray, amount) {
  if (!amount) return gray;
  const out = new Float64Array(gray.length);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let sum = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          sum += gray[yy * W + xx]; n++;
        }
      }
      const v = gray[y * W + x], r = v + amount * (v - sum / n);
      out[y * W + x] = r < 0 ? 0 : r > 255 ? 255 : r;
    }
  }
  return out;
}

// Levels: values at or below `black` become 0, at or above `white` 255, the rest stretched in
// between with gamma `mid` (above 1 brightens the middle tones). Defaults return the input.
export function levels(gray, black = 0, white = 255, mid = 1) {
  if (black === 0 && white === 255 && mid === 1) return gray;
  const span = Math.max(1, white - black), inv = 1 / mid;
  const out = new Float64Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    const t = (gray[i] - black) / span;
    out[i] = t <= 0 ? 0 : t >= 1 ? 255 : 255 * Math.pow(t, inv);
  }
  return out;
}

// Black and white points that clip `clip` of the pixels at each end (for an "Auto" button).
export function autoLevels(gray, clip = 0.005) {
  const hist = new Uint32Array(256);
  for (const v of gray) hist[Math.max(0, Math.min(255, Math.round(v)))]++;
  const limit = gray.length * clip;
  let black = 0, white = 255, n = 0;
  for (; black < 254; black++) { n += hist[black]; if (n > limit) break; }
  for (n = 0; white > black + 1; white--) { n += hist[white]; if (n > limit) break; }
  return { black, white };
}

const TAPS = {
  fs: [[0, 1, 7 / 16], [1, -1, 3 / 16], [1, 0, 5 / 16], [1, 1, 1 / 16]],
  atkinson: [[0, 1, 1 / 8], [0, 2, 1 / 8], [1, -1, 1 / 8], [1, 0, 1 / 8], [1, 1, 1 / 8], [2, 0, 1 / 8]],
};

// Panel data (15000 bytes, 1 = white, MSB = left pixel) from gray values; the same
// algorithm and order as tools/xln_images.py, so both give the same bytes.
export function dither(gray, method = "fs") {
  const a = Float64Array.from(gray);
  const out = new Uint8Array(IMG_BYTES);
  const taps = TAPS[method];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const old = a[y * W + x];
      const white = old >= 128;
      if (white) out[y * ROW + (x >> 3)] |= 0x80 >> (x & 7);
      if (!taps) continue;
      const err = old - (white ? 255 : 0);
      if (!err) continue;
      for (const [dy, dx, f] of taps) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && xx < W && yy < H) a[yy * W + xx] += err * f;
      }
    }
  }
  return out;
}

// 4 grey levels (XLN_FMT_GREY4, 30000 bytes): nearest level, error diffused as dither();
// bit 0 of each level in the first 15000 bytes, bit 1 in the second. Same bytes as
// tools/xln_images.py dither4() + pack_grey().
// `levels`: the grey value each panel level stands for (default GREY_LEVELS); the page's grey
// tone sliders move the two middle ones.
export function dither4(gray, method = "fs", levels = GREY_LEVELS) {
  const a = Float64Array.from(gray);
  const out = new Uint8Array(GREY_BYTES);
  const taps = TAPS[method];
  const L = levels;
  const bounds = [(L[0] + L[1]) / 2, (L[1] + L[2]) / 2, (L[2] + L[3]) / 2];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const old = a[y * W + x];
      let q = 0;
      while (q < 3 && old >= bounds[q]) q++;
      const bit = 0x80 >> (x & 7), i = y * ROW + (x >> 3);
      if (q & 1) out[i] |= bit;
      if (q & 2) out[IMG_BYTES + i] |= bit;
      if (!taps) continue;
      const err = old - L[q];
      if (!err) continue;
      for (const [dy, dx, f] of taps) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && xx < W && yy < H) a[yy * W + xx] += err * f;
      }
    }
  }
  return out;
}

// Grey value (0..255) of pixel i (= y * W + x) of panel data, black/white or grey.
export function pixelValue(data, i, levels = GREY_LEVELS) {
  const x = i % W, j = ((i / W) | 0) * ROW + (x >> 3), bit = 0x80 >> (x & 7);
  if (data.length !== GREY_BYTES) return data[j] & bit ? 255 : 0;
  return levels[(data[j] & bit ? 1 : 0) | (data[IMG_BYTES + j] & bit ? 2 : 0)];
}

// ------------------------------------------------------------------ protocol
export function startCommand(data) {
  const b = new Uint8Array(10);
  const v = new DataView(b.buffer);
  b[0] = 0x01;
  v.setUint32(1, data.length, true);
  v.setUint32(5, crc32(data), true);
  b[9] = data.length === GREY_BYTES ? FMT_GREY4 : FMT_BW;
  return b;
}

export const CMD_COMMIT = Uint8Array.of(0x02);
export const CMD_ABORT = Uint8Array.of(0x03);
export const CMD_TEST = Uint8Array.of(0x04);
export const CMD_DONE = Uint8Array.of(0x05);

export function parseStatus(dv) {
  return {
    state: dv.getUint8(0), error: dv.getUint8(1), received: dv.getUint16(2, true),
    mtu: dv.getUint16(4, true), proto: dv.getUint8(6),
  };
}

// Bytes of image data per DATA write for an ATT MTU: MTU - 3 (ATT header) - 2 (offset).
export function chunkSize(mtu) {
  return Math.max(18, Math.min(242, (mtu || 23) - 5));
}

export function dataPacket(data, offset, size) {
  const n = Math.min(size, data.length - offset);
  const p = new Uint8Array(2 + n);
  p[0] = offset & 0xFF;
  p[1] = offset >> 8;
  p.set(data.subarray(offset, offset + n), 2);
  return p;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Upload over an open link. chars: {control, data, status} (Web Bluetooth characteristics or
// anything with the same methods). onProgress(sent, total). Resolves on DONE, throws on failure.
export async function upload(chars, data, onProgress = () => {}, log = () => {}) {
  const readStatus = async () => parseStatus(await chars.status.readValue());
  let st = await readStatus();
  const size = chunkSize(st.mtu);
  log(`MTU ${st.mtu}: ${size} bytes per write`);
  // CONTROL shares the tag's 4-item write queue with DATA, so it can be busy too.
  const control = async (cmd) => {
    for (let i = 1; ; i++) {
      try { return await chars.control.writeValueWithResponse(cmd); }
      catch (e) { if (i >= 30) throw new Error(`command ${cmd[0]} keeps failing: ${e.message}`); }
      await sleep(40 * i);
    }
  };
  await control(startCommand(data));
  let off = 0, retries = 0;
  while (off < data.length) {
    try {
      await chars.data.writeValueWithResponse(dataPacket(data, off, size));
      off += Math.min(size, data.length - off);
      retries = 0;
      onProgress(off, data.length);
    } catch (e) {
      // Busy (queue full) or out of step: wait, then continue from what the tag has.
      if (++retries > 30) throw new Error(`write at ${off} keeps failing: ${e.message}`);
      await sleep(40 * retries);
      st = await readStatus();
      if (STATE[st.state] !== "receiving")
        throw new Error(`tag stopped the upload: ${ERRORS[st.error] || st.error}`);
      off = st.received;
      log(`resuming at ${off}`);
    }
  }
  await control(CMD_COMMIT);
  for (let i = 0; i < 40; i++) {
    st = await readStatus();
    if (STATE[st.state] === "done") return st;
    if (STATE[st.state] === "failed") throw new Error(`tag refused the image: ${ERRORS[st.error] || st.error}`);
    await sleep(150);
  }
  throw new Error("no answer to COMMIT");
}
