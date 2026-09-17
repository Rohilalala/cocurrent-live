import * as THREE from 'three';

const WIDTH = 1280;
const HEIGHT = 720;
const SEGMENTS = 240;
const LANE_Y = [150, 285, 435, 570];
const INK = 0x090a09;
const BONE = 0xf1eee6;
const ORANGE = 0xff5a36;
const clamp = value => THREE.MathUtils.clamp(value, 0, 1);
const smooth = value => {
  const x = clamp(value);
  return x * x * (3 - 2 * x);
};
const mix = (from, to, amount) => THREE.MathUtils.lerp(from, to, amount);

function cubic(out, offset, t, p0, p1, p2, p3) {
  const inverse = 1 - t;
  const a = inverse ** 3;
  const b = 3 * inverse ** 2 * t;
  const c = 3 * inverse * t ** 2;
  const d = t ** 3;
  out[offset] = a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0];
  out[offset + 1] = a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1];
  out[offset + 2] = 0;
}

// Writes the exact two-cubic path used by the original film into the visible line buffer.
export function updateLane(positions, lane, progress) {
  const p = clamp(progress);
  const laneY = LANE_Y[lane] ?? LANE_Y[0];
  const converge = smooth((p - 0.2) / 0.58);
  const middleY = mix(laneY, HEIGHT / 2, converge * 0.42);
  const finalY = mix(laneY, HEIGHT / 2, converge);
  const firstSegments = Math.round(SEGMENTS * (975 / 1360));
  const first = [[-40, laneY], [280, laneY], [570, middleY], [935, finalY]];
  const second = [
    [935, finalY],
    [1300, finalY * 2 - middleY],
    [1160, HEIGHT / 2],
    [1320, HEIGHT / 2],
  ];

  for (let index = 0; index <= SEGMENTS; index += 1) {
    if (index <= firstSegments) {
      cubic(positions, index * 3, index / firstSegments, ...first);
    } else {
      cubic(positions, index * 3, (index - firstSegments) / (SEGMENTS - firstSegments), ...second);
    }
  }
}

export function pointOnLine(positions, t, target) {
  const finalVertex = positions.length / 3 - 1;
  const cursor = clamp(t) * finalVertex;
  const left = Math.min(finalVertex - 1, Math.floor(cursor));
  const amount = cursor - left;
  return target.set(
    mix(positions[left * 3], positions[(left + 1) * 3], amount),
    mix(positions[left * 3 + 1], positions[(left + 1) * 3 + 1], amount),
    mix(positions[left * 3 + 2], positions[(left + 1) * 3 + 2], amount),
  );
}

function pathAmountAtX(positions, x) {
  let closestAmount = 0;
  let closestDistance = Infinity;
  for (let index = 0; index < SEGMENTS; index += 1) {
    const x0 = positions[index * 3];
    const x1 = positions[(index + 1) * 3];
    if (x >= Math.min(x0, x1) && x <= Math.max(x0, x1) && x0 !== x1) {
      return (index + (x - x0) / (x1 - x0)) / SEGMENTS;
    }
    const nextDistance = Math.abs(x0 - x);
    if (nextDistance < closestDistance) {
      closestAmount = index / SEGMENTS;
      closestDistance = nextDistance;
    }
  }
  return closestAmount;
}

function lineGeometry(points) {
  const geometry = new THREE.BufferGeometry();
  geometry.setFromPoints(points.map(([x, y]) => new THREE.Vector3(x, y, 0)));
  return geometry;
}

function circleLine(radius, color, linewidth = 1) {
  const points = Array.from({ length: 65 }, (_, index) => {
    const angle = index / 64 * Math.PI * 2;
    return [936 + Math.cos(angle) * radius, HEIGHT / 2 + Math.sin(angle) * radius];
  });
  const material = new THREE.LineBasicMaterial({ color, linewidth, transparent: true, opacity: 0 });
  return new THREE.Line(lineGeometry(points), material);
}

