"use strict";

// Temporary browser-side rendering while the pointer is rotating the model.
// Camera axes, true cut paths and displaced planes come from the figure renderer.
function orbitBasis(orientation, horizontal, vertical) {
  const [a, u, v] = orientation;
  const azimuth = horizontal * Math.PI / 180;
  const elevation = vertical * Math.PI / 180;
  const right = [0, 0, 0];
  const forward = [0, 0, 0];
  right[a] = Math.sin(azimuth);
  right[u] = -Math.cos(azimuth);
  forward[a] = Math.cos(azimuth);
  forward[u] = Math.sin(azimuth);
  const down = forward.map((n) => n * Math.sin(elevation));
  const near = forward.map((n) => n * Math.cos(elevation));
  down[v] = -Math.cos(elevation);
  near[v] = Math.sin(elevation);
  return [right, down, near];
}

function orbitMaterials(scene) {
  const selected = new Set(scene.active);
  const opacity = scene.overview ? scene.opacity : Math.max(.08, scene.opacity * .52);
  const neutral = scene.dark ? [172, 189, 191] : [175, 185, 189];
  return scene.colors.map((color, label) => {
    if (selected.has(label)) {
      return [parseInt(color.slice(1, 3), 16), parseInt(color.slice(3, 5), 16),
        parseInt(color.slice(5, 7), 16), 255, 2];
    }
    return [...neutral, Math.round(255 * (1 - (1 - opacity) ** 2.1)), 0];
  });
}

function rasterOrbitSurface(scene, mesh, projected, center, scale, box, image, depth) {
  const width = image.width;
  const height = image.height;
  const pixels = image.data;
  pixels.fill(0);
  depth.fill(-Infinity);
  if (!scene.model) return;

  const vertices = mesh.vertices;
  const indices = mesh.indices;
  const rasterX = width / box.width;
  const rasterY = height / box.height;
  for (let i = 0; i < projected.length; i += 4) {
    projected[i] = (center[0] + projected[i] * scale - box.x) * rasterX;
    projected[i + 1] = (center[1] + projected[i + 1] * scale - box.y) * rasterY;
  }

  for (let index = 0; index < indices.length; index += 3) {
    const first = indices[index];
    const material = scene.materials[vertices[first * 7 + 6]];
    if (!material[3]) continue;
    const a = first * 4, b = indices[index + 1] * 4, c = indices[index + 2] * 4;
    const ax = projected[a], ay = projected[a + 1], az = projected[a + 2];
    const bx = projected[b], by = projected[b + 1], bz = projected[b + 2];
    const cx = projected[c], cy = projected[c + 1], cz = projected[c + 2];
    const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - .5));
    const right = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx) - .5));
    const top = Math.max(0, Math.ceil(Math.min(ay, by, cy) - .5));
    const bottom = Math.min(height - 1, Math.floor(Math.max(ay, by, cy) - .5));
    if (left > right || top > bottom) continue;
    const dx1 = bx - ax, dy1 = by - ay, dx2 = cx - ax, dy2 = cy - ay;
    const det = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(det) < 1e-8) continue;

    const slopeB = dy2 / det;
    const slopeC = -dy1 / det;
    const light = (projected[a + 3] + projected[b + 3] + projected[c + 3]) / 3;
    const brightness = material[4] ? .34 + .78 * light : .55 + .45 * light;
    const red = material[0] * brightness;
    const green = material[1] * brightness;
    const blue = material[2] * brightness;
    for (let y = top; y <= bottom; y += 1) {
      const offsetX = left + .5 - ax;
      const offsetY = y + .5 - ay;
      let wB = (offsetX * dy2 - offsetY * dx2) / det;
      let wC = (offsetY * dx1 - offsetX * dy1) / det;
      let pixel = y * width + left;
      for (let x = left; x <= right; x += 1, pixel += 1, wB += slopeB, wC += slopeC) {
        if (wB < 0 || wC < 0 || wB + wC > 1) continue;
        const z = az + wB * (bz - az) + wC * (cz - az) + material[4];
        if (z <= depth[pixel]) continue;
        depth[pixel] = z;
        const channel = pixel * 4;
        pixels[channel] = red;
        pixels[channel + 1] = green;
        pixels[channel + 2] = blue;
        pixels[channel + 3] = material[3];
      }
    }
  }
}

function orbitPath(ctx, points, closed) {
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (const point of points.slice(1)) ctx.lineTo(...point);
  if (closed) ctx.closePath();
}

function drawOrbitFrame(ctx, color, points) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.13;
  orbitPath(ctx, points, true);
  ctx.stroke();
}

