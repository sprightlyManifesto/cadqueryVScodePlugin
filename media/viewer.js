// CadQuery Viewer webview: three.js scene, object tree, hover inspection.
import * as THREE from 'three';
import { TrackballControls } from 'three/addons/controls/TrackballControls.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

const PALETTE = ['#e8b024', '#4f9de0', '#5cb85c', '#e0675b', '#a07fd6', '#2bb5a8', '#d68fb8', '#9aa84b', '#c9894f', '#6c8ebf'];
const HOVER_COLOR = 0x00b7ff;
const PIN_COLOR = 0xff3d9a;
const EDGE_COLOR = 0x1c1c1c;
const KIND_LABEL = { faces: 'Face', edges: 'Edge', vertices: 'Vertex' };

// ------------------------------------------------------------------ UI state
const saved = vscode.getState() || {};
const ui = {
  sort: saved.sort || 'visible',
  overrides: saved.overrides || {}, // { [file]: { [nodeKey]: boolean } }
  expanded: saved.expanded || {}, // { [nodeKey]: boolean }
  sidebarWidth: saved.sidebarWidth || 260,
  edges: saved.edges !== false,
  axes: !!saved.axes,
  tab: saved.tab || 'view',
};
const persist = () => vscode.setState(ui);

const model = {
  file: null,
  roots: [], // root nodes (one per object)
  nodes: new Map(), // id -> node
  sphere: new THREE.Sphere(new THREE.Vector3(), 1),
  hasGeometry: false,
};
let hostState = {};

// ---------------------------------------------------------------- three.js
const viewport = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio || 1);
renderer.domElement.tabIndex = 0;
viewport.prepend(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000);
camera.up.set(0, 0, 1);
camera.position.set(1, -1, 1);
scene.add(camera);
let viewHeight = 100;

scene.add(new THREE.AmbientLight(0xffffff, 0.9));
const headlight = new THREE.DirectionalLight(0xffffff, 2.0);
const headTarget = new THREE.Object3D();
headTarget.position.set(0, 0, -1);
headlight.position.set(0.35, 0.6, 0);
camera.add(headlight, headTarget);
headlight.target = headTarget;

// Trackball: free rotation about any axis (no pole lock at +/-Z).
const controls = new TrackballControls(camera, renderer.domElement);
controls.rotateSpeed = 3.0;
controls.zoomSpeed = 1.6;
controls.panSpeed = 0.8;
controls.staticMoving = true; // no inertia
controls.keys = []; // don't hijack A/S/D
controls.addEventListener('change', requestRender);
(function tick() {
  controls.update(); // emits 'change' only when the camera actually moved
  requestAnimationFrame(tick);
})();

const modelRoot = new THREE.Group();
const hoverGroup = new THREE.Group();
const pinGroup = new THREE.Group();
scene.add(modelRoot, pinGroup, hoverGroup);
let axes = null;

// ------------------------------------------------- orientation axis gizmo
// A small RGB triad in the bottom-left corner that follows the camera rotation.
// Clicking an axis label looks along that axis.
const gizmo = (() => {
  const SIZE = 130; // CSS pixels
  const MARGIN = 6;
  const gScene = new THREE.Scene();
  const gCamera = new THREE.OrthographicCamera(-1.7, 1.7, 1.7, -1.7, 0.1, 10);
  const labels = [];
  const axesDef = [
    ['X', new THREE.Vector3(1, 0, 0), '#e5484d'],
    ['Y', new THREE.Vector3(0, 1, 0), '#46a758'],
    ['Z', new THREE.Vector3(0, 0, 1), '#3e8ef7'],
  ];
  const up = new THREE.Vector3(0, 1, 0);
  for (const [name, dir, color] of axesDef) {
    const mat = new THREE.MeshBasicMaterial({ color, depthTest: false });
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.8, 12), mat);
    shaft.position.copy(dir).multiplyScalar(0.4);
    shaft.quaternion.setFromUnitVectors(up, dir);
    const head = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.22, 16), mat);
    head.position.copy(dir).multiplyScalar(0.9);
    head.quaternion.setFromUnitVectors(up, dir);
    // negative direction: faint stub
    const negMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.35, depthTest: false });
    const neg = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.45, 8), negMat);
    neg.position.copy(dir).multiplyScalar(-0.225);
    neg.quaternion.setFromUnitVectors(up, dir);
    gScene.add(shaft, head, neg);

    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    g.beginPath();
    g.arc(32, 32, 28, 0, Math.PI * 2);
    g.fillStyle = color;
    g.fill();
    g.fillStyle = '#fff';
    g.font = 'bold 36px sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(name, 32, 34);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false }));
    sprite.position.copy(dir).multiplyScalar(1.25);
    sprite.scale.setScalar(0.5);
    sprite.userData.dir = dir.clone();
    sprite.renderOrder = 2;
    labels.push(sprite);
    gScene.add(sprite);
  }
  const ray = new THREE.Raycaster();

  function rect() {
    const h = viewport.clientHeight;
    return { x: MARGIN, y: MARGIN, size: SIZE, top: h - MARGIN - SIZE };
  }
  return {
    render() {
      gCamera.position.set(0, 0, 3).applyQuaternion(camera.quaternion);
      gCamera.quaternion.copy(camera.quaternion);
      const r = rect();
      const w = viewport.clientWidth;
      const h = viewport.clientHeight;
      renderer.autoClear = false;
      renderer.setScissorTest(true);
      renderer.setScissor(r.x, r.y, r.size, r.size);
      renderer.setViewport(r.x, r.y, r.size, r.size);
      renderer.clearDepth();
      renderer.render(gScene, gCamera);
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, w, h);
      renderer.autoClear = true;
    },
    /** True if the client point lies inside the gizmo square. */
    contains(clientX, clientY) {
      const vr = viewport.getBoundingClientRect();
      const r = rect();
      const x = clientX - vr.left;
      const y = clientY - vr.top;
      return x >= r.x && x <= r.x + r.size && y >= r.top && y <= r.top + r.size;
    },
    /** View direction of the axis label under the point, or null. */
    hit(clientX, clientY) {
      if (!this.contains(clientX, clientY)) return null;
      const vr = viewport.getBoundingClientRect();
      const r = rect();
      const nx = ((clientX - vr.left - r.x) / r.size) * 2 - 1;
      const ny = -((clientY - vr.top - r.top) / r.size) * 2 + 1;
      ray.setFromCamera(new THREE.Vector2(nx, ny), gCamera);
      const h = ray.intersectObjects(labels, false)[0];
      return h ? h.object.userData.dir : null;
    },
  };
})();

