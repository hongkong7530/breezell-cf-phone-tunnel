// 生成插件图标 media/icon.png（128×128，无依赖：用距离场画圆角渐变底 + 白色云朵 + 手机）
// 用法：node tools/make-icon.cjs
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const N = 128;
const SS = 4; // 超采样抗锯齿
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sdRoundRect = (x, y, cx, cy, hw, hh, r) => {
	const dx = Math.abs(x - cx) - hw + r;
	const dy = Math.abs(y - cy) - hh + r;
	return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};
const sdCircle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r;

function shade(x, y) {
	// 背景：圆角方块，橙→粉渐变（Cloudflare 橙 + 手机粉）
	const bg = sdRoundRect(x, y, 64, 64, 60, 60, 26);
	if (bg > 0) {
		return [0, 0, 0, 0];
	}
	const t = clamp((x + y) / 256, 0, 1);
	let c = [246 + (236 - 246) * t, 130 + (72 - 130) * t, 31 + (153 - 31) * t];
	// 云朵 = 三个圆 + 底部圆角条
	const cloud = Math.min(
		sdCircle(x, y, 50, 62, 18),
		sdCircle(x, y, 72, 54, 23),
		sdCircle(x, y, 92, 68, 14),
		sdRoundRect(x, y, 66, 72, 36, 10, 10),
	);
	if (cloud <= 0) {
		c = [255, 255, 255];
	}
	// 手机：云朵前方的深色圆角矩形 + 白色屏幕
	const phoneOuter = sdRoundRect(x, y, 64, 86, 14, 22, 5);
	if (phoneOuter <= 2.5 && phoneOuter > 0 && cloud <= 3) {
		c = [255, 255, 255]; // 手机与云之间留白描边
	}
	if (phoneOuter <= 0) {
		c = [40, 44, 52];
		const screen = sdRoundRect(x, y, 64, 84, 10, 16, 2);
		if (screen <= 0) {
			c = [255, 255, 255];
			// 屏幕里的上行箭头：三角形箭头 + 竖杆
			const shaft = sdRoundRect(x, y, 64, 88, 1.8, 7, 1);
			const inHead = y >= 73 && y <= 82 && Math.abs(x - 64) <= (y - 73) * 0.8;
			if (shaft <= 0 || inHead) {
				c = [246, 110, 60];
			}
		}
		if (sdCircle(x, y, 64, 103.5, 1.6) <= 0) {
			c = [200, 200, 205];
		}
	}
	return [c[0], c[1], c[2], 255];
}

const raw = Buffer.alloc(N * (N * 4 + 1));
for (let py = 0; py < N; py++) {
	raw[py * (N * 4 + 1)] = 0;
	for (let px = 0; px < N; px++) {
		const acc = [0, 0, 0, 0];
		for (let sy = 0; sy < SS; sy++) {
			for (let sx = 0; sx < SS; sx++) {
				const p = shade(px + (sx + 0.5) / SS, py + (sy + 0.5) / SS);
				acc[0] += p[0] * p[3]; acc[1] += p[1] * p[3]; acc[2] += p[2] * p[3]; acc[3] += p[3];
			}
		}
		const o = py * (N * 4 + 1) + 1 + px * 4;
		const a = acc[3] / (SS * SS);
		raw[o] = acc[3] ? Math.round(acc[0] / acc[3]) : 0;
		raw[o + 1] = acc[3] ? Math.round(acc[1] / acc[3]) : 0;
		raw[o + 2] = acc[3] ? Math.round(acc[2] / acc[3]) : 0;
		raw[o + 3] = Math.round(a);
	}
}

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) { c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; } return c >>> 0; });
const crc32 = buf => { let c = 0xFFFFFFFF; for (const b of buf) { c = CRC[(c ^ b) & 0xFF] ^ (c >>> 8); } return (c ^ 0xFFFFFFFF) >>> 0; };
const chunk = (type, data) => {
	const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
	const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
	return Buffer.concat([len, td, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
	chunk('IHDR', ihdr),
	chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
	chunk('IEND', Buffer.alloc(0)),
]);
const out = path.join(__dirname, '..', 'media', 'icon.png');
fs.writeFileSync(out, png);
console.log(`${out} ${png.length} bytes`);