export function createFlowScene(host) {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.setAttribute('aria-hidden', 'true');
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(0, WIDTH, 0, HEIGHT, -10, 10);
  camera.position.z = 5;
  const composition = new THREE.Group();
  scene.add(composition);

  const guideMaterial = new THREE.LineBasicMaterial({ color: BONE, transparent: true, opacity: 0.06 });
  const guide = new THREE.Line(lineGeometry([[0, 360], [1280, 360]]), guideMaterial);
  const gateMaterial = new THREE.LineBasicMaterial({ color: BONE, transparent: true, opacity: 0 });
  const gate = new THREE.Line(lineGeometry([[936, 120], [936, 600]]), gateMaterial);
  const outerRing = circleLine(52, BONE);
  const innerRing = circleLine(18, ORANGE, 1.5);
  composition.add(guide, gate, outerRing, innerRing);

  const markerGeometries = [4.2, 6, 4.2, 4.2].map(radius => new THREE.CircleGeometry(radius, 18));
  const lanes = LANE_Y.map((_, laneIndex) => {
    const positions = new Float32Array((SEGMENTS + 1) * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
    const material = new THREE.LineDashedMaterial({
      color: BONE,
      linewidth: 1.4,
      dashSize: 3,
      gapSize: 18,
      transparent: true,
      opacity: 0,
    });
    const line = new THREE.Line(geometry, material);
    line.frustumCulled = false;
    const markerMaterial = new THREE.MeshBasicMaterial({
      color: laneIndex === 1 ? ORANGE : BONE,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0,
    });
    const marker = new THREE.Mesh(markerGeometries[laneIndex], markerMaterial);
    composition.add(line, marker);
    return { positions, geometry, material, line, marker, markerMaterial };
  });

  const mergePositions = new Float32Array(12);
  const mergeGeometry = new THREE.BufferGeometry();
  mergeGeometry.setAttribute('position', new THREE.BufferAttribute(mergePositions, 3).setUsage(THREE.DynamicDrawUsage));
  mergeGeometry.setIndex([0, 1, 2, 0, 2, 3]);
  const mergeMaterial = new THREE.MeshBasicMaterial({ color: ORANGE, side: THREE.DoubleSide, transparent: true, opacity: 0 });
  const mergeLine = new THREE.Mesh(mergeGeometry, mergeMaterial);
  const mergeDotGeometry = new THREE.CircleGeometry(6, 18);
  const mergeDotMaterial = new THREE.MeshBasicMaterial({ color: ORANGE, side: THREE.DoubleSide, transparent: true, opacity: 0 });
  const mergeDot = new THREE.Mesh(mergeDotGeometry, mergeDotMaterial);
  composition.add(mergeLine, mergeDot);

  let width = 0;
  let height = 0;

  function resize() {
    const nextWidth = Math.max(1, host.clientWidth);
    const nextHeight = Math.max(1, host.clientHeight);
    if (nextWidth === width && nextHeight === height) return;
    width = nextWidth;
    height = nextHeight;
    renderer.setSize(width, height, false);
    const viewportAspect = width / height;
    const designAspect = WIDTH / HEIGHT;
    const contain = width <= 720;
    if ((viewportAspect > designAspect) === contain) {
      const visibleWidth = HEIGHT * viewportAspect;
      camera.left = (WIDTH - visibleWidth) / 2;
      camera.right = (WIDTH + visibleWidth) / 2;
      camera.top = 0;
      camera.bottom = HEIGHT;
    } else {
      const visibleHeight = WIDTH / viewportAspect;
      camera.left = 0;
      camera.right = WIDTH;
      camera.top = (HEIGHT - visibleHeight) / 2;
      camera.bottom = (HEIGHT + visibleHeight) / 2;
    }
    camera.updateProjectionMatrix();
  }

  return {
    draw(progress, _pointer = { x: 0, y: 0 }, phase = 'story') {
      resize();
      const p = phase === 'intro' ? 0.08 : phase === 'outro' ? 0.95 : clamp(progress ?? 0);
      const reveal = smooth(p / 0.2);
      const merge = smooth((p - 0.68) / 0.24);
      const gateOpacity = smooth((p - 0.5) / 0.22);
      const compact = phase !== 'story';
      const lineColor = compact ? INK : BONE;

      composition.scale.setScalar(compact ? 0.43 : 1);
      composition.position.set(
        compact ? camera.right - WIDTH * 0.43 - (camera.right - camera.left) * 0.025 : 0,
        compact ? camera.top + (camera.bottom - camera.top) * 0.04 : 0,
        0,
      );
      composition.rotation.set(0, 0, 0);

      guideMaterial.color.setHex(lineColor);
      gateMaterial.color.setHex(lineColor);
      outerRing.material.color.setHex(lineColor);
      guideMaterial.opacity = 0.06;
      gateMaterial.opacity = gateOpacity * 0.16;
      outerRing.material.opacity = gateOpacity * 0.18;
      innerRing.material.opacity = gateOpacity * 0.72;

      lanes.forEach((lane, laneIndex) => {
        lane.material.color.setHex(lineColor);
        if (laneIndex !== 1) lane.markerMaterial.color.setHex(lineColor);
        updateLane(lane.positions, laneIndex, p);
        lane.geometry.attributes.position.needsUpdate = true;
        lane.line.computeLineDistances();
        const distances = lane.geometry.attributes.lineDistance;
        const dashOffset = -(p * 191 * 2.2) - laneIndex * 9;
        for (let index = 0; index < distances.count; index += 1) distances.setX(index, distances.getX(index) + dashOffset);
        distances.needsUpdate = true;
        lane.material.opacity = (0.18 + reveal * 0.36) * (1 - merge * 0.78);

        const travelerPhase = clamp((p - laneIndex * 0.035) / 0.78);
        const travelerX = mix(90, 948, travelerPhase);
        pointOnLine(lane.positions, pathAmountAtX(lane.positions, travelerX), lane.marker.position);
        lane.markerMaterial.opacity = reveal * (1 - merge);
      });

      const mergedX = mix(940, 1200, merge);
      mergePositions.set([
        936, 358.9, 0,
        mergedX, 358.9, 0,
        mergedX, 361.1, 0,
        936, 361.1, 0,
      ]);
      mergeGeometry.attributes.position.needsUpdate = true;
      mergeMaterial.opacity = merge;
      mergeDotMaterial.opacity = merge;
      mergeDot.position.set(mergedX, 360, 0);

      renderer.render(scene, camera);
    },

    dispose() {
      lanes.forEach(({ geometry, material, markerMaterial }) => {
        geometry.dispose();
        material.dispose();
        markerMaterial.dispose();
      });
      markerGeometries.forEach(geometry => geometry.dispose());
      [guide.geometry, gate.geometry, outerRing.geometry, innerRing.geometry, mergeGeometry, mergeDotGeometry].forEach(geometry => geometry.dispose());
      [guideMaterial, gateMaterial, outerRing.material, innerRing.material, mergeMaterial, mergeDotMaterial].forEach(material => material.dispose());
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