const edgeMaterial = new THREE.LineBasicMaterial({ color: EDGE_COLOR });
const pickPointsMaterial = new THREE.PointsMaterial({ size: 1, visible: false });
const dotTexture = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.beginPath();
  g.arc(32, 32, 26, 0, Math.PI * 2);
  g.fillStyle = '#fff';
  g.fill();
  g.lineWidth = 6;
  g.strokeStyle = '#000';
  g.stroke();
  return new THREE.CanvasTexture(c);
})();

let renderPending = false;
function requestRender() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(render);
}
function render() {
  renderPending = false;
  // Keep the whole model inside the clipping range wherever the camera is.
  const d = camera.position.distanceTo(model.sphere.center);
  const r = Math.max(model.sphere.radius, 1e-3) * 2.5;
  camera.near = d - r;
  camera.far = d + r;
  camera.updateProjectionMatrix();
  renderer.render(scene, camera);
  gizmo.render();
}

function resize() {
  const w = Math.max(1, viewport.clientWidth);
  const h = Math.max(1, viewport.clientHeight);
  renderer.setSize(w, h, false);
  const aspect = w / h;
  camera.left = (-viewHeight * aspect) / 2;
  camera.right = (viewHeight * aspect) / 2;
  camera.top = viewHeight / 2;
  camera.bottom = -viewHeight / 2;
  camera.updateProjectionMatrix();
  controls.handleResize();
  for (const g of [hoverGroup, pinGroup]) {
    g.traverse((o) => o.material && o.material.resolution && o.material.resolution.set(w, h));
  }
  requestRender();
}
new ResizeObserver(resize).observe(viewport);

function applyTheme() {
  const bg = getComputedStyle(document.body).backgroundColor || '#1e1e1e';
  try {
    scene.background = new THREE.Color().setStyle(bg.replace(/rgba\(([^,]+),([^,]+),([^,]+),[^)]+\)/, 'rgb($1,$2,$3)'));
  } catch {
    scene.background = new THREE.Color(0x1e1e1e);
  }
  requestRender();
}
new MutationObserver(applyTheme).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
applyTheme();

// ---------------------------------------------------------------- camera
const VIEWS = {
  iso: new THREE.Vector3(1, -1, 0.8),
  top: new THREE.Vector3(0, -1e-4, 1),
  front: new THREE.Vector3(0, -1, 0),
  right: new THREE.Vector3(1, 0, 0),
};

function visibleBox(onlyVisible = true) {
  const box = new THREE.Box3();
  for (const n of model.nodes.values()) {
    if (n.bbox && !n.bbox.isEmpty() && (!onlyVisible || effectiveVisible(n))) box.union(n.bbox);
  }
  return box;
}

function fit(dir) {
  let box = visibleBox(true);
  if (box.isEmpty()) box = visibleBox(false);
  if (box.isEmpty()) box.set(new THREE.Vector3(-10, -10, -10), new THREE.Vector3(10, 10, 10));
  const center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 1e-3);
  const d = (dir ? dir.clone() : camera.position.clone().sub(controls.target)).normalize();
  if (!isFinite(d.x) || d.lengthSq() === 0) d.copy(VIEWS.iso).normalize();
  controls.target.copy(center);
  // Standard views are Z-up again; a plain "Fit" keeps the current roll.
  if (dir) camera.up.set(0, 0, 1);
  camera.position.copy(center).addScaledVector(d, radius * 4);
  camera.lookAt(center);
  camera.zoom = 1;
  viewHeight = radius * 2.3;
  resize();
  controls.update();
  requestRender();
}

function worldPerPixel() {
  return (camera.top - camera.bottom) / camera.zoom / Math.max(1, viewport.clientHeight);
}

// ----------------------------------------------------------------- scene
function decode(b64, Type) {
  if (!b64) return new Type(0);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Type(bytes.buffer);
}

function toColor(c, fallback) {
  if (Array.isArray(c)) return new THREE.Color(c[0], c[1], c[2]);
  return new THREE.Color(fallback);
}

function disposeGroup(g) {
  g.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material && o.material !== edgeMaterial && o.material !== pickPointsMaterial) o.material.dispose();
  });
  g.clear();
}

function buildNode(data, obj, parent, inherited) {
  const group = new THREE.Group();
  const key = parent ? `${parent.key}/${data.name}` : data.name;
  const node = {
    id: data.id,
    name: data.name,
    kind: data.kind,
    error: data.error,
    key,
    obj,
    parent,
    children: [],
    group,
    color: data.color ? toColor(data.color) : inherited.color,
    alpha: data.alpha != null ? data.alpha : inherited.alpha,
    bbox: null,
    pending: !!data.pending,
  };
  const overrides = ui.overrides[model.file] || {};
  const dflt = parent ? true : !!obj.shown;
  node.defaultVisible = dflt;
  node.visible = key in overrides ? overrides[key] : dflt;
  group.visible = node.visible;
  group.userData.node = node;
  if (data.mesh) buildMesh(node, data.mesh);
  for (const c of data.children || []) {
    const child = buildNode(c, obj, node, { color: node.color, alpha: node.alpha });
    node.children.push(child);
    group.add(child.group);
  }
  model.nodes.set(node.id, node);
  return node;
}

