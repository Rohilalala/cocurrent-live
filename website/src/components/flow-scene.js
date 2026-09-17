import * as THREE from 'three';

const SEGMENTS = 240;
const LANES = 5;
const smooth = (a, b, value) => THREE.MathUtils.smoothstep(value, a, b);

// Both the visible line and its traveler use this same vertex buffer.
export function updateLane(positions, lane, progress) {
  const merge = smooth(0.64, 1, progress);
  const braid = Math.sin(Math.PI * smooth(0.08, 0.86, progress));
  const phase = lane / LANES * Math.PI * 2;
  for (let i = 0; i <= SEGMENTS; i += 1) {
    const t = i / SEGMENTS;
    const envelope = Math.sin(Math.PI * t) ** 2;
    const angle = t * Math.PI * 2 + phase + progress * Math.PI;
    const spread = (lane - 2) * 0.82;
    positions[i * 3] = (t - 0.5) * 13;
    positions[i * 3 + 1] = (spread * (1 - braid * envelope) + Math.sin(angle) * braid * envelope * 2.15) * (1 - merge);
    positions[i * 3 + 2] = Math.cos(angle) * braid * envelope * 2.15 * (1 - merge);
  }
}

export function pointOnLine(positions, t, target) {
  const index = THREE.MathUtils.clamp(t, 0, 1) * SEGMENTS;
  const left = Math.min(SEGMENTS - 1, Math.floor(index));
  const amount = index - left;
  return target.set(
    THREE.MathUtils.lerp(positions[left * 3], positions[(left + 1) * 3], amount),
    THREE.MathUtils.lerp(positions[left * 3 + 1], positions[(left + 1) * 3 + 1], amount),
    THREE.MathUtils.lerp(positions[left * 3 + 2], positions[(left + 1) * 3 + 2], amount),
  );
}

export function createFlowScene(host) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
  renderer.setClearColor(0x0a0a0a, 0);
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-7.5, 7.5, 4, -4, 0.1, 60);
  camera.position.set(0, 0, 20);
  const sculpture = new THREE.Group();
  scene.add(sculpture);

  const dotGeometry = new THREE.SphereGeometry(0.066, 16, 12);
  const lanes = Array.from({ length: LANES }, (_, lane) => {
    const orange = lane === 2;
    const positions = new Float32Array((SEGMENTS + 1) * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
    const material = new THREE.LineBasicMaterial({ color: orange ? 0xff5a36 : 0xf1eee6, transparent: true, opacity: orange ? 0.9 : 0.42 });
    const line = new THREE.Line(geometry, material);
    line.frustumCulled = false;
    const dot = new THREE.Mesh(dotGeometry, new THREE.MeshBasicMaterial({ color: orange ? 0xff5a36 : 0xf1eee6, transparent: true }));
    if (orange) dot.scale.setScalar(1.3);
    sculpture.add(line, dot);
    return { positions, geometry, material, dot, orange };
  });

  let width = 0;
  let height = 0;
  return {
    draw(progress, pointer) {
      const nextWidth = host.clientWidth;
      const nextHeight = host.clientHeight;
      if (width !== nextWidth || height !== nextHeight) {
        width = nextWidth;
        height = nextHeight;
        renderer.setSize(width, height);
        const aspect = width / Math.max(1, height);
        const viewWidth = Math.max(15, 6 * aspect);
        camera.left = -viewWidth / 2;
        camera.right = viewWidth / 2;
        camera.top = viewWidth / aspect / 2;
        camera.bottom = -camera.top;
        camera.updateProjectionMatrix();
      }

      const settle = smooth(0.78, 1, progress);
      sculpture.rotation.set(pointer.y * 0.12, pointer.x * 0.14, Math.sin(progress * Math.PI) * -0.1);
      lanes.forEach((lane, index) => {
        updateLane(lane.positions, index, progress);
        lane.geometry.attributes.position.needsUpdate = true;
        const t = THREE.MathUtils.lerp(0.08 + index * 0.027, 0.94, progress);
        pointOnLine(lane.positions, t, lane.dot.position);
        lane.material.opacity = lane.orange ? 0.95 : 0.46 * (1 - settle * 0.92);
        lane.dot.material.opacity = lane.orange ? 1 : 1 - settle;
      });
      renderer.render(scene, camera);
    },
    dispose() {
      lanes.forEach(lane => {
        lane.geometry.dispose();
        lane.material.dispose();
        lane.dot.material.dispose();
      });
      dotGeometry.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