function drawOrbitCuts(ctx, scene, basis, screen, zoom, box, canvas) {
  const [right, down, near] = basis;
  const [a, u, v] = scene.axis;
  const toScreen = (position, point) => screen(
    right[a] * position + right[u] * point[0] + right[v] * point[1],
    down[a] * position + down[u] * point[0] + down[v] * point[1],
  );
  const ratioX = canvas.width / box.width;
  const ratioY = canvas.height / box.height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(ratioX, 0, 0, ratioY, -box.x * ratioX, -box.y * ratioY);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.textAlign = "center";
  ctx.font = '700 9px Arial, sans-serif';

  if (scene.axisGuide) {
    const first = scene.planes[0];
    const last = scene.planes.at(-1);
    ctx.strokeStyle = scene.theme.line;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 5]);
    orbitPath(ctx, [toScreen(first.position, scene.axisGuide), toScreen(last.position, scene.axisGuide)], false);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const originals = [];
  if (scene.origins) {
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 4]);
    ctx.globalAlpha = .53;
    for (const plane of scene.planes) {
      const points = plane.corners.map((uv) => toScreen(plane.origin, uv));
      ctx.strokeStyle = plane.color;
      orbitPath(ctx, points, true);
      ctx.stroke();
      const bottom = points.reduce((lowest, point, i) => point[1] > points[lowest][1] ? i : lowest, 0);
      const start = points[bottom];
      const end = toScreen(plane.position, plane.corners[bottom]);
      orbitPath(ctx, [start, end], false);
      ctx.stroke();
      originals.push([plane, start]);
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  const sorted = [...scene.planes].sort((p, q) => (p.position - q.position) * near[a])
    .map((plane) => [plane, plane.corners.map((uv) => toScreen(plane.position, uv))]);
  const stride = Math.max(1, Math.ceil(sorted.length / 8));
  const badges = [];
  for (const [plane, points] of sorted) {
    if (scene.guides && !scene.occlusion) {
      drawOrbitFrame(ctx, plane.color, points);
    }
    const [x, y] = toScreen(plane.position, [0, 0]);
    const transform = new DOMMatrix([right[u] * zoom, down[u] * zoom, right[v] * zoom, down[v] * zoom, x, y]);
    if (plane.silhouette) {
      const backing = new Path2D();
      backing.addPath(plane.silhouette, transform);
      ctx.fillStyle = scene.occlusionFill;
      ctx.fill(backing, "evenodd");
    }
    for (const region of plane.regions) {
      const shape = new Path2D();
      if (region.closed) {
        shape.addPath(region.closed, transform);
        ctx.fillStyle = region.active ? scene.colors[region.label]
          : scene.occlusion && !scene.overview ? (scene.dark ? "#9babad" : "#849398")
          : scene.dark ? "#8a9ca0" : "#a1adb0";
        if (scene.occlusion) ctx.globalAlpha = region.active ? 1 : scene.opacity;
        else ctx.globalAlpha = region.active ? (scene.modelColors && plane.edges ? .44 : .74) : .3 * Math.sqrt(scene.opacity);
        ctx.fill(shape, "evenodd");
      }
      if (plane.edges) {
        if (region.open) shape.addPath(region.open, transform);
        ctx.strokeStyle = region.active ? scene.colors[region.label] : scene.dark ? "#c1cdd0" : "#53686e";
        ctx.lineWidth = region.active ? 1.45 : 1.05;
        if (scene.occlusion) ctx.globalAlpha = region.active ? 1 : scene.opacity;
        else ctx.globalAlpha = region.active ? .99 : .43 + .41 * Math.sqrt(scene.opacity);
        ctx.stroke(shape);
      }
    }
    ctx.globalAlpha = 1;
    for (const [image, [a, b, c, d, x, y], opacity] of plane.textures) {
      if (!image.naturalWidth) continue;
      ctx.save();
      ctx.transform(transform.a, transform.b, transform.c, transform.d, transform.e, transform.f);
      ctx.transform(a, b, c, d, x, y);
      ctx.globalAlpha = opacity;
      ctx.drawImage(image, -.5, -.5, 1, 1);
      ctx.restore();
    }
    const item = scene.planes.length === 1 ? 0 : plane.index;
    if (plane.named || scene.guides && (item % stride === 0 || item === sorted.length - 1)) {
      badges.push([plane, points.reduce((highest, point) => point[1] < highest[1] ? point : highest)]);
    }
  }
  if (scene.guides && scene.occlusion) {
    for (const [plane, points] of sorted) drawOrbitFrame(ctx, plane.color, points);
  }
  for (const [plane, [left, top]] of badges) {
    ctx.fillStyle = plane.color;
    ctx.fillRect(left - 1, top - 20, 25, 15);
    ctx.fillStyle = "#fff";
    ctx.fillText(String(plane.index + 1).padStart(2, "0"), left + 11.5, top - 9);
  }
  for (const [plane, [x, y]] of originals) {
    ctx.fillStyle = scene.theme.pane;
    ctx.fillRect(x - 10, y + 6, 20, 13);
    ctx.strokeStyle = plane.color;
    ctx.setLineDash([3, 2]);
    ctx.strokeRect(x - 10, y + 6, 20, 13);
    ctx.setLineDash([]);
    ctx.fillStyle = scene.theme.muted;
    ctx.fillText(String(plane.index + 1).padStart(2, "0"), x, y + 15.5);
  }
  if (scene.guides && scene.labels) {
    ctx.fillStyle = scene.theme.muted;
    ctx.textAlign = "left";
    ctx.font = '10px Arial, sans-serif';
    scene.labels.forEach((label, index) => {
      ctx.fillText(`${String(index + 1).padStart(2, "0")}  ${label}`, 44 + (index % 6) * 159,
        scene.height + 21 + Math.floor(index / 6) * 18);
    });
  }
}