function buildMesh(node, m) {
  const bbox = new THREE.Box3();
  const pos = decode(m.pos, Float32Array);
  const idx = decode(m.idx, Uint32Array);
  const fr = decode(m.franges, Uint32Array);
  node.mesh = { pos, idx, fr };
  const alpha = node.alpha == null ? 1 : node.alpha;

  if (idx.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    if (m.nrm) g.setAttribute('normal', new THREE.BufferAttribute(decode(m.nrm, Float32Array), 3));
    else g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    bbox.union(g.boundingBox);
    const mat = new THREE.MeshStandardMaterial({
      color: node.color,
      roughness: 0.6,
      metalness: 0.05,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      transparent: alpha < 1,
      opacity: alpha,
      depthWrite: alpha >= 1,
    });
    const mesh = new THREE.Mesh(g, mat);
    mesh.userData.node = node;
    const triFace = new Uint32Array(idx.length / 3);
    for (let f = 0; f < fr.length / 2; f++) triFace.fill(f, fr[2 * f] / 3, (fr[2 * f] + fr[2 * f + 1]) / 3);
    node.triFace = triFace;
    node.faceMesh = mesh;
    node.group.add(mesh);
  }

  const epos = decode(m.epos, Float32Array);
  const ecount = decode(m.ecount, Uint32Array);
  const edgeStart = new Uint32Array(ecount.length + 1);
  let nseg = 0;
  for (let e = 0, p = 0; e < ecount.length; e++) {
    edgeStart[e] = p;
    p += ecount[e];
    edgeStart[e + 1] = p;
    if (ecount[e] > 1) nseg += ecount[e] - 1;
  }
  node.epos = epos;
  node.edgeStart = edgeStart;
  if (nseg) {
    const seg = new Float32Array(nseg * 6);
    const segEdge = new Uint32Array(nseg);
    let s = 0;
    for (let e = 0; e < ecount.length; e++) {
      for (let k = edgeStart[e]; k < edgeStart[e + 1] - 1; k++, s++) {
        seg.set(epos.subarray(k * 3, k * 3 + 6), s * 6);
        segEdge[s] = e;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(seg, 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    bbox.union(g.boundingBox);
    // Wire-only objects (sketches, wires) draw their edges in the object colour.
    const mat = node.faceMesh ? edgeMaterial : new THREE.LineBasicMaterial({ color: node.color });
    const lines = new THREE.LineSegments(g, mat);
    lines.userData.node = node;
    lines.userData.segEdge = segEdge;
    lines.visible = ui.edges || !node.faceMesh;
    node.edgeLines = lines;
    node.group.add(lines);
  }

  const vpos = decode(m.vpos, Float32Array);
  node.vpos = vpos;
  if (vpos.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(vpos, 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    bbox.union(g.boundingBox);
    const pts = new THREE.Points(g, pickPointsMaterial);
    pts.userData.node = node;
    node.points = pts;
    node.group.add(pts);
  }
  node.bbox = bbox;
}

function recomputeBounds() {
  const all = visibleBox(false);
  model.hasGeometry = !all.isEmpty();
  if (model.hasGeometry) all.getBoundingSphere(model.sphere);
  else model.sphere.set(new THREE.Vector3(), 10);
  updateAxes();
}

// Objects that start hidden are tessellated only when first shown.
const meshWaiters = new Map();
let meshSeq = 0;
function loadPendingMeshes() {
  for (const root of model.roots) {
    if (root.loading || !effectiveVisible(root)) continue;
    const pending = [];
    root.group.traverse((o) => o.userData.node && o.userData.node.pending && o.userData.node.group === o && pending.push(o.userData.node));
    if (!pending.length) continue;
    root.loading = true;
    const reqId = ++meshSeq;
    const generation = model.generation;
    setStatus(`Tessellating ${root.name}…`, 'running');
    meshWaiters.set(reqId, (res) => {
      root.loading = false;
      if (generation !== model.generation) return;
      if (!res.ok) {
        setStatus(`Could not tessellate ${root.name}: ${res.error}`, 'err');
        return;
      }
      for (const [id, m] of Object.entries(res.meshes)) {
        const n = model.nodes.get(id);
        if (n && n.pending) {
          n.pending = false;
          buildMesh(n, m);
        }
      }
      for (const n of pending) n.pending = false;
      recomputeBounds();
      pickDirty = true;
      setStatus(model.statusText, model.statusClass);
      requestRender();
    });
    vscode.postMessage({ type: 'mesh', reqId, objId: root.id });
  }
}

function onScene(msg) {
  const fileChanged = msg.file !== model.file;
  const hadGeometry = model.hasGeometry;
  unpin();
  setHover(null);
  infoCache.clear();
  disposeGroup(modelRoot);
  model.nodes.clear();
  model.file = msg.file;
  model.generation = (model.generation || 0) + 1;
  model.roots = (msg.objects || []).map((obj, i) => {
    const color = obj.root.color ? toColor(obj.root.color) : new THREE.Color(PALETTE[i % PALETTE.length]);
    const n = buildNode(obj.root, obj, null, { color, alpha: null });
    n.order = obj.order;
    n.line = obj.line;
    modelRoot.add(n.group);
    return n;
  });
  recomputeBounds();
  pickDirty = true;
  if (fileChanged || !hadGeometry) fit(VIEWS.iso);
  renderTree();
  showError(msg.error);
  const n = model.roots.length;
  let status = `${basename(msg.file)} · ${n} object${n === 1 ? '' : 's'}`;
  if (msg.elapsed) status += ` · ${msg.elapsed.toFixed(2)} s`;
  if (msg.autoShown) status += ' · no show_object(): showing all';
  if (msg.fromConsole) status += ' · updated from console';
  model.statusText = status;
  model.statusClass = msg.error ? 'err' : '';
  setStatus(status, model.statusClass);
  loadPendingMeshes();
  requestRender();
}

function updateAxes() {
  if (axes) {
    scene.remove(axes);
    axes.geometry.dispose();
    axes.material.dispose();
  }
  axes = new THREE.AxesHelper(Math.max(model.sphere.radius * 0.6, 1));
  axes.material.depthTest = false;
  axes.renderOrder = 5;
  axes.visible = ui.axes;
  scene.add(axes);
}

// -------------------------------------------------------------- visibility
function effectiveVisible(n) {
  for (let x = n; x; x = x.parent) if (!x.visible) return false;
  return true;
}

function setVisible(node, v, record = true) {
  node.visible = v;
  node.group.visible = v;
  if (record) {
    const o = (ui.overrides[model.file] = ui.overrides[model.file] || {});
    if (v === node.defaultVisible) delete o[node.key];
    else o[node.key] = v;
  }
}

function visibilityChanged() {
  pickDirty = true;
  loadPendingMeshes();
  persist();
  renderTree();
  if (hover && !effectiveVisible(hover.node)) setHover(null);
  if (pinned && !effectiveVisible(pinned.node)) unpin();
  requestRender();
}

function rootOf(n) {
  while (n.parent) n = n.parent;
  return n;
}

function isolate(node) {
  const root = rootOf(node);
  for (const r of model.roots) setVisible(r, r === root);
  for (let a = node; a.parent; a = a.parent) {
    for (const s of a.parent.children) setVisible(s, s === a);
  }
  setVisible(node, true);
  visibilityChanged();
}

function setAll(v) {
  for (const r of model.roots) setVisible(r, v);
  visibilityChanged();
}

function resetVisibility() {
  delete ui.overrides[model.file];
  for (const n of model.nodes.values()) setVisible(n, n.defaultVisible, false);
  visibilityChanged();
}

// ------------------------------------------------------------------- tree
function sortedRoots() {
  const roots = model.roots.slice();
  if (ui.sort === 'visible') roots.sort((a, b) => (b.visible ? 1 : 0) - (a.visible ? 1 : 0) || a.order - b.order);
  else roots.sort((a, b) => a.order - b.order);
  return roots;
}

function renderTree() {
  const tree = $('tree');
  const scroll = tree.scrollTop;
  tree.textContent = '';
  for (const r of sortedRoots()) tree.appendChild(renderNode(r, 0));
  $('empty').hidden = model.roots.length > 0;
  tree.scrollTop = scroll;
}

function renderNode(node, depth) {
  const li = document.createElement('li');
  li.setAttribute('role', 'treeitem');
  const row = document.createElement('div');
  row.className = 'row';
  if (!effectiveVisible(node)) row.classList.add('hidden-obj');
  if (node.error) row.classList.add('err');
  row.style.paddingLeft = `${4 + depth * 14}px`;

  const hasKids = node.children.length > 0;
  const expanded = hasKids && (ui.expanded[node.key] !== undefined ? ui.expanded[node.key] : depth < 2);
  const tw = document.createElement('span');
  tw.className = 'twisty' + (hasKids ? '' : ' leaf');
  tw.textContent = hasKids ? (expanded ? '▾' : '▸') : '';
  if (hasKids) {
    li.setAttribute('aria-expanded', String(expanded));
    tw.addEventListener('click', () => {
      ui.expanded[node.key] = !expanded;
      persist();
      renderTree();
    });
  }

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = node.visible;
  cb.title = node.visible ? 'Hide' : 'Show';
  cb.addEventListener('change', () => {
    setVisible(node, cb.checked);
    visibilityChanged();
  });

  const sw = document.createElement('span');
  sw.className = 'swatch';
  sw.style.background = node.mesh || !hasKids ? `#${node.color.getHexString()}` : 'transparent';
  if (!node.mesh && hasKids) sw.style.borderStyle = 'dashed';

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = node.name;
  name.title = node.error ? `${node.name}: ${node.error}` : node.name;

  row.append(tw, cb, sw, name);

  if (!node.parent) {
    if (node.obj.shown) {
      const b = document.createElement('span');
      b.className = 'badge shown';
      b.textContent = node.obj.debug ? 'debug' : 'shown';
      b.title = 'Passed to show_object()';
      row.append(b);
    }
    const kind = document.createElement('span');
    kind.className = 'badge';
    kind.textContent = node.obj.kind;
    row.append(kind);
    if (node.line && !/\.(step|stp)$/i.test(model.file || '')) {
      const ln = document.createElement('span');
      ln.className = 'line-link';
      ln.textContent = `L${node.line}`;
      ln.title = 'Go to source line';
      ln.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'reveal', file: model.file, line: node.line });
      });
      row.append(ln);
    }
  } else if (node.kind && node.kind !== 'Part') {
    const kind = document.createElement('span');
    kind.className = 'badge';
    kind.textContent = node.kind;
    row.append(kind);
  }

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showNodeMenu(e.clientX, e.clientY, node);
  });
  row.addEventListener('mouseenter', () => tintNode(node, true));
  row.addEventListener('mouseleave', () => tintNode(node, false));
  row.addEventListener('dblclick', (e) => {
    if (e.target === cb || e.target === tw) return;
    isolate(node);
  });
  row.title = 'Double-click to isolate · right-click to open in a slicer or CAM program';
  li.appendChild(row);

  if (expanded) {
    const ul = document.createElement('ul');
    ul.setAttribute('role', 'group');
    for (const c of node.children) ul.appendChild(renderNode(c, depth + 1));
    li.appendChild(ul);
  }
  return li;
}

