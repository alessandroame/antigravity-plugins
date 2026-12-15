/**
 * Minimal zero-dependency QR Code encoder (ISO/IEC 18004, Byte mode, Error Correction Level L, Versions 1..10).
 * Generates deterministic boolean/0-1 matrices for crisp client-side SVG rendering without innerHTML or external CDNs.
 */

// Version 1..10 EC Level L: [totalCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCodewordsGroup1, numBlocksGroup2, dataCodewordsGroup2]
const VERSION_L_SPECS = [
  null,
  [26, 7, 1, 19, 0, 0],     // V1  (21x21, max 17 bytes)
  [44, 10, 1, 34, 0, 0],    // V2  (25x25, max 32 bytes)
  [70, 15, 1, 55, 0, 0],    // V3  (29x29, max 53 bytes)
  [100, 20, 1, 80, 0, 0],   // V4  (33x33, max 78 bytes)
  [134, 26, 1, 108, 0, 0],  // V5  (37x37, max 106 bytes)
  [172, 18, 2, 68, 0, 0],   // V6  (41x41, max 134 bytes)
  [196, 20, 2, 78, 0, 0],   // V7  (45x45, max 154 bytes)
  [242, 24, 2, 97, 0, 0],   // V8  (49x49, max 192 bytes)
  [292, 30, 2, 116, 0, 0],  // V9  (53x53, max 230 bytes)
  [346, 18, 2, 68, 2, 69]   // V10 (57x57, max 271 bytes)
];

const ALIGNMENT_POSITIONS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50]
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const b of data) {
    const factor = b ^ rem[0];
    for (let i = 0; i < ecCount - 1; i++) {
      rem[i] = rem[i + 1] ^ gfMul(gen[i + 1], factor);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount], factor);
  }
  return Array.from(rem);
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    const [, , b1, d1, b2, d2] = VERSION_L_SPECS[v];
    const totalDataCodewords = b1 * d1 + b2 * d2;
    const countBits = v <= 9 ? 8 : 16;
    const capacityBits = totalDataCodewords * 8;
    if (4 + countBits + byteLen * 8 <= capacityBits) {
      return v;
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 271 bytes for V10-L).`);
}

function buildCodewords(bytes, version) {
  const [, ecPerBlock, b1, d1, b2, d2] = VERSION_L_SPECS[version];
  const totalData = b1 * d1 + b2 * d2;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }
  let padIdx = 0;
  while (data.length < totalData) {
    data.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx++;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < b1; i++) {
    const slice = data.slice(offset, offset + d1);
    offset += d1;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, ecPerBlock));
  }
  for (let i = 0; i < b2; i++) {
    const slice = data.slice(offset, offset + d2);
    offset += d2;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, ecPerBlock));
  }

  const interleaved = [];
  const maxDataLen = Math.max(d1, d2);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      interleaved.push(ec[i]);
    }
  }
  return interleaved;
}

function computeFormatBits(ecLevelBits, maskPattern) {
  const data = (ecLevelBits << 3) | maskPattern;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

/**
 * Encodes a UTF-8 string into a square QR Code matrix of `0` (light) and `1` (dark) modules.
 * @param {string} text
 * @returns {{ version: number, size: number, matrix: number[][] }}
 */
export function encodeQrMatrix(text) {
  const bytes = Array.from(Buffer.from(String(text || ''), 'utf-8'));
  const version = chooseVersion(bytes.length);
  const size = version * 4 + 17;
  const matrix = Array.from({ length: size }, () => new Array(size).fill(0));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    matrix[r][c] = dark ? 1 : 0;
    isFunction[r][c] = true;
  };

  // Finder patterns + separators
  const drawFinder = (top, left) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = top + r;
        const cc = left + c;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark =
          inOuter &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFunc(rr, cc, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns (drawn before timing patterns so V7..V10 centers on row/col 6 are not skipped)
  const centers = ALIGNMENT_POSITIONS[version] || [];
  for (const r of centers) {
    for (const c of centers) {
      if (isFunction[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    if (!isFunction[6][i]) setFunc(6, i, i % 2 === 0);
    if (!isFunction[i][6]) setFunc(i, 6, i % 2 === 0);
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info (V7+)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data + EC bits in zigzag columns
  const codewords = buildCodewords(bytes, version);
  const allBits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) allBits.push((cw >>> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (isFunction[row][c]) continue;
        const bit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
        // Apply mask pattern 0: (row + col) % 2 === 0
        matrix[row][c] = (row + c) % 2 === 0 ? bit ^ 1 : bit;
      }
    }
    upward = !upward;
  }

  // Write format info (EC Level L = 0b01, Mask 0 = 0b000)
  const fmt = computeFormatBits(0b01, 0);
  for (let i = 0; i <= 5; i++) setFunc(8, i, Boolean((fmt >>> (14 - i)) & 1));
  setFunc(8, 7, Boolean((fmt >>> 8) & 1));
  setFunc(8, 8, Boolean((fmt >>> 7) & 1));
  setFunc(7, 8, Boolean((fmt >>> 6) & 1));
  for (let i = 9; i < 15; i++) setFunc(14 - i, 8, Boolean((fmt >>> (14 - i)) & 1));

  for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, Boolean((fmt >>> i) & 1));
  for (let i = 0; i < 7; i++) setFunc(size - 7 + i, 8, Boolean((fmt >>> (14 - i)) & 1));

  return { version, size, matrix };
}