class LiveOrbit {
  constructor(viewport) {
    this.viewport = viewport;
    this.supported = typeof Path2D === "function" && typeof DOMMatrix === "function"
      && typeof Path2D.prototype.addPath === "function";
    this.mesh = null;
    this.scene = null;
    this.frame = 0;
    this.active = false;
    this.textureImages = new Map();
  }

  setMesh(id, buffer) {
    const header = new DataView(buffer);
    const vertices = header.getUint32(0, true);
    const indices = header.getUint32(4, true);
    const offset = 8 + vertices * 28;
    if (offset + indices * 4 !== buffer.byteLength) throw new Error("三维交互网格格式无效。");
    this.mesh = {id, vertices: new Float32Array(buffer, 8, vertices * 7),
      indices: new Uint32Array(buffer, offset, indices)};
    this.projected = new Float32Array(4 * vertices);
  }

  configure(id, scene) {
    const textures = new Map();
    const loadImage = (href) => {
      if (textures.has(href)) return textures.get(href);
      let image = this.textureImages.get(href);
      if (!image) {
        image = new Image();
        image.onload = () => this.redraw();
        image.src = href;
      }
      textures.set(href, image);
      return image;
    };
    this.scene = scene && {
      ...scene, id, materials: orbitMaterials(scene),
      planes: scene.planes.map((plane) => ({
        ...plane,
        textures: (plane.textures || []).map(([href, matrix, opacity]) => [loadImage(href), matrix, opacity]),
        silhouette: plane.silhouette ? new Path2D(plane.silhouette) : null,
        regions: plane.regions.map(([label, closed, open, active]) => ({
          label, closed: closed ? new Path2D(closed) : null, open: open ? new Path2D(open) : null, active,
        })),
      })),
    };
    this.textureImages = textures;
  }

  start(id, svg) {
    if (!this.scene || this.scene.id !== id || (this.scene.model && this.mesh?.id !== id)) return false;
    if (!this.wrapper) {
      this.wrapper = document.createElement("div");
      this.wrapper.className = "orbit-preview";
      this.wrapper.setAttribute("aria-hidden", "true");
      this.wrapper.hidden = true;
      this.surface = document.createElement("canvas");
      this.cuts = document.createElement("canvas");
      this.surfaceCtx = this.surface.getContext("2d");
      this.cutsCtx = this.cuts.getContext("2d");
      if (!this.surfaceCtx || !this.cutsCtx) {
        this.wrapper = null;
        return false;
      }
      this.wrapper.append(this.surface, this.cuts);
    }
    this.svg = svg;
    this.active = true;
    this.viewport.append(this.wrapper);
    return true;
  }

  move(angle, elevation) {
    this.pose = [angle, elevation];
    this.redraw();
  }