function tintNode(node, on) {
  node.group.traverse((o) => {
    if (o.isMesh && o.material && o.material.emissive) {
      o.material.emissive.setHex(on ? HOVER_COLOR : 0x000000);
      o.material.emissiveIntensity = on ? 0.35 : 1;
    }
  });
  requestRender();
}

// ---------------------------------------------------------------- picking
const raycaster = new THREE.Raycaster();
let pickDirty = true;
let pickLists = { faces: [], edges: [], points: [] };

function pickables() {
  if (!pickDirty) return pickLists;
  pickLists = { faces: [], edges: [], points: [] };
  for (const n of model.nodes.values()) {
    if (!effectiveVisible(n)) continue;
    if (n.faceMesh) pickLists.faces.push(n.faceMesh);
    if (n.edgeLines) pickLists.edges.push(n.edgeLines);
    if (n.points) pickLists.points.push(n.points);
  }
  pickDirty = false;
  return pickLists;
}

function pick(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  camera.updateMatrixWorld();
  raycaster.setFromCamera(ndc, camera);
  const wpp = worldPerPixel();
  raycaster.params.Line.threshold = 6 * wpp;
  raycaster.params.Points.threshold = 7 * wpp;
  const P = pickables();

  const faceHit = raycaster.intersectObjects(P.faces, false)[0];
  const limit = faceHit ? faceHit.distance + 4 * wpp : Infinity;

  let best = null;
  for (const h of raycaster.intersectObjects(P.points, false)) {
    if (h.distance > limit + 4 * wpp) continue;
    if (!best || h.distanceToRay < best.d) best = { d: h.distanceToRay, node: h.object.userData.node, kind: 'vertices', index: h.index };
  }
  if (best) return best;
  for (const h of raycaster.intersectObjects(P.edges, false)) {
    if (h.distance > limit) continue;
    const d = raycaster.ray.distanceToPoint(h.point);
    if (!best || d < best.d) {
      best = { d, node: h.object.userData.node, kind: 'edges', index: h.object.userData.segEdge[h.index / 2] };
    }
  }
  if (best) return best;
  if (faceHit) {
    const node = faceHit.object.userData.node;
    return { node, kind: 'faces', index: node.triFace[faceHit.faceIndex] };
  }
  return null;
}

