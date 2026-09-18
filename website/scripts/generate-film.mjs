import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'public/cocurrent-flow.mp4');
const poster = resolve(root, 'public/cocurrent-flow.webp');
const width = 1280;
const height = 720;
const fps = 24;
const seconds = 8;
const frameCount = fps * seconds;
const laneYs = [150, 285, 435, 570];

const clamp = value => Math.min(1, Math.max(0, value));
const mix = (from, to, amount) => from + (to - from) * amount;
const smooth = value => {
  const x = clamp(value);
  return x * x * (3 - 2 * x);
};

function frameSvg(frame) {
  const progress = frame / (frameCount - 1);
  const reveal = smooth(progress / 0.2);
  const converge = smooth((progress - 0.2) / 0.58);
  const merge = smooth((progress - 0.68) / 0.24);
  const dash = -(frame * 2.2).toFixed(2);
  const endY = height / 2;

  const paths = laneYs.map((laneY, index) => {
    const middleY = mix(laneY, endY, converge * 0.42);
    const finalY = mix(laneY, endY, converge);
    const opacity = (0.18 + reveal * 0.36) * (1 - merge * 0.78);
    return `<path d="M -40 ${laneY} C 280 ${laneY}, 570 ${middleY}, 935 ${finalY} S 1160 ${endY}, 1320 ${endY}" fill="none" stroke="#f1eee6" stroke-width="1.4" stroke-linecap="round" stroke-dasharray="3 18" stroke-dashoffset="${dash - index * 9}" opacity="${opacity.toFixed(3)}" />`;
  }).join('');

  const travelers = laneYs.map((laneY, index) => {
    const phase = clamp((progress - index * 0.035) / 0.78);
    const x = mix(90, 948, phase);
    const pathAmount = smooth((x - 380) / 570) * converge;
    const y = mix(laneY, endY, pathAmount);
    const opacity = reveal * (1 - merge);
    const radius = index === 1 ? 6 : 4.2;
    const color = index === 1 ? '#ff5a36' : '#f1eee6';
    return `<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${radius}" fill="${color}" opacity="${opacity.toFixed(3)}" />`;
  }).join('');

  const mergedX = mix(940, 1200, merge);
  const gateOpacity = smooth((progress - 0.5) / 0.22);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" fill="#090a09" />
    <path d="M 0 ${endY} H ${width}" stroke="#f1eee6" stroke-width="1" opacity="0.06" />
    <path d="M 936 120 V 600" stroke="#f1eee6" stroke-width="1" opacity="${(gateOpacity * 0.16).toFixed(3)}" />
    <circle cx="936" cy="${endY}" r="52" fill="none" stroke="#f1eee6" stroke-width="1" opacity="${(gateOpacity * 0.18).toFixed(3)}" />
    <circle cx="936" cy="${endY}" r="18" fill="none" stroke="#ff5a36" stroke-width="1.5" opacity="${(gateOpacity * 0.72).toFixed(3)}" />
    ${paths}
    ${travelers}
    <path d="M 936 ${endY} H ${mergedX.toFixed(2)}" stroke="#ff5a36" stroke-width="2.2" stroke-linecap="round" opacity="${merge.toFixed(3)}" />
    <circle cx="${mergedX.toFixed(2)}" cy="${endY}" r="6" fill="#ff5a36" opacity="${merge.toFixed(3)}" />
  </svg>`;
}

const encoder = spawn(process.env.FFMPEG_PATH || 'ffmpeg', [
  '-y',
  '-f', 'rawvideo',
  '-pixel_format', 'rgb24',
  '-video_size', `${width}x${height}`,
  '-framerate', String(fps),
  '-i', 'pipe:0',
  '-an',
  '-c:v', 'libx264',
  '-preset', 'medium',
  '-crf', '20',
  '-pix_fmt', 'yuv420p',
  '-g', '12',
  '-keyint_min', '12',
  '-sc_threshold', '0',
  '-movflags', '+faststart',
  output,
], { stdio: ['pipe', 'inherit', 'inherit'] });

encoder.on('error', error => {
  throw error;
});

for (let frame = 0; frame < frameCount; frame += 1) {
  const svg = Buffer.from(frameSvg(frame));
  const pixels = await sharp(svg).removeAlpha().raw().toBuffer();
  if (!encoder.stdin.write(pixels)) await once(encoder.stdin, 'drain');

  if (frame === Math.round(frameCount * 0.52)) {
    await sharp(svg).webp({ quality: 84 }).toFile(poster);
  }
}

encoder.stdin.end();
const [code] = await once(encoder, 'close');
if (code !== 0) process.exit(code ?? 1);

console.log(`Generated ${output}`);
console.log(`Generated ${poster}`);