  redraw() {
    if (!this.active || !this.pose || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      try {
        this.paint();
      } catch {
        this.stop();
      }
    });
  }

  stop() {
    this.active = false;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.wrapper) {
      this.wrapper.hidden = true;
      this.wrapper.remove();
    }
    this.viewport.removeAttribute("data-live-orbit");
  }

  paint() {
    const scene = this.scene;
    const svg = this.svg;
    if (!this.active || !svg?.isConnected || !scene) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const parent = this.viewport.getBoundingClientRect();
    this.wrapper.style.left = `${rect.left - parent.left + this.viewport.scrollLeft}px`;
    this.wrapper.style.top = `${rect.top - parent.top + this.viewport.scrollTop}px`;
    this.wrapper.style.width = `${rect.width}px`;
    this.wrapper.style.height = `${rect.height}px`;
    const rasterWidth = Math.max(1, Math.min(400, Math.round(rect.width)));
    const rasterHeight = Math.max(1, Math.round(rasterWidth * rect.height / rect.width));
    if (!this.image || this.surface.width !== rasterWidth || this.surface.height !== rasterHeight) {
      this.surface.width = rasterWidth;
      this.surface.height = rasterHeight;
      this.image = this.surfaceCtx.createImageData(rasterWidth, rasterHeight);
      this.depth = new Float32Array(rasterWidth * rasterHeight);
    }
    const density = Math.min(2, window.devicePixelRatio || 1);
    const cutWidth = Math.ceil(rect.width * density);
    const cutHeight = Math.ceil(rect.height * density);
    if (this.cuts.width !== cutWidth || this.cuts.height !== cutHeight) {
      this.cuts.width = cutWidth;
      this.cuts.height = cutHeight;
    }
    const basis = orbitBasis(scene.orientation, ...this.pose);
    const [right, down, near] = basis;
    const [a, u, v] = scene.axis;
    let loX = Infinity, loY = Infinity, hiX = -Infinity, hiY = -Infinity;
    const include = (x, y) => {
      if (x < loX) loX = x;
      if (y < loY) loY = y;
      if (x > hiX) hiX = x;
      if (y > hiY) hiY = y;
    };

    if (scene.model) {
      const vertices = this.mesh.vertices;
      const projected = this.projected;
      const key = near.map((n, i) => n * .71 - right[i] * .48 - down[i] * .51);
      for (let i = 0, j = 0; i < vertices.length; i += 7, j += 4) {
        const x = vertices[i], y = vertices[i + 1], z = vertices[i + 2];
        const nx = vertices[i + 3], ny = vertices[i + 4], nz = vertices[i + 5];
        const screenX = right[0] * x + right[1] * y + right[2] * z;
        const screenY = down[0] * x + down[1] * y + down[2] * z;
        projected[j] = screenX;
        projected[j + 1] = screenY;
        projected[j + 2] = near[0] * x + near[1] * y + near[2] * z;
        const sign = near[0] * nx + near[1] * ny + near[2] * nz < 0 ? -1 : 1;
        projected[j + 3] = .43 + .57 * Math.max(0, sign * (key[0] * nx + key[1] * ny + key[2] * nz));
        include(screenX, screenY);
      }
    }
    const includePlanePoint = (position, [x, y]) => include(
      right[a] * position + right[u] * x + right[v] * y,
      down[a] * position + down[u] * x + down[v] * y,
    );
    for (const plane of scene.planes) {
      for (const corner of plane.corners) {
        includePlanePoint(plane.position, corner);
        if (scene.origins) includePlanePoint(plane.origin, corner);
      }
      for (const [, [a, b, c, d, x, y]] of plane.textures) {
        for (const i of [-.5, .5]) {
          for (const j of [-.5, .5]) {
            includePlanePoint(plane.position, [x + i * a + j * c, y + i * b + j * d]);
          }
        }
      }
      if (scene.axisGuide) includePlanePoint(plane.position, scene.axisGuide);
    }
    if (!Number.isFinite(loX)) return;
    const marginX = scene.overview ? 142 : 144;
    const marginY = scene.overview ? 92 : 130;
    const zoom = Math.min((scene.width - marginX) / Math.max(hiX - loX, 1e-12),
      (scene.height - marginY) / Math.max(hiY - loY, 1e-12));
    const center = [scene.width / 2 - (loX + hiX) * zoom / 2,
      scene.height / 2 - 8 - (loY + hiY) * zoom / 2];
    const screen = (x, y) => [center[0] + x * zoom, center[1] + y * zoom];
    const box = svg.viewBox.baseVal;
    rasterOrbitSurface(scene, this.mesh, this.projected, center, zoom, box, this.image, this.depth);
    this.surfaceCtx.putImageData(this.image, 0, 0);
    drawOrbitCuts(this.cutsCtx, scene, basis, screen, zoom, box, this.cuts);
    this.wrapper.hidden = false;
    this.viewport.setAttribute("data-live-orbit", "");
  }
}