const sameTarget = (a, b) => (!a && !b) || (a && b && a.node === b.node && a.kind === b.kind && a.index === b.index);

// ------------------------------------------------------------ highlighting
function buildHighlight(group, t, color) {
  disposeGroup(group);
  if (!t) return;
  const n = t.node;
  if (t.kind === 'faces') {
    const { pos, idx, fr } = n.mesh;
    const s = fr[2 * t.index];
    const c = fr[2 * t.index + 1];
    const arr = new Float32Array(c * 3);
    for (let k = 0; k < c; k++) arr.set(pos.subarray(idx[s + k] * 3, idx[s + k] * 3 + 3), k * 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    const m = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.6,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    group.add(new THREE.Mesh(g, m));
  } else if (t.kind === 'edges') {
    const a = n.edgeStart[t.index];
    const b = n.edgeStart[t.index + 1];
    if (b - a < 2) return;
    const seg = new Float32Array((b - a - 1) * 6);
    for (let k = a, s = 0; k < b - 1; k++, s++) seg.set(n.epos.subarray(k * 3, k * 3 + 6), s * 6);
    const g = new LineSegmentsGeometry();
    g.setPositions(seg);
    const m = new LineMaterial({ color, linewidth: 4, depthTest: false });
    m.resolution.set(viewport.clientWidth, viewport.clientHeight);
    const line = new LineSegments2(g, m);
    line.renderOrder = 10;
    group.add(line);
  } else {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(n.vpos.slice(t.index * 3, t.index * 3 + 3), 3));
    const m = new THREE.PointsMaterial({ color, size: 13, sizeAttenuation: false, map: dotTexture, alphaTest: 0.5, depthTest: false, transparent: true });
    const p = new THREE.Points(g, m);
    p.renderOrder = 11;
    group.add(p);
  }
}

let hover = null;
let pinned = null;
let lastPointer = { x: 0, y: 0 };

function setHover(t) {
  if (sameTarget(t, hover)) return;
  hover = t;
  buildHighlight(hoverGroup, t && !sameTarget(t, pinned) ? t : null, HOVER_COLOR);
  renderer.domElement.style.cursor = t ? 'pointer' : '';
  if (!pinned) showTooltip(t);
  requestRender();
}

function pin(t) {
  pinned = t;
  buildHighlight(pinGroup, t, PIN_COLOR);
  buildHighlight(hoverGroup, null);
  showTooltip(t, true);
  requestRender();
}

function unpin() {
  if (!pinned) return;
  pinned = null;
  buildHighlight(pinGroup, null);
  tooltip.classList.remove('pinned');
  showTooltip(hover);
  requestRender();
}

// ----------------------------------------------------------------- tooltip
const tooltip = $('tooltip');
const infoCache = new Map();
const infoWaiters = new Map();
let infoSeq = 0;
let infoTimer = 0;

function infoKey(t) {
  return `${t.node.id}|${t.kind}|${t.index}`;
}

