import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
// Small code-generated identity mark: three ascending usage bars. No external image/assets.
const size = 32, pixels = Buffer.alloc((size * 4 + 1) * size);
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
  const i = y * (size * 4 + 1) + 1 + x * 4;
  const bar = (x >= 7 && x < 11 && y >= 17 && y < 25) || (x >= 14 && x < 18 && y >= 11 && y < 25) || (x >= 21 && x < 25 && y >= 6 && y < 25);
  pixels.set(bar ? [54,205,180,255] : [17,29,47,255], i);
}
function crc(buf) { let c=0xffffffff; for(const b of buf) { c^=b; for(let k=0;k<8;k++) c=(c>>>1)^((c&1)?0xedb88320:0); } return (c^0xffffffff)>>>0; }
function chunk(type, data) { const key=Buffer.from(type), result=Buffer.alloc(data.length+12); result.writeUInt32BE(data.length); key.copy(result,4); data.copy(result,8); result.writeUInt32BE(crc(Buffer.concat([key,data])),data.length+8); return result; }
const header=Buffer.alloc(13); header.writeUInt32BE(size,0); header.writeUInt32BE(size,4); header[8]=8; header[9]=6;
const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
writeFileSync(new URL('../desktop/icon.png',import.meta.url), png);
const ico = Buffer.alloc(22); ico.writeUInt16LE(1,2); ico.writeUInt16LE(1,4); ico[6]=size; ico[7]=size;
ico.writeUInt16LE(1,10); ico.writeUInt16LE(32,12); ico.writeUInt32LE(png.length,14); ico.writeUInt32LE(22,18);
writeFileSync(new URL('../desktop/icon.ico',import.meta.url), Buffer.concat([ico,png]));
