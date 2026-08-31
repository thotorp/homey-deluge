'use strict';

// Genererer Homeys seks påkrevde PNG-størrelser fra den samme geometrien som
// ligger i icon.svg-filene, så butikkbildene og maskeikonene alltid viser
// nøyaktig samme dråpe.
//
//   App:    250x175, 500x350, 1000x700
//   Driver:  75x75,  500x500, 1000x1000
//
// Ingen avhengigheter: zlib ligger i Node, og vi skriver en enkel 8-bit
// RGB-PNG uten interlace. Kantene glattes med 4x4 supersampling.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// --------------------------------------------------------------- Geometri
// Alt regnes i det samme 256x256-rommet som SVG-ene bruker.

const DROP = {
  cx: 128,
  cy: 156,
  r: 64,
  apexY: 36,
};

// Tangeringspunktene der sirkelen møter linjene opp mot spissen. Utledet av
// at (P - senter) står normalt på (P - spiss), som gir Py = cy - r²/h.
const H = DROP.cy - DROP.apexY;
const TANGENT_Y = DROP.cy - (DROP.r * DROP.r) / H;
const TANGENT_DX = DROP.r * Math.sqrt(1 - (DROP.r * DROP.r) / (H * H));

// Pil som stanses ut av dråpen på driverikonet.
const ARROW = [
  [116, 96], [140, 96], [140, 148], [162, 148],
  [128, 194], [94, 148], [116, 148],
];

function insideDrop(x, y) {
  const dx = x - DROP.cx;
  const dy = y - DROP.cy;
  if (dx * dx + dy * dy <= DROP.r * DROP.r) return true;

  // Trekanten mellom spissen og de to tangeringspunktene.
  return insidePolygon(x, y, [
    [DROP.cx, DROP.apexY],
    [DROP.cx - TANGENT_DX, TANGENT_Y],
    [DROP.cx + TANGENT_DX, TANGENT_Y],
  ]);
}

function insidePolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    const intersects = (yi > y) !== (yj > y)
      && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

// ------------------------------------------------------------- Tegneflate

const BACKGROUND_TOP = [0x35, 0x7f, 0xbe];
const BACKGROUND_BOTTOM = [0x12, 0x3a, 0x59];
const FOREGROUND = [0xff, 0xff, 0xff];

const SAMPLES = 4;

/**
 * @param {number} width
 * @param {number} height
 * @param {object} opts
 * @param {number} opts.fill   Hvor stor del av høyden dråpen skal dekke
 * @param {boolean} opts.arrow Stans ut nedlastingspilen
 */
function render(width, height, { fill, arrow }) {
  const scale = (height * fill) / 256;
  const offsetX = width / 2 - 128 * scale;
  const offsetY = height / 2 - 128 * scale;

  const pixels = Buffer.alloc(width * height * 3);

  for (let y = 0; y < height; y++) {
    // Bakgrunnen er en loddrett gradient, så den regnes én gang per rad.
    const t = height === 1 ? 0 : y / (height - 1);
    const bg = [
      Math.round(BACKGROUND_TOP[0] + (BACKGROUND_BOTTOM[0] - BACKGROUND_TOP[0]) * t),
      Math.round(BACKGROUND_TOP[1] + (BACKGROUND_BOTTOM[1] - BACKGROUND_TOP[1]) * t),
      Math.round(BACKGROUND_TOP[2] + (BACKGROUND_BOTTOM[2] - BACKGROUND_TOP[2]) * t),
    ];

    for (let x = 0; x < width; x++) {
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const px = (x + (sx + 0.5) / SAMPLES - offsetX) / scale;
          const py = (y + (sy + 0.5) / SAMPLES - offsetY) / scale;
          if (!insideDrop(px, py)) continue;
          if (arrow && insidePolygon(px, py, ARROW)) continue;
          hits++;
        }
      }

      const alpha = hits / (SAMPLES * SAMPLES);
      const offset = (y * width + x) * 3;
      for (let c = 0; c < 3; c++) {
        pixels[offset + c] = Math.round(bg[c] + (FOREGROUND[c] - bg[c]) * alpha);
      }
    }
  }

  return { width, height, pixels };
}

// ------------------------------------------------------------ PNG-skriving

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng({ width, height, pixels }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitdybde
  ihdr[9] = 2; // fargetype 2 = RGB

  // Filtertype 0 (ingen) foran hver rad. Gradienten komprimerer godt uansett.
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const from = y * width * 3;
    pixels.copy(raw, y * (1 + width * 3) + 1, from, from + width * 3);
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ----------------------------------------------------------------- Kjøring

const root = path.join(__dirname, '..');

const targets = [
  ['assets/images/small.png', 250, 175, { fill: 0.62, arrow: false }],
  ['assets/images/large.png', 500, 350, { fill: 0.62, arrow: false }],
  ['assets/images/xlarge.png', 1000, 700, { fill: 0.62, arrow: false }],
  ['drivers/server/assets/images/small.png', 75, 75, { fill: 0.66, arrow: true }],
  ['drivers/server/assets/images/large.png', 500, 500, { fill: 0.66, arrow: true }],
  ['drivers/server/assets/images/xlarge.png', 1000, 1000, { fill: 0.66, arrow: true }],
];

for (const [file, width, height, opts] of targets) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, encodePng(render(width, height, opts)));
  console.log(`${file}  ${width}x${height}`);
}