function fetchInfo(t) {
  const key = infoKey(t);
  if (infoCache.has(key)) return Promise.resolve(infoCache.get(key));
  return new Promise((resolve) => {
    const reqId = ++infoSeq;
    infoWaiters.set(reqId, (res) => {
      if (res.ok) infoCache.set(key, res);
      resolve(res);
    });
    vscode.postMessage({ type: 'info', reqId, objId: t.node.id, kind: t.kind, index: t.index });
  });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function nodePath(n) {
  const parts = [];
  for (let x = n; x; x = x.parent) parts.unshift(x.name);
  return parts.join(' › ');
}

function showTooltip(t, isPinned = false) {
  clearTimeout(infoTimer);
  if (!t) {
    tooltip.hidden = true;
    tooltip.classList.remove('pinned');
    return;
  }
  tooltip.classList.toggle('pinned', isPinned);
  const key = infoKey(t);
  const cached = infoCache.get(key);
  fillTooltip(t, cached, isPinned);
  tooltip.hidden = false;
  placeTooltip();
  if (!cached) {
    infoTimer = setTimeout(() => {
      fetchInfo(t).then((res) => {
        const current = pinned || hover;
        if (sameTarget(current, t)) {
          fillTooltip(t, res, !!pinned);
          placeTooltip();
        }
      });
    }, isPinned ? 0 : 70);
  }
}

function fillTooltip(t, res, isPinned) {
  const info = res && res.ok ? res.info : null;
  let html = `<div class="tt-head"><span class="tt-kind">${KIND_LABEL[t.kind]} ${t.index}</span>`;
  if (info) html += `<span class="tt-type">${esc(info.type)}</span>`;
  html += `</div><div class="tt-obj">${esc(nodePath(t.node))}</div>`;
  if (!res) {
    html += '<div class="tt-loading">Querying geometry…</div>';
  } else if (!res.ok) {
    html += `<div class="tt-loading">${esc(res.error)}</div>`;
  } else {
    html += '<table class="tt-props">';
    for (const [k, v] of info.props) html += `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`;
    html += '</table>';
    html += selRow('sel', info.call);
    if (info.expr) html += selRow('expr', info.expr);
  }
  html += `<div class="tt-hint">${isPinned ? 'Pinned · Ctrl+C copies the expression · Esc releases' : 'Click to pin · Ctrl+C copies the expression · right-click for visibility'}</div>`;
  tooltip.innerHTML = html;
}

function selRow(label, text) {
  const what = label === 'expr' ? 'expression' : 'selector';
  return `<div class="tt-sel"><span class="lbl">${label}</span><code title="Click to copy the full ${what}">${esc(text)}</code><button data-copy="${esc(text)}" data-label="${what}">Copy</button></div>`;
}

function copyText(text, label) {
  if (text) vscode.postMessage({ type: 'copy', text, label });
}

tooltip.addEventListener('click', (e) => {
  const row = e.target.closest('.tt-sel');
  if (!row) return;
  // Clicking the Copy button or the code itself copies the complete text.
  if (e.target.closest('button[data-copy]') || (e.target.closest('code') && !String(window.getSelection()).length)) {
    const b = row.querySelector('button[data-copy]');
    copyText(b.dataset.copy, b.dataset.label);
    b.textContent = 'Copied ✓';
    setTimeout(() => (b.textContent = 'Copy'), 1200);
  }
});

/** Full text for Ctrl+C: the whole expression when there is one, else the selector call. */
function copyCurrent() {
  const t = pinned || hover;
  if (!t) return false;
  const res = infoCache.get(infoKey(t));
  if (!res || !res.ok) return false;
  copyText(res.info.expr || res.info.call, res.info.expr ? 'expression' : 'selector');
  return true;
}

let pinAnchor = { x: 0, y: 0 };
function placeTooltip() {
  if (tooltip.hidden) return;
  const p = pinned ? pinAnchor : lastPointer;
  const vr = viewport.getBoundingClientRect();
  let x = p.x - vr.left + 18;
  let y = p.y - vr.top + 18;
  const w = tooltip.offsetWidth;
  const h = tooltip.offsetHeight;
  if (x + w > vr.width - 4) x = Math.max(4, p.x - vr.left - w - 14);
  if (y + h > vr.height - 4) y = Math.max(4, p.y - vr.top - h - 14);
  tooltip.style.left = `${x}px`;
  tooltip.style.top = `${y}px`;
}

// ----------------------------------------------------------- pointer input
const canvas = renderer.domElement;
let down = null;
let moveQueued = false;

canvas.addEventListener('pointerdown', (e) => {
  down = { x: e.clientX, y: e.clientY, button: e.button };
  hideMenu();
});
canvas.addEventListener('pointermove', (e) => {
  lastPointer = { x: e.clientX, y: e.clientY };
  if (e.buttons) {
    // Orbiting/panning: no hover picking, hide transient tooltip.
    if (!pinned) tooltip.hidden = true;
    return;
  }
  if (moveQueued) return;
  moveQueued = true;
  requestAnimationFrame(() => {
    moveQueued = false;
    if (gizmo.contains(lastPointer.x, lastPointer.y)) {
      setHover(null);
      canvas.style.cursor = gizmo.hit(lastPointer.x, lastPointer.y) ? 'pointer' : '';
      return;
    }
    setHover(pick(lastPointer.x, lastPointer.y));
    if (!pinned) placeTooltip();
  });
});
canvas.addEventListener('pointerleave', () => {
  setHover(null);
});
canvas.addEventListener('pointerup', (e) => {
  if (!down || e.button !== 0) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
  down = null;
  if (moved) return;
  const axisDir = gizmo.hit(e.clientX, e.clientY);
  if (axisDir) {
    // Looking straight down Z needs a tiny offset so the Z-up camera stays well defined.
    fit(axisDir.z === 1 ? VIEWS.top : axisDir);
    return;
  }
  if (gizmo.contains(e.clientX, e.clientY)) return;
  const t = pick(e.clientX, e.clientY);
  if (t && !sameTarget(t, pinned)) {
    pinAnchor = { x: e.clientX, y: e.clientY };
    pin(t);
  } else {
    unpin();
  }
});
canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
  showMenu(e.clientX, e.clientY, pick(e.clientX, e.clientY));
});

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C') && !String(window.getSelection()).length) {
    if (copyCurrent()) e.preventDefault();
    return;
  }
  if (e.key === 'Escape') {
    hideMenu();
    unpin();
  } else if (e.key === 'f' || e.key === 'F') {
    fit();
  } else if ((e.key === 'h' || e.key === 'H') && hover) {
    setVisible(hover.node, false);
    visibilityChanged();
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    vscode.postMessage({ type: 'run' });
  }
});

// -------------------------------------------------------------------- menu
const menu = $('menu');

function showMenu(cx, cy, t) {
  if (!pinned) tooltip.hidden = true;
  const items = [];
  if (t) {
    const n = t.node;
    const root = rootOf(n);
    items.push([`Hide “${n.name}”`, () => (setVisible(n, false), visibilityChanged())]);
    if (root !== n) items.push([`Hide object “${root.name}”`, () => (setVisible(root, false), visibilityChanged())]);
    items.push([`Isolate “${n.name}”`, () => isolate(n)]);
    if (n.parent && n.parent !== root) items.push([`Isolate “${n.parent.name}”`, () => isolate(n.parent)]);
    items.push(...toolItems(n));
    items.push(null);
    items.push(['Copy selector', () => fetchInfo(t).then((r) => r.ok && copyText(r.info.call, 'selector'))]);
    items.push(['Copy expression', () => fetchInfo(t).then((r) => r.ok && copyText(r.info.expr || r.info.call, 'expression'))]);
    items.push(null);
  }
  const anyHidden = [...model.nodes.values()].some((n) => !n.visible);
  if (anyHidden) items.push(['Show all', () => showEverything()]);
  items.push(['Hide all', () => setAll(false)]);
  items.push(['Reset visibility (show_object)', resetVisibility]);
  items.push(null);
  items.push(['Fit view', () => fit()]);
  openMenu(cx, cy, items);
}

/** Right-click menu for a row in the object tree. */
function showNodeMenu(cx, cy, n) {
  if (!pinned) tooltip.hidden = true;
  const items = toolItems(n);
  items.push(null);
  if (effectiveVisible(n)) items.push([`Hide “${n.name}”`, () => (setVisible(n, false), visibilityChanged())]);
  else items.push([`Show “${n.name}”`, () => (setVisible(n, true), visibilityChanged())]);
  items.push([`Isolate “${n.name}”`, () => isolate(n)]);
  if (n.line) items.push(['Go to source line', () => vscode.postMessage({ type: 'reveal', file: model.file, line: n.line })]);
  openMenu(cx, cy, items);
}

/** "Open in Slicer" / "Open in CAM" entries for node `n`. */
function toolItems(n) {
  const tools = hostState.tools || {};
  const ok = !n.error && (n.mesh || n.pending || n.children.length > 0);
  const label = (id, title) => {
    const t = tools[id];
    const prog = t && t.path ? basename(t.path) : 'choose program…';
    return `Open in ${title} (${prog})`;
  };
  const go = (id) => () => vscode.postMessage({ type: 'openInTool', tool: id, objId: n.id, name: n.name });
  return [
    [label('slicer', 'Slicer'), go('slicer'), !ok],
    [label('cam', 'CAM'), go('cam'), !ok],
  ];
}

/** items: [label, action, disabled?] or null for a separator. */
function openMenu(cx, cy, items) {
  menu.textContent = '';
  for (const it of items) {
    const el = document.createElement('div');
    if (!it) {
      el.className = 'msep';
    } else {
      el.className = 'item' + (it[2] ? ' disabled' : '');
      el.textContent = it[0];
      if (it[2]) el.title = 'This object has no geometry to export';
      el.addEventListener('click', () => {
        if (it[2]) return;
        hideMenu();
        it[1]();
      });
    }
    menu.appendChild(el);
  }
  menu.hidden = false;
  const x = Math.min(cx, window.innerWidth - menu.offsetWidth - 4);
  const y = Math.min(cy, window.innerHeight - menu.offsetHeight - 4);
  menu.style.left = `${Math.max(0, x)}px`;
  menu.style.top = `${Math.max(0, y)}px`;
}

function hideMenu() {
  menu.hidden = true;
}
document.addEventListener('pointerdown', (e) => {
  if (!menu.contains(e.target)) hideMenu();
});

function showEverything() {
  for (const n of model.nodes.values()) setVisible(n, true);
  visibilityChanged();
}

// ----------------------------------------------------------------- chrome
function setStatus(text, cls) {
  const s = $('status');
  s.textContent = text || '';
  s.className = `status ${cls || ''}`;
  s.title = text || '';
}

function basename(p) {
  return p ? String(p).split(/[\\/]/).pop() : '';
}

function showError(err) {
  const box = $('error');
  if (!err) {
    box.hidden = true;
    return;
  }
  $('error-title').textContent = `${err.type}: ${err.message}${err.line ? `  (line ${err.line})` : ''}`;
  $('error-trace').textContent = err.traceback || '';
  box.classList.remove('collapsed');
  box.hidden = false;
  box.dataset.file = err.file || '';
  box.dataset.line = err.line || '';
}
$('error-close').addEventListener('click', (e) => {
  e.stopPropagation();
  $('error').hidden = true;
});
$('error-title').addEventListener('click', (e) => {
  e.stopPropagation();
  const box = $('error');
  if (box.dataset.line) vscode.postMessage({ type: 'reveal', file: box.dataset.file, line: Number(box.dataset.line) });
});
document.querySelector('.error-head').addEventListener('click', () => $('error').classList.toggle('collapsed'));

function onState(s) {
  Object.assign(hostState, s);
  if ('runOnSave' in s) $('chk-runonsave').checked = !!s.runOnSave;
  if ('interpreter' in s) {
    $('interp-label').textContent = s.interpreter || 'Select interpreter';
    $('btn-interp').title = `${s.interpreterPath || ''}\n${s.cadquery ? `cadquery ${s.cadquery}` : 'cadquery not installed!'}\nClick to change`;
    $('btn-interp').classList.toggle('warn', !s.cadquery);
  }
  if ('running' in s) {
    $('btn-stop').hidden = !s.running;
    $('btn-run').disabled = !!s.running;
    if (s.running) setStatus(`Running ${s.file || basename(model.file) || ''}…`, 'running');
  }
  if ('tools' in s) renderSettings(s.tools);
  if (s.session === 'stopped' && !hostState.running) setStatus('Python session stopped – Run starts a new one', '');
}

$('btn-run').addEventListener('click', () => vscode.postMessage({ type: 'run' }));
$('btn-stop').addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
$('chk-runonsave').addEventListener('change', (e) => vscode.postMessage({ type: 'setRunOnSave', value: e.target.checked }));
$('btn-interp').addEventListener('click', () => vscode.postMessage({ type: 'selectInterpreter' }));
$('btn-console').addEventListener('click', () => vscode.postMessage({ type: 'showConsole' }));
$('btn-fit').addEventListener('click', () => fit());
for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => fit(VIEWS[b.dataset.view]));
$('btn-showall').addEventListener('click', showEverything);
$('btn-hideall').addEventListener('click', () => setAll(false));
$('btn-reset').addEventListener('click', resetVisibility);

const sortSel = $('sel-sort');
sortSel.value = ui.sort;
sortSel.addEventListener('change', () => {
  ui.sort = sortSel.value;
  persist();
  renderTree();
});

const chkEdges = $('chk-edges');
chkEdges.checked = ui.edges;
chkEdges.addEventListener('change', () => {
  ui.edges = chkEdges.checked;
  persist();
  for (const n of model.nodes.values()) if (n.edgeLines && n.faceMesh) n.edgeLines.visible = ui.edges;
  requestRender();
});
const chkAxes = $('chk-axes');
chkAxes.checked = ui.axes;
chkAxes.addEventListener('change', () => {
  ui.axes = chkAxes.checked;
  persist();
  if (axes) axes.visible = ui.axes;
  requestRender();
});

// sidebar resize
const sidebar = $('sidebar');
sidebar.style.width = `${ui.sidebarWidth}px`;
$('resizer').addEventListener('pointerdown', (e) => {
  const r = $('resizer');
  r.setPointerCapture(e.pointerId);
  r.classList.add('drag');
  const startX = e.clientX;
  const startW = sidebar.offsetWidth;
  const move = (ev) => {
    ui.sidebarWidth = Math.max(150, Math.min(window.innerWidth * 0.6, startW + ev.clientX - startX));
    sidebar.style.width = `${ui.sidebarWidth}px`;
  };
  const up = () => {
    r.classList.remove('drag');
    r.removeEventListener('pointermove', move);
    r.removeEventListener('pointerup', up);
    persist();
  };
  r.addEventListener('pointermove', move);
  r.addEventListener('pointerup', up);
});

// ------------------------------------------------------------- settings tab
function showTab(name) {
  const settings = name === 'settings';
  $('app').classList.toggle('settings-open', settings);
  $('settings').hidden = !settings;
  for (const t of document.querySelectorAll('#tabs .tab')) {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  }
  hideMenu();
  ui.tab = name;
  persist();
  if (!settings) {
    resize();
    requestRender();
  }
}
for (const t of document.querySelectorAll('#tabs .tab')) t.addEventListener('click', () => showTab(t.dataset.tab));

function renderSettings(tools) {
  for (const card of document.querySelectorAll('.card[data-tool]')) {
    const id = card.dataset.tool;
    const t = tools[id] || {};
    const input = card.querySelector('.tool-path');
    if (document.activeElement !== input) input.value = t.path || '';
    card.querySelector('.tool-format').value = t.format || '';
    const st = card.querySelector('.tool-status');
    if (!t.path) {
      st.textContent = 'Not set – you will be asked to choose a program the first time you use it.';
      st.className = 'tool-status';
    } else if (t.exists) {
      st.textContent = '✓ Found';
      st.className = 'tool-status ok';
    } else {
      st.textContent = '✗ File not found';
      st.className = 'tool-status bad';
    }
  }
  const dir = $('export-dir');
  if (document.activeElement !== dir) dir.value = tools.exportDirectory || '';
  dir.placeholder = tools.defaultExportDirectory || '';
}

for (const card of document.querySelectorAll('.card[data-tool]')) {
  const id = card.dataset.tool;
  const set = (key, value) => vscode.postMessage({ type: 'setToolSetting', key: `${id}.${key}`, value });
  card.querySelector('.tool-browse').addEventListener('click', () => vscode.postMessage({ type: 'browseTool', tool: id }));
  card.querySelector('.tool-path').addEventListener('change', (e) => set('path', e.target.value));
  card.querySelector('.tool-format').addEventListener('change', (e) => set('format', e.target.value));
}
$('export-dir').addEventListener('change', (e) => vscode.postMessage({ type: 'setToolSetting', key: 'exportDirectory', value: e.target.value }));

// ----------------------------------------------------------- host messages
window.addEventListener('message', (e) => {
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'scene':
      onScene(msg);
      break;
    case 'state':
      onState(msg);
      break;
    case 'mesh': {
      const w = meshWaiters.get(msg.reqId);
      if (w) {
        meshWaiters.delete(msg.reqId);
        w(msg);
      }
      break;
    }
    case 'info': {
      const w = infoWaiters.get(msg.reqId);
      if (w) {
        infoWaiters.delete(msg.reqId);
        w(msg);
      }
      break;
    }
    default:
      break;
  }
});

if (ui.tab === 'settings') showTab('settings');
resize();
fit(VIEWS.iso);
renderTree();
vscode.postMessage({ type: 'ready' });
