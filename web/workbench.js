"use strict";

const $ = (id) => document.getElementById(id);
const viewer = $("viewer");
const viewerHome = viewer.parentNode;
const viewerNeighbor = viewer.nextElementSibling;
const fullscreenDialog = $("viewer-fullscreen-dialog");
const fullscreenButton = $("viewer-fullscreen");
const viewport = $("viewport");
const orbit = new LiveOrbit(viewport);
const textureEditor = new SliceTextureEditor();
let fullscreenPending = false;
const baseViewBoxes = new WeakMap();
const cameraDefaults = {model: {angle: 72, elevation: 11}, stack: {angle: 54, elevation: 14}};
const sliceAxes = {X: [0, 2, 1], Y: [1, 0, 2], Z: [2, 0, 1]};
const minZoom = .5;
const maxZoom = 6;
const samplingPageSize = 24;
const coordinateNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const axes = [...document.querySelectorAll("[data-axis]")];
const modes = [...document.querySelectorAll("[data-mode]")];
const inspectorTabs = [...document.querySelectorAll("[data-inspector]")];
const exportButtons = [...document.querySelectorAll("[data-export]")];
const nativeExport = window.webkit?.messageHandlers?.saveExport;
const paletteNames = { atlas: "自然图谱", mineral: "矿物冷调", histology: "染色柔调", bright: "高对比色" };
const frameColors = ["#319989", "#688ec3", "#9b78bc", "#d2915c", "#c56c93", "#75a77c"];
const a1Focus = new Set(["7m_(PGm)", "FST", "LIPd", "LIPv", "MIP", "MST", "MT", "PIP",
  "V1", "V2", "V3A", "V3d", "V3v", "V4", "V4v", "V6", "V6Ad", "V6Av"]);
const state = {
  model: null, palettes: {}, saved: {}, palette: "atlas", paletteKey: "atlas",
  colors: {}, active: new Set(), axis: "Z", positions: [], sections: [], mode: "model", maxSlices: 128,
  locator: "all", detailSlice: 0, styleSlice: 0, sliceStyles: {X: new Map(), Y: new Map(), Z: new Map()},
  sliceTextures: {X: new Map(), Y: new Map(), Z: new Map()}, textureCameraViews: new Set(),
  cameras: {model: {...cameraDefaults.model}, stack: {...cameraDefaults.stack}},
  frames: {model: {zoom: 1, panX: 0, panY: 0}, stack: {zoom: 1, panX: 0, panY: 0}},
  drag: null, panTool: false, ignoreViewClick: false,
  spacing: {model: 1, stack: 1},
  occlusionFill: null, occlusionFillDefaults: {},
  samplingRanges: {}, samplingDraft: null,
  axisPositions: {}, renderRevision: 0, orbitRevision: -1, renderTimer: 0, rendering: false, pendingFigure: null,
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showNotice(message, error = false) {
  const node = $("notice");
  node.hidden = !message;
  node.textContent = message;
  node.classList.toggle("error", error);
}

async function request(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || "本地服务暂时无法响应。");
  }
  return response;
}

function bounds(axis = state.axis) {
  const dimension = "XYZ".indexOf(axis);
  return state.model.bounds.map((point) => point[dimension]);
}

function workingBounds() {
  const grid = state.samplingRanges[state.axis];
  return grid ? [grid.start, grid.end] : bounds();
}

function coordinateOrigin() {
  return $("distance").value === "relative" ? bounds()[0] : 0;
}

function shownPosition(position) {
  return position - coordinateOrigin();
}

function fmt(number, precision = 6) {
  if (number === 0) return "0";
  return String(Number(number.toPrecision(precision))).replace("-", "−");
}

function samplePrecision(grid) {
  const resolution = grid && (grid.step || grid.end - grid.start);
  if (!resolution) return 6;
  const magnitude = Math.max(Math.abs(shownPosition(grid.start)), Math.abs(shownPosition(grid.end)));
  const digits = Math.ceil(Math.log10(magnitude) - Math.log10(resolution)) + 2;
  return Math.min(17, Math.max(6, digits));
}

function formatPosition(position, grid = state.samplingRanges[state.axis]) {
  return fmt(shownPosition(position), samplePrecision(grid));
}

function parseCoordinate(text) {
  const token = text.trim().replace(/[−－]/g, "-");
  return coordinateNumber.test(token) ? Number(token) : NaN;
}

function coordinateTolerance(lo, hi) {
  return Math.max((hi - lo) * 1e-12, Math.max(Math.abs(lo), Math.abs(hi)) * 1e-14);
}

function boundedPosition(value, [lo, hi], precision = 6) {
  if (!Number.isFinite(value)) return NaN;
  const lower = shownPosition(lo);
  const upper = shownPosition(hi);
  if (value === lower) return lo;
  if (value === upper) return hi;
  const position = value + coordinateOrigin();
  if (lo <= position && position <= hi) return position;
  const edge = position < lo ? lo : hi;
  if (Math.abs(position - edge) <= coordinateTolerance(lo, hi) ||
      value === Number(shownPosition(edge).toPrecision(precision))) return edge;
  return NaN;
}

function sampleAt(grid, index) {
  const {start, end, count} = grid;
  if (count === 1) return start + (end - start) / 2;
  if (index === 0) return start;
  if (index === count - 1) return end;
  return start + (end - start) * (index / (count - 1));
}

function makeSamples(count) {
  const [lo, hi] = workingBounds();
  if (hi === lo) return [lo];
  if (state.samplingRanges[state.axis]) {
    const grid = {start: lo, end: hi, count};
    return [...new Set(Array.from({length: count}, (_, index) => sampleAt(grid, index)))];
  }
  return Array.from({length: count}, (_, index) => {
    const fraction = count === 1 ? .5 : .14 + .72 * index / (count - 1);
    return lo + (hi - lo) * fraction;
  });
}

function setPositions(positions) {
  state.positions = [...positions].sort((a, b) => a - b);
  state.axisPositions[state.axis] = state.positions;
  if (state.locator !== "all" && state.locator !== null && !state.positions.includes(state.locator)) {
    state.locator = state.positions[0];
  }
  state.detailSlice = Math.min(state.detailSlice, state.positions.length - 1);
  state.styleSlice = Math.min(state.styleSlice, state.positions.length - 1);
  const styles = state.sliceStyles[state.axis];
  for (const [position, style] of styles) {
    if (state.positions.includes(position)) continue;
    if (style.alias) styles.set(position, {labels: null, edges: null, alias: style.alias});
    else styles.delete(position);
  }
  state.sections = [];
  $("open-slice-styles").disabled = true;
  $("slice-match").hidden = true;
  renderStrip();
  scheduleFigure();
}

function labelColor(index) {
  return state.colors[index] || state.model.palette_colors[state.palette][index];
}

function sliceStyle(index) {
  return state.sliceStyles[state.axis].get(state.positions[index]) ?? {labels: null, edges: null, alias: ""};
}

function effectiveSliceLabels(index) {
  const selection = sliceStyle(index).labels ?? state.active;
  return new Set(state.sections[index].indices.filter((label) => selection.has(label)));
}

function setSliceStyle(index, changes) {
  const style = {...sliceStyle(index), ...changes};
  const position = state.positions[index];
  const styles = state.sliceStyles[state.axis];
  if (style.labels === null && style.edges === null && !style.alias) styles.delete(position);
  else styles.set(position, style);
  scheduleFigure();
}

function renderSliceStyle() {
  const index = state.styleSlice;
  const style = sliceStyle(index);
  const intersecting = state.sections[index].indices;
  const selected = effectiveSliceLabels(index);
  const custom = style.labels !== null;
  $("slice-style-alias").value = style.alias;
  $("slice-custom-labels").checked = custom;
  $("slice-style-edges").value = style.edges === null ? "" : style.edges ? "on" : "off";
  $("slice-style-edges").disabled = state.mode === "overlay";
  $("slice-style-all").disabled = !custom || !intersecting.length;
  $("slice-style-none").disabled = !custom || !intersecting.length;
  const rows = intersecting.map((labelIndex) => {
    const row = element("div", "label-row");
    const label = element("label", "label-main");
    const input = element("input");
    input.type = "checkbox";
    input.checked = selected.has(labelIndex);
    input.disabled = !custom;
    const name = element("span", "label-name", state.model.labels[labelIndex]);
    const swatch = element("i", "detail-swatch");
    swatch.style.background = labelColor(labelIndex);
    label.append(input, name);
    row.append(label, swatch);
    input.addEventListener("change", () => {
      if (input.checked) selected.add(labelIndex);
      else selected.delete(labelIndex);
      setSliceStyle(index, {labels: new Set(selected)});
      $("slice-style-count").textContent = `${selected.size} / ${intersecting.length} 个相交标签着色`;
    });
    return row;
  });
  $("slice-style-count").textContent = `${selected.size} / ${intersecting.length} 个相交标签着色`;
  if (!rows.length) rows.push(element("p", "empty-labels", "本片没有相交标签。"));
  $("slice-style-labels").replaceChildren(...rows);
}

function sliceChoiceLabel(index) {
  const axis = $("distance").value === "relative" ? `Δ${state.axis}` : state.axis;
  const order = String(index + 1).padStart(2, "0");
  const alias = sliceStyle(index).alias;
  return `${order} · ${alias ? `${alias} · ` : ""}${axis} ${formatPosition(state.positions[index])} u`;
}

function sliceTextures(index) {
  return state.sliceTextures[state.axis].get(state.positions[index]) ?? [];
}

function hasVisibleTextures() {
  const positions = state.mode === "model" && state.locator !== "all" ? [state.locator] : state.positions;
  return positions.some((position) => state.sliceTextures[state.axis].has(position));
}

function openSliceTextures(index) {
  if (state.mode !== "grid" || viewport.dataset.mode !== "grid" || viewport.hasAttribute("aria-busy")) return;
  const panel = viewport.querySelector(`[data-grid-slice="${index}"]`);
  if (!panel) return;
  const position = state.positions[index];
  const textures = state.sliceTextures[state.axis];
  textureEditor.open({
    modelId: state.model.id, panel, title: sliceChoiceLabel(index), theme: $("theme").value, items: sliceTextures(index),
    commit: (items) => {
      if (items.length) textures.set(position, items);
      else textures.delete(position);
      scheduleFigure();
    },
    restoreFocus: () => panel.querySelector("[data-edit-textures]")?.focus({preventScroll: true}),
  });
}

function focusTextureView(automatic = false) {
  const camera = state.cameras[state.mode];
  if (!camera || !hasVisibleTextures()) return;
  const key = `${state.mode}:${state.axis}`;
  const defaults = cameraDefaults[state.mode];
  if (automatic && (state.textureCameraViews.has(key) || camera.angle !== defaults.angle ||
      camera.elevation !== defaults.elevation)) return;

  const [, u, v] = sliceAxes[state.axis];
  const cameraAxes = {X: [2, 1, 0], Y: sliceAxes.Z, Z: sliceAxes.Y};
  const orientation = state.mode === "stack" ? sliceAxes[state.axis] : cameraAxes[state.model.up] ?? sliceAxes.Z;
  const nearDefault = orbitBasis(orientation, defaults.angle, defaults.elevation)[2];
  const target = state.mode === "stack" ? .59 : .68;
  let best = -Infinity;
  let pose;
  for (let angle = -180; angle < 180; angle += 5) {
    for (let elevation = -70; elevation <= 70; elevation += 5) {
      const [right, down, near] = orbitBasis(orientation, angle, elevation);
      // Positive projected area keeps the image oriented as in the flat layout.
      const facing = right[v] * down[u] - right[u] * down[v];
      if (facing < .47 || down[v] > -.2) continue;
      const closeness = near.reduce((sum, value, i) => sum + value * nearDefault[i], 0);
      const score = -.9 * Math.abs(facing - target) + .28 * closeness - .18 * Math.abs(near[v] - .23);
      if (score > best) {
        best = score;
        pose = {angle, elevation};
      }
    }
  }
  if (!pose) return;
  state.textureCameraViews.add(key);
  Object.assign(camera, pose);
  syncCameraControls();
}

function saveSliceAlias() {
  const input = $("slice-style-alias");
  const index = state.styleSlice;
  const alias = input.value.trim();
  input.value = alias;
  if (alias === sliceStyle(index).alias) return;
  setSliceStyle(index, {alias});
  $("slice-style-target").options[index].textContent = sliceChoiceLabel(index);
  renderStrip();
}

function openSliceStyles() {
  const target = $("slice-style-target");
  target.replaceChildren(...state.positions.map((_, index) => {
    const option = element("option", "", sliceChoiceLabel(index));
    option.value = String(index);
    return option;
  }));
  if (typeof state.locator === "number" && state.mode === "model") {
    state.styleSlice = state.positions.indexOf(state.locator);
  }
  target.value = String(state.styleSlice);
  renderSliceStyle();
  $("slice-styles-dialog").showModal();
}

function filteredIndices() {
  const filter = $("label-search").value.trim().toLowerCase();
  return state.model.labels.map((name, index) => (name.toLowerCase().includes(filter) ? index : -1)).filter((index) => index >= 0);
}

function renderLabelCount() {
  $("selected-count").textContent = `已选 ${state.active.size} / ${state.model.labels.length}`;
}

function applyLabelSelection(indices, checked) {
  const selections = [state.active];
  for (const slices of Object.values(state.sliceStyles)) {
    for (const {labels} of slices.values()) {
      if (labels !== null) selections.push(labels);
    }
  }
  for (const selection of selections) {
    for (const index of indices) {
      if (checked) selection.add(index);
      else selection.delete(index);
    }
  }
}

function renderLabels() {
  const list = $("label-list");
  const fragment = document.createDocumentFragment();
  const filtered = filteredIndices();
  const searching = Boolean($("label-search").value.trim());
  $("all-labels").textContent = searching ? "选结果" : "全选";
  $("no-labels").textContent = searching ? "清结果" : "清空";
  $("all-labels").disabled = $("no-labels").disabled = filtered.length === 0;
  for (const index of filtered) {
    const name = state.model.labels[index];
    const checked = state.active.has(index);
    const row = element("div", `label-row${checked ? "" : " inactive"}`);
    const label = element("label", "label-main");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.checked = checked;
    checkbox.addEventListener("change", () => {
      applyLabelSelection([index], checkbox.checked);
      row.classList.toggle("inactive", !checkbox.checked);
      renderLabelCount();
      scheduleFigure();
    });
    const labelName = element("span", "label-name", name);
    labelName.title = name;
    label.append(checkbox, labelName);
    const color = element("input");
    color.type = "color";
    color.value = labelColor(index);
    color.title = "编辑颜色";
    color.setAttribute("aria-label", `${name} 的颜色`);
    color.addEventListener("input", () => {
      state.colors[index] = color.value;
      renderSwatches();
      scheduleFigure();
    });
    row.append(label, color);
    fragment.append(row);
  }
  if (!filtered.length) fragment.append(element("p", "empty-labels", "没有匹配的组织标签。"));
  list.replaceChildren(fragment);
  renderLabelCount();
}

function paletteStorageKey() {
  const {filename, labels, triangles} = state.model;
  // Scope a palette to its source's label order, including models with the same filename.
  let hash = 2166136261;
  for (const c of JSON.stringify(labels)) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return `slice-atlas/palettes/${filename}/${triangles}/${hash >>> 0}`;
}

function readSavedPalettes() {
  try {
    return JSON.parse(localStorage.getItem(paletteStorageKey()) || "{}");
  } catch {
    return {};
  }
}

function persistPalettes(saved) {
  localStorage.setItem(paletteStorageKey(), JSON.stringify(saved));
  state.saved = saved;
}

function renderSwatches() {
  const palette = state.palettes[state.palette];
  const first = state.model.labels.slice(0, palette.length).map((_, index) => labelColor(index));
  const colors = [...new Set([...Object.values(state.colors), ...first])].slice(0, 12);
  $("palette-swatches").replaceChildren(...colors.map((color) => {
    const swatch = element("i");
    swatch.style.backgroundColor = color;
    return swatch;
  }));
}

function renderPalettes() {
  const makeOption = (key, name) => {
    const option = element("option", "", name);
    option.value = key;
    return option;
  };
  $("builtin-palettes").replaceChildren(...Object.keys(state.palettes).map((key) => makeOption(key, paletteNames[key] || key)));
  $("saved-palettes").replaceChildren(...Object.entries(state.saved).map(([key, group]) => makeOption(key, group.name)));
  $("saved-palettes").hidden = Object.keys(state.saved).length === 0;
  $("palette").value = state.paletteKey;
  $("delete-palette").hidden = !Object.hasOwn(state.saved, state.paletteKey);
  renderSwatches();
}

function applyPalette(key) {
  const saved = state.saved[key];
  state.paletteKey = key;
  state.palette = saved?.base || key;
  state.colors = {...saved?.colors};
  renderPalettes();
  renderLabels();
  scheduleFigure();
}

function renderStrip() {
  const [lo, hi] = workingBounds();
  const grid = state.samplingRanges[state.axis];
  $("strip-title").textContent = `沿 ${state.axis} 轴的切片位置`;
  $("view-summary").textContent = `${state.axis} 轴 · ${state.positions.length} 片`;
  $("axis-range").textContent = `${formatPosition(lo)} 至 ${formatPosition(hi)} u`;
  $("axis-sampling-summary").textContent = grid
    ? `${grid.count.toLocaleString("zh-CN")} 个可选位置${grid.step ? ` · 间距 ${fmt(grid.step)} u` : ""}`
    : "模型全轴";
  $("position-hint").textContent = "空格或逗号分隔";
  const ruler = document.createDocumentFragment();
  const chips = document.createDocumentFragment();
  const allLocators = element("option", "", "显示全部已选切片");
  allLocators.value = "all";
  const noLocator = element("option", "", "隐藏切片");
  noLocator.value = "";
  const locators = [allLocators, noLocator];
  state.positions.forEach((position, index) => {
    const marker = element("i", "marker");
    const color = frameColors[index % frameColors.length];
    marker.style.setProperty("--position", hi === lo ? 50 : 100 * (position - lo) / (hi - lo));
    marker.style.setProperty("--marker", color);
    ruler.append(marker);
    const coordinate = formatPosition(position);
    const chip = element("span", "slice-chip");
    const alias = sliceStyle(index).alias;
    chip.style.setProperty("--marker", color);
    const square = element("i");
    square.setAttribute("aria-hidden", "true");
    const seq = String(index + 1).padStart(2, "0");
    const locator = element("option", "", `原位 ${seq} · ${alias ? `${alias} · ` : ""}${coordinate} u`);
    locator.value = String(index);
    locators.push(locator);
    const remove = element("button", "", "×");
    remove.type = "button";
    remove.dataset.remove = index;
    remove.disabled = state.positions.length === 1;
    remove.setAttribute("aria-label", `移除切片 ${alias || coordinate}`);
    chip.append(square, element("span", "slice-chip-name", `${seq}  ${alias || coordinate}`));
    if (alias) chip.append(element("span", "slice-chip-coordinate", coordinate));
    chip.append(remove);
    chips.append(chip);
  });
  $("ruler").replaceChildren(ruler);
  $("slice-list").replaceChildren(chips);
  $("locator").replaceChildren(...locators);
  $("locator").value = typeof state.locator === "number"
    ? String(state.positions.indexOf(state.locator)) : state.locator ?? "";
  updateSectionStats();
}

function updateSectionStats() {
  $("slice-list").querySelectorAll(".slice-chip").forEach((chip, index) => {
    const section = state.sections[index];
    chip.title = sliceChoiceLabel(index);
    if (section) {
      chip.title += ` · 穿过 ${section.labels} 个标签，已选 ${section.selected} 个${section.open ? `，开放轮廓 ${section.open} 条` : ""}`;
    }
  });
}

function positionError(message) {
  const target = $("position-error");
  target.hidden = !message;
  target.textContent = message;
  $("position").setAttribute("aria-invalid", String(Boolean(message)));
}

function sameSamplingGrid(left, right) {
  return left?.start === right.start && left.end === right.end && left.count === right.count;
}

function sampleIndex(grid, position) {
  let lo = 0;
  let hi = grid.count - 1;
  while (lo <= hi) {
    const index = lo + Math.floor((hi - lo) / 2);
    const coordinate = sampleAt(grid, index);
    if (coordinate === position) return index;
    if (coordinate < position) lo = index + 1;
    else hi = index - 1;
  }
  return -1;
}

function updateSamplingSelection() {
  const {grid, picked} = state.samplingDraft;
  const available = state.maxSlices - picked.size;
  let unchecked = 0;
  for (const input of $("sampling-positions").querySelectorAll("input")) {
    input.checked = picked.has(Number(input.dataset.sampleIndex));
    input.disabled = !input.checked && available === 0;
    if (!input.checked) unchecked++;
  }
  $("sampling-selected").textContent = `已选 ${picked.size} / ${grid.count.toLocaleString("zh-CN")} 个位置`;
  $("sampling-select-group").disabled = grid.count <= state.maxSlices
    ? picked.size === grid.count : !unchecked || unchecked > available;
  $("sampling-clear").disabled = !picked.size;
  $("sampling-apply").disabled = !picked.size;
}

function renderSamplingPage() {
  const {grid, page} = state.samplingDraft;
  const first = page * samplingPageSize;
  const end = Math.min(grid.count, first + samplingPageSize);
  const choices = document.createDocumentFragment();
  for (let index = first; index < end; index++) {
    const position = sampleAt(grid, index);
    const label = element("label", "sampling-position");
    const input = element("input");
    input.type = "checkbox";
    input.dataset.sampleIndex = String(index);
    label.title = `${index + 1} · ${fmt(shownPosition(position), 17)} u`;
    label.append(input, element("small", "", String(index + 1)), element("span", "", formatPosition(position, grid)));
    choices.append(label);
  }
  $("sampling-positions").replaceChildren(choices);
  $("sampling-pages").hidden = grid.count <= samplingPageSize;
  $("sampling-select-group").textContent = grid.count <= state.maxSlices ? "全选" : "选中本组";
  $("sampling-prev").disabled = page === 0;
  $("sampling-next").disabled = end === grid.count;
  $("sampling-jump").max = String(grid.count);
  $("sampling-jump").value = String(first + 1);
  $("sampling-page-info").textContent = `第 ${first + 1}–${end} 个位置`;
  updateSamplingSelection();
}

function refreshSampling() {
  const limits = bounds();
  const saved = state.samplingRanges[state.axis];
  const previous = state.samplingDraft?.grid ?? saved;
  const read = (key) => {
    const value = parseCoordinate($(`sampling-${key}`).value);
    if (previous && value === shownPosition(previous[key])) return previous[key];
    return boundedPosition(value, limits);
  };
  const start = read("start");
  const end = read("end");
  const count = Number($("sampling-count").value);
  const step = count > 1 ? (end - start) / (count - 1) : 0;
  const grid = {start, end, count, step};
  let error = "";
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    error = `请输入 ${fmt(shownPosition(limits[0]))} 至 ${fmt(shownPosition(limits[1]))} u 内的起点和终点。`;
  } else if (start > end) {
    error = "起点必须小于或等于终点。";
  } else if (!Number.isSafeInteger(count) || count < 1) {
    error = "可选位置数必须为正整数。";
  } else if (start === end && count > 1) {
    error = "起点与终点相同时只能取一个位置。";
  } else if (count > 2 && (step < Math.max(Math.abs(start), Math.abs(end)) * Number.EPSILON ||
      sampleAt(grid, 1) <= start || sampleAt(grid, count - 2) >= end)) {
    error = "这个范围内的坐标精度不足，请减少可选位置数或扩大范围。";
  }
  $("sampling-error").textContent = error;
  $("sampling-error").hidden = !error;
  $("sampling-picker").hidden = Boolean(error);
  $("sampling-step").textContent = error ? "" : count === 1
    ? "单片位于范围中点"
    : `相邻间距 ${fmt(step)} u · 含起点和终点`;
  if (error) {
    $("sampling-apply").disabled = true;
    return;
  }
  if (!sameSamplingGrid(state.samplingDraft?.grid, grid)) {
    const picked = new Set();
    if (sameSamplingGrid(saved, grid)) {
      for (const position of state.positions) {
        const index = sampleIndex(grid, position);
        if (index !== -1) picked.add(index);
      }
    } else if (count <= state.maxSlices) {
      for (let index = 0; index < count; index++) picked.add(index);
    }
    const page = picked.size ? Math.floor(Math.min(...picked) / samplingPageSize) : 0;
    state.samplingDraft = {grid, picked, page};
  }
  renderSamplingPage();
}

function fillSamplingRange([lo, hi]) {
  $("sampling-start").value = String(shownPosition(lo));
  $("sampling-end").value = String(shownPosition(hi));
}

function openSampling() {
  const [lo, hi] = bounds();
  const saved = state.samplingRanges[state.axis];
  const basis = $("distance").value === "relative" ? "距模型轴下界" : "模型坐标";
  $("sampling-title").textContent = `${state.axis} 轴范围与片数`;
  $("sampling-model-range").textContent = `${basis} · 模型全轴 ${fmt(shownPosition(lo))} 至 ${fmt(shownPosition(hi))} u`;
  $("sampling-limit").textContent = `每张图最多显示 ${state.maxSlices} 片`;
  $("sampling-count").value = String(saved?.count ?? (lo === hi ? 1 : state.positions.length));
  fillSamplingRange(workingBounds());
  state.samplingDraft = null;
  refreshSampling();
  $("sampling-dialog").showModal();
  const start = $("sampling-start");
  start.focus();
  start.setSelectionRange(0, 0);
}

function syncSpacingControl() {
  const expanded = state.mode === "model" && state.locator === "all";
  const showSpacing = expanded || state.mode === "stack";
  $("spacing-controls").hidden = !showSpacing;
  $("xray-controls").hidden = !(state.mode === "model" && state.locator !== null);
  const occlusion = $("occlusion").checked;
  $("xray-control").hidden = occlusion;
  $("occlusion-controls").hidden = state.mode === "model" && state.locator === null;
  $("occlusion-fill-controls").hidden = !occlusion;
  $("spacing-hint").textContent = expanded ? "展开后，同号虚线框标出切片原位。" : "1× 为原位，切面沿所选轴展开。";
  if (showSpacing) {
    const spacing = state.spacing[state.mode];
    $("spacing").value = spacing;
    $("spacing-value").textContent = `${spacing}×`;
  }
}

function syncOcclusionFill() {
  const fill = state.occlusionFill ?? state.occlusionFillDefaults[$("theme").value];
  if (fill) $("occlusion-fill").value = fill;
  $("reset-occlusion-fill").disabled = state.occlusionFill === null;
}

function syncMode() {
  for (const button of modes) button.setAttribute("aria-pressed", String(button.dataset.mode === state.mode));
  $("viewer-heading").textContent = state.mode === "model" ? "模型预览" : "切片预览";
  $("space-controls").hidden = !["model", "stack"].includes(state.mode);
  $("model-controls").hidden = state.mode !== "model";
  $("stack-controls").hidden = state.mode !== "stack";
  $("slice-edges-control").hidden = state.mode === "overlay";
  $("slice-match").hidden = true;
  syncSpacingControl();
  syncCameraControls();
  syncCameraTools();
}

function syncCameraControls() {
  const camera = state.cameras[state.mode];
  if (camera) {
    for (const [field, value] of Object.entries(camera)) {
      $(field).value = value;
      $(`${field}-value`).textContent = `${value}°`;
    }
  }
}

function loadModel(model) {
  if (textureEditor.dialog.open) textureEditor.dialog.close();
  state.model = model;
  const focusPreview = model.filename.toLowerCase() === "a1.fbx" && model.triangles === 880852;
  state.active = new Set(model.labels.flatMap((name, index) => !focusPreview || a1Focus.has(name) ? [index] : []));
  state.palette = state.paletteKey = "atlas";
  state.colors = {};
  state.saved = readSavedPalettes();
  state.axisPositions = {};
  state.samplingRanges = {};
  state.samplingDraft = null;
  state.sliceStyles = {X: new Map(), Y: new Map(), Z: new Map()};
  state.sliceTextures = {X: new Map(), Y: new Map(), Z: new Map()};
  state.textureCameraViews = new Set();
  state.axis = "Z";
  state.locator = "all";
  state.detailSlice = 0;
  state.styleSlice = 0;
  for (const frame of Object.values(state.frames)) Object.assign(frame, {zoom: 1, panX: 0, panY: 0});
  if (bounds()[0] === bounds()[1]) {
    state.axis = "XYZ".split("").reduce((longest, axis) => {
      const [a, b] = bounds(axis);
      const [c, d] = bounds(longest);
      return b - a > d - c ? axis : longest;
    });
  }
  for (const button of axes) button.setAttribute("aria-pressed", String(button.dataset.axis === state.axis));
  $("label-settings").disabled = false;
  $("slice-settings").disabled = false;
  $("open-export").disabled = false;
  $("open-details").disabled = false;
  $("label-search").value = "";
  $("detail-search").value = "";
  $("detail-active").checked = false;
  $("position").value = "";
  positionError("");
  $("export-title").value = "";
  const fileBadge = element("span", "file-badge", model.filename);
  fileBadge.title = model.filename;
  $("file-summary").replaceChildren(fileBadge,
    element("span", "", `${model.labels.length} 个标签 · ${model.triangles.toLocaleString("zh-CN")} 个三角面`));
  $("label-count").textContent = model.labels.length;
  syncMode();
  renderLabels();
  renderPalettes();
  loadOrbitMesh(model.id);
  setPositions(makeSamples(5));
}

async function loadOrbitMesh(id) {
  orbit.stop();
  orbit.mesh = null;
  orbit.configure(id, null);
  state.orbitRevision = -1;
  if (!orbit.supported) return;
  try {
    const response = await request(`/api/preview-mesh?id=${encodeURIComponent(id)}`);
    const mesh = await response.arrayBuffer();
    if (state.model.id === id) orbit.setMesh(id, mesh);
  } catch {
    // The server-rendered controls can still be used if the local mesh is unavailable.
  }
}

function options(title = "") {
  return {
    id: state.model.id, axis: state.axis, positions: state.positions, active: [...state.active],
    colors: state.colors, palette: state.palette, mode: state.mode, distance: $("distance").value,
    opacity: Number($("opacity").value) / 100, theme: $("theme").value, angle: Number($("angle").value),
    elevation: Number($("elevation").value),
    spacing: Number($("spacing").value), outline: $("outline").checked,
    locator: typeof state.locator === "number" ? state.positions.indexOf(state.locator) : state.locator,
    xray: $("xray").checked, occlusion: $("occlusion").checked, occlusion_fill: state.occlusionFill,
    model_colors: $("model-color-scope").value === "both",
    slice_edges: $("slice-edges").checked,
    textures: state.positions.flatMap((position, index) => {
      const items = sliceTextures(index).map(({asset, u, v, width, height, rotation, opacity}) =>
        ({asset, u, v, width, height, rotation, opacity}));
      return items.length ? [{position, items}] : [];
    }),
    slice_styles: state.positions.flatMap((position, index) => {
      const style = sliceStyle(index);
      if (style.labels === null && style.edges === null && !style.alias) return [];
      const configured = {position};
      if (style.labels !== null) configured.labels = [...style.labels];
      if (style.edges !== null) configured.edges = style.edges;
      if (style.alias) configured.alias = style.alias;
      return [configured];
    }),
    guides: $("guides").checked, legend: $("legend").checked, title,
  };
}

function figureRequest(kind, payload) {
  return request(`/api/${kind}`, {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload),
  });
}

function emptyPreview(message) {
  const node = element("div", "empty-art");
  node.append(element("p", "", message));
  $("viewport").replaceChildren(node);
}

function scheduleFigure() {
  state.renderRevision += 1;
  orbit.stop();
  queueFigure(false, 90);
}

function queueFigure(interactive, delay = 0) {
  if (!state.model) return;
  state.pendingFigure = {interactive, revision: state.renderRevision};
  window.clearTimeout(state.renderTimer);
  viewport.setAttribute("aria-busy", "true");
  if (delay) {
    state.renderTimer = window.setTimeout(() => {
      state.renderTimer = 0;
      renderPendingFigure();
    }, delay);
  } else {
    state.renderTimer = 0;
    renderPendingFigure();
  }
}

async function renderPendingFigure() {
  if (state.rendering || state.renderTimer || !state.pendingFigure) return;
  const {interactive, revision} = state.pendingFigure;
  state.pendingFigure = null;
  state.rendering = true;
  const payload = {...options(), interactive};
  payload.prepare_orbit = !interactive && orbit.supported && state.orbitRevision !== revision
    && Boolean(state.cameras[payload.mode]);
  try {
    const response = await figureRequest("figure", payload);
    const {svg, sections, orbit: scene} = await response.json();
    if (revision !== state.renderRevision) return;
    const camera = state.cameras[payload.mode];
    if (orbit.active && camera &&
        (state.drag?.local || payload.angle !== camera.angle || payload.elevation !== camera.elevation)) return;
    orbit.stop();
    state.sections = sections;
    $("open-slice-styles").disabled = false;
    viewport.dataset.mode = payload.mode;
    viewport.dataset.theme = payload.theme;
    // The local renderer escapes all model names/titles and validates color syntax.
    const focusedTexture = document.activeElement?.dataset.editTextures;
    viewport.innerHTML = svg;
    if (payload.mode === "grid") {
      addTextureButtons(viewport.firstElementChild, state.positions.map((_, index) => sliceTextures(index).length),
        sliceChoiceLabel);
      if (focusedTexture !== undefined) {
        viewport.querySelector(`[data-edit-textures="${focusedTexture}"]`)?.focus({preventScroll: true});
      }
    }
    const {width, height} = viewport.firstElementChild.viewBox.baseVal;
    viewport.style.setProperty("--figure-ratio", width / height);
    if (scene) {
      orbit.configure(payload.id, scene);
      state.orbitRevision = revision;
    }
    applyViewportFrame();
    syncCameraTools();
    updateSectionStats();
    if ($("details-dialog").open) renderDetailSections();
  } catch (error) {
    if (revision === state.renderRevision) showNotice(error.message, true);
  } finally {
    state.rendering = false;
    if (state.pendingFigure) renderPendingFigure();
    else viewport.removeAttribute("aria-busy");
  }
}

function currentViewport() {
  const frame = state.frames[state.mode];
  const svg = viewport.querySelector("svg");
  if (!frame || !svg || viewport.dataset.mode !== state.mode) return null;
  if (!baseViewBoxes.has(svg)) {
    const {x, y, width, height} = svg.viewBox.baseVal;
    baseViewBoxes.set(svg, {x, y, width, height});
  }
  return {svg, frame, bounds: baseViewBoxes.get(svg)};
}

function syncCameraTools() {
  fullscreenButton.disabled = !viewport.querySelector("svg");
  const frame = state.frames[state.mode];
  $("camera-tools").hidden = !frame;
  viewport.tabIndex = frame ? 0 : -1;
  if (!frame) {
    viewport.removeAttribute("aria-describedby");
    return;
  }
  viewport.setAttribute("aria-describedby", "camera-instructions");
  const ready = Boolean(currentViewport());
  $("drag-pan").disabled = !ready;
  $("reset-view").disabled = !ready;
  $("texture-view").hidden = !hasVisibleTextures();
  $("texture-view").disabled = !ready;
  $("zoom-in").disabled = !ready || frame.zoom >= maxZoom;
  $("zoom-out").disabled = !ready || frame.zoom <= minZoom;
  $("zoom-value").textContent = `${Math.round(frame.zoom * 100)}%`;
  $("drag-pan").setAttribute("aria-pressed", String(state.panTool));
}

function syncViewerFullscreen() {
  const fullscreen = document.fullscreenElement === viewer || fullscreenDialog.open;
  viewer.toggleAttribute("data-fullscreen", fullscreen);
  fullscreenButton.textContent = fullscreen ? "退出全屏" : "全屏查看";
  fullscreenButton.focus({preventScroll: true});
  orbit.redraw();
}

async function toggleViewerFullscreen() {
  if (fullscreenPending) return;
  fullscreenPending = true;
  try {
    if (document.fullscreenElement === viewer) {
      await document.exitFullscreen().catch(() => {});
    } else if (fullscreenDialog.open) {
      fullscreenDialog.close();
    } else {
      if (document.fullscreenEnabled && viewer.requestFullscreen) {
        try {
          await viewer.requestFullscreen();
          return;
        } catch {
          // Embedded browsers can reject native fullscreen. Enlarge within the page instead.
        }
      }
      fullscreenDialog.append(viewer);
      fullscreenDialog.showModal();
      syncViewerFullscreen();
    }
  } finally {
    fullscreenPending = false;
  }
}

function applyViewportFrame() {
  const view = currentViewport();
  if (!view) return;
  const {svg, frame, bounds} = view;
  const width = bounds.width / frame.zoom;
  const height = bounds.height / frame.zoom;
  // Keep some of the figure in reach after a long pan.
  const xLimit = (bounds.width + width) * .46;
  const yLimit = (bounds.height + height) * .46;
  frame.panX = Math.min(xLimit, Math.max(-xLimit, frame.panX));
  frame.panY = Math.min(yLimit, Math.max(-yLimit, frame.panY));
  const x = bounds.x + (bounds.width - width) / 2 + frame.panX;
  const y = bounds.y + (bounds.height - height) / 2 + frame.panY;
  svg.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
  orbit.redraw();
}

function zoomViewport(factor, x = .5, y = .5) {
  const view = currentViewport();
  if (!view) return;
  const {frame, bounds} = view;
  const zoom = Math.max(minZoom, Math.min(maxZoom, frame.zoom * factor));
  const change = 1 / frame.zoom - 1 / zoom;
  frame.panX += (x - .5) * bounds.width * change;
  frame.panY += (y - .5) * bounds.height * change;
  frame.zoom = zoom;
  applyViewportFrame();
  syncCameraTools();
}

function resetViewport() {
  const view = currentViewport();
  if (!view) return;
  const preset = cameraDefaults[state.mode];
  const camera = state.cameras[state.mode];
  const angled = camera.angle !== preset.angle || camera.elevation !== preset.elevation;
  Object.assign(view.frame, {zoom: 1, panX: 0, panY: 0});
  Object.assign(camera, preset);
  state.panTool = false;
  applyViewportFrame();
  syncCameraControls();
  syncCameraTools();
  if (angled) {
    if (orbit.active) orbit.move(camera.angle, camera.elevation);
    queueFigure(false);
  }
}

function startViewDrag(event) {
  const view = currentViewport();
  if (!view || state.drag || event.pointerType === "touch" || ![0, 1, 2].includes(event.button)) return;
  const rect = view.svg.getBoundingClientRect();
  const pan = state.panTool || event.button !== 0 || event.shiftKey;
  state.ignoreViewClick = false;
  state.drag = {
    pointer: event.pointerId, mode: state.mode, x: event.clientX, y: event.clientY, moved: false, pan,
    origin: {...view.frame, ...state.cameras[state.mode]},
    unitsX: view.bounds.width / (rect.width * view.frame.zoom),
    unitsY: view.bounds.height / (rect.height * view.frame.zoom),
  };
  if (event.button !== 0) event.preventDefault();
}

function moveViewDrag(event) {
  const drag = state.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  if (drag.mode !== state.mode) {
    finishViewDrag(event);
    return;
  }
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  if (!drag.moved) {
    if (Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    state.ignoreViewClick = true;
    viewport.setPointerCapture(event.pointerId);
    viewport.setAttribute("data-dragging", "");
    const view = currentViewport();
    if (!drag.pan && view && state.orbitRevision === state.renderRevision) {
      drag.local = orbit.start(state.model.id, view.svg);
    }
  }
  event.preventDefault();
  if (drag.pan) {
    const frame = state.frames[drag.mode];
    frame.panX = drag.origin.panX - dx * drag.unitsX;
    frame.panY = drag.origin.panY - dy * drag.unitsY;
    applyViewportFrame();
    return;
  }
  const camera = state.cameras[drag.mode];
  const angle = ((drag.origin.angle + dx * .45 + 180) % 360 + 360) % 360 - 180;
  const elevation = Math.max(-75, Math.min(75, drag.origin.elevation - dy * .4));
  const changed = camera.angle !== Math.round(angle) || camera.elevation !== Math.round(elevation);
  if (changed) {
    Object.assign(camera, {angle: Math.round(angle), elevation: Math.round(elevation)});
    syncCameraControls();
  }
  if (drag.local && orbit.active) orbit.move(angle, elevation);
  else if (changed) queueFigure(true);
}

function finishViewDrag(event) {
  const drag = state.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  state.drag = null;
  viewport.removeAttribute("data-dragging");
  if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
  if (drag.moved && !drag.pan && drag.mode === state.mode) {
    const camera = state.cameras[drag.mode];
    if (drag.local && orbit.active) orbit.move(camera.angle, camera.elevation);
    queueFigure(false);
  }
}

function wheelViewport(event) {
  const view = currentViewport();
  if (!view || !event.deltaY || state.drag?.moved) return;
  const rect = view.svg.getBoundingClientRect();
  const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
  event.preventDefault();
  const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  zoomViewport(Math.exp(-event.deltaY * units * .0015), x, y);
}

function keyboardViewport(event) {
  const view = currentViewport();
  if (!view || event.ctrlKey || event.metaKey || event.altKey) return;
  const direction = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[event.key];
  if (direction) {
    const {frame, bounds} = view;
    event.preventDefault();
    frame.panX += direction[0] * bounds.width * .07 / frame.zoom;
    frame.panY += direction[1] * bounds.height * .07 / frame.zoom;
    applyViewportFrame();
  } else if (["+", "=", "-", "Home"].includes(event.key)) {
    event.preventDefault();
    if (event.key === "Home") resetViewport();
    else zoomViewport(event.key === "-" ? 1 / 1.2 : 1.2);
  }
}

async function importModel(file) {
  if (!file) return;
  $("open-file").disabled = true;
  showNotice(`正在读取 ${file.name}…`);
  try {
    const response = await request(`/api/model?name=${encodeURIComponent(file.name)}`, {
      method: "POST", headers: {"Content-Type": "application/octet-stream"}, body: file,
    });
    loadModel(await response.json());
    showNotice("");
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    $("open-file").disabled = false;
    $("file").value = "";
  }
}

function encodeExportChunk(chunk) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    reader.onerror = () => reject(reader.error ?? new Error("无法读取导出数据。"));
    reader.readAsDataURL(chunk);
  });
}

async function download(blob, filename) {
  if (nativeExport) {
    const token = await nativeExport.postMessage({action: "begin", filename});
    if (!token) return false;
    try {
      const chunkSize = 512 * 1024;
      for (let offset = 0; offset < blob.size; offset += chunkSize) {
        const data = await encodeExportChunk(blob.slice(offset, offset + chunkSize));
        await nativeExport.postMessage({action: "append", token, data});
      }
      await nativeExport.postMessage({action: "finish", token});
    } catch (error) {
      await nativeExport.postMessage({action: "cancel", token}).catch(() => {});
      throw error;
    }
    return true;
  }
  const url = URL.createObjectURL(blob);
  const anchor = element("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return true;
}

async function toPng(svg, scale) {
  const url = URL.createObjectURL(new Blob([svg], {type: "image/svg+xml;charset=utf-8"}));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = element("canvas");
    const {naturalWidth, naturalHeight} = image;
    // Keep tall slice grids within the browser's canvas dimensions and pixel budget.
    const zoom = Math.min(scale, 16384 / Math.max(naturalWidth, naturalHeight),
      Math.sqrt(32 * 1024 ** 2 / (naturalWidth * naturalHeight)));
    canvas.width = Math.floor(naturalWidth * zoom);
    canvas.height = Math.floor(naturalHeight * zoom);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法创建位图，请使用 SVG 或较低的分辨率。");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob((blob) => {
      if (blob) resolve({blob, reducedWidth: zoom < scale ? canvas.width : null});
      else reject(new Error("无法生成 PNG，请降低分辨率或下载 SVG。"));
    }, "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function exportFigure(format) {
  const status = $("export-status");
  status.textContent = "正在生成图形…";
  for (const button of exportButtons) button.disabled = true;
  const payload = {...options($("export-title").value), high_res: true};
  const filename = state.model.filename.replace(/\.[^.]+$/, "").replace(/[<>:"/\\|?*]/g, "_");
  const suffix = `${payload.axis}-${payload.mode}-${payload.positions.length}slices`;
  try {
    const response = await figureRequest(format === "zip" ? "bundle" : "figure", payload);
    let blob, reducedWidth;
    if (format === "zip") {
      blob = await response.blob();
    } else {
      const {svg} = await response.json();
      if (format === "svg") blob = new Blob([svg], {type: "image/svg+xml;charset=utf-8"});
      else ({blob, reducedWidth} = await toPng(svg, Number($("png-scale").value)));
    }
    const saved = await download(blob, `${filename}-${suffix}.${format}`);
    if (!saved) status.textContent = "已取消保存。";
    else if (reducedWidth) status.textContent = `PNG 已导出，长图宽度调整为 ${reducedWidth} px。`;
    else status.textContent = `${format.toUpperCase()} 导出文件已${nativeExport ? "保存" : "生成"}。`;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    for (const button of exportButtons) button.disabled = false;
  }
}

function detailNumber(value) {
  return value == null ? "—" : Number(value.toPrecision(7)).toString();
}

function detailVector(values) {
  return values.map(detailNumber).join(", ");
}

function detailRange(lo, hi) {
  return `${detailNumber(lo)} 至 ${detailNumber(hi)}`;
}

function renderDetailLabels() {
  const filter = $("detail-search").value.trim().toLowerCase();
  const onlyActive = $("detail-active").checked;
  const fragment = document.createDocumentFragment();
  let shown = 0;
  state.model.labels.forEach((name, index) => {
    const active = state.active.has(index);
    if (!name.toLowerCase().includes(filter) || (onlyActive && !active)) return;
    const data = state.model.label_details[index];
    const row = element("tr");
    const label = element("th");
    label.scope = "row";
    const swatch = element("i", "detail-swatch");
    swatch.style.background = active ? labelColor(index) : "var(--line-strong)";
    swatch.setAttribute("aria-hidden", "true");
    label.append(swatch, name);
    label.title = active ? "已选标签" : "未选标签";
    const axesRanges = "XYZ".split("").map((_, i) => detailRange(data.bounds[0][i], data.bounds[1][i]));
    const columns = [detailVector(data.center), ...axesRanges, detailVector(data.extent),
      detailNumber(data.area), data.triangles.toLocaleString("zh-CN")];
    row.append(label, ...columns.map((value) => element("td", "", value)));
    fragment.append(row);
    shown += 1;
  });
  if (!shown) {
    const row = element("tr");
    const cell = element("td", "", "没有符合条件的标签。");
    cell.colSpan = 8;
    row.append(cell);
    fragment.append(row);
  }
  $("detail-label-rows").replaceChildren(fragment);
  $("detail-count").textContent = `${shown} / ${state.model.labels.length} 个标签`;
}

function renderDetailSections() {
  const lo = bounds()[0];
  const fragment = document.createDocumentFragment();
  state.positions.forEach((position, index) => {
    const data = state.sections[index];
    const row = element("tr");
    const label = element("th", "", `${state.axis} · ${String(index + 1).padStart(2, "0")}`);
    label.scope = "row";
    const alias = sliceStyle(index).alias;
    if (alias) label.append(element("span", "section-alias", alias));
    const count = element("td");
    const button = element("button", "text-button", data ? String(data.labels) : "…");
    button.type = "button";
    button.dataset.detailSlice = String(index);
    button.disabled = !data;
    button.setAttribute("aria-label", `查看第 ${index + 1} 片相交的 ${data?.labels ?? 0} 个标签`);
    button.setAttribute("aria-pressed", String(index === state.detailSlice));
    count.append(button);
    row.append(label, element("td", "", detailNumber(position)), element("td", "", detailNumber(position - lo)),
      count, element("td", "", data ? String(data.selected) : "…"), element("td", "", data ? String(data.open) : "…"));
    fragment.append(row);
  });
  $("detail-section-rows").replaceChildren(fragment);

  const selected = state.sections[state.detailSlice];
  $("section-detail-heading").textContent = selected
    ? `第 ${state.detailSlice + 1} 片相交的标签（${selected.labels}）` : "正在计算切面相交标签…";
  const buttons = (selected?.indices || []).map((index) => {
    const button = element("button", "text-button", state.model.labels[index]);
    button.type = "button";
    button.dataset.inspectLabel = String(index);
    button.title = `查看 ${state.model.labels[index]} 的坐标`;
    if (state.active.has(index)) button.style.borderColor = labelColor(index);
    return button;
  });
  $("detail-section-labels").replaceChildren(...buttons);
}

function selectInspector(panel) {
  for (const tab of inspectorTabs) tab.setAttribute("aria-pressed", String(tab.dataset.inspector === panel));
  $("inspect-labels").hidden = panel !== "labels";
  $("inspect-sections").hidden = panel !== "sections";
}

function openDetails() {
  const {filename, triangles, up, fbx_unit_scale: unitScale} = state.model;
  const source = [filename, `${triangles.toLocaleString("zh-CN")} 个三角面`];
  if (up) source.push(`${up} 为场景上轴`);
  if (unitScale != null) source.push(`FBX 单位比例 ${detailNumber(unitScale)}`);
  $("details-source").textContent = source.join(" · ");
  $("model-bounds").replaceChildren(..."XYZ".split("").map((axis) => {
    const box = element("div");
    box.append(element("dt", "", axis), element("dd", "", detailRange(...bounds(axis)) + " u"));
    return box;
  }));
  renderDetailLabels();
  renderDetailSections();
  $("labels-export-status").hidden = true;
  $("details-dialog").showModal();
}

async function exportCoordinates() {
  const status = $("labels-export-status");
  const button = $("download-labels");
  status.hidden = false;
  status.textContent = "正在生成坐标表…";
  button.disabled = true;
  try {
    const response = await figureRequest("labels", {id: state.model.id});
    const filename = state.model.filename.replace(/\.[^.]+$/, "").replace(/[<>:"/\\|?*]/g, "_");
    const saved = await download(await response.blob(), `${filename}-label-coordinates.csv`);
    status.textContent = saved ? `标签坐标 CSV 已${nativeExport ? "保存" : "生成"}。` : "已取消保存。";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

$("open-file").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", () => importModel($("file").files[0]));
$("label-search").addEventListener("input", renderLabels);
$("all-labels").addEventListener("click", () => {
  applyLabelSelection(filteredIndices(), true);
  renderLabels();
  scheduleFigure();
});
$("no-labels").addEventListener("click", () => {
  applyLabelSelection(filteredIndices(), false);
  renderLabels();
  scheduleFigure();
});
$("palette").addEventListener("change", (event) => applyPalette(event.target.value));
$("open-palette").addEventListener("click", () => {
  $("palette-status").textContent = "";
  $("palette-name").value = "";
  $("palette-dialog").showModal();
});
$("save-palette").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = $("palette-name").value.trim();
  if (!name) return;
  const key = `custom:${name}`;
  const group = {name, base: state.palette, colors: {...state.colors}};
  try {
    persistPalettes({...state.saved, [key]: group});
    state.paletteKey = key;
    renderPalettes();
    $("palette-status").textContent = `已保存「${name}」。`;
  } catch {
    $("palette-status").textContent = "浏览器无法保存本地颜色方案。";
  }
});
$("delete-palette").addEventListener("click", () => {
  const saved = {...state.saved};
  delete saved[state.paletteKey];
  try {
    persistPalettes(saved);
    applyPalette("atlas");
    $("palette-status").textContent = "自定义方案已删除。";
  } catch {
    $("palette-status").textContent = "浏览器无法更新本地颜色方案。";
  }
});
$("apply-color").addEventListener("click", () => {
  const scope = $("color-scope").value;
  const indices = scope === "search" ? filteredIndices() : scope === "active" ? [...state.active] : state.model.labels.map((_, i) => i);
  for (const index of indices) state.colors[index] = $("batch-color").value;
  renderSwatches();
  renderLabels();
  scheduleFigure();
  $("palette-status").textContent = indices.length ? `已为 ${indices.length} 个标签上色。` : "当前范围没有组织标签。";
});

for (const [id, decoration] of [["opacity", "%"], ["spacing", "×"], ["angle", "°"], ["elevation", "°"]]) {
  const camera = id === "angle" || id === "elevation";
  $(id).addEventListener("input", () => {
    $(`${id}-value`).textContent = $(id).value + decoration;
    if (camera) {
      const view = state.cameras[state.mode];
      if (view) view[id] = Number($(id).value);
    } else {
      if (id === "spacing" && state.mode in state.spacing) state.spacing[state.mode] = Number($(id).value);
      scheduleFigure();
    }
  });
  if (camera) $(id).addEventListener("change", scheduleFigure);
}
for (const id of ["outline", "guides", "legend", "xray", "slice-edges", "model-color-scope"]) {
  $(id).addEventListener("change", scheduleFigure);
}
$("theme").addEventListener("change", () => {
  syncOcclusionFill();
  scheduleFigure();
});
$("occlusion").addEventListener("change", () => {
  syncSpacingControl();
  scheduleFigure();
});
$("occlusion-fill").addEventListener("input", (event) => {
  state.occlusionFill = event.target.value;
  $("reset-occlusion-fill").disabled = false;
  scheduleFigure();
});
$("reset-occlusion-fill").addEventListener("click", () => {
  state.occlusionFill = null;
  syncOcclusionFill();
  scheduleFigure();
});

$("open-slice-styles").addEventListener("click", openSliceStyles);
$("slice-style-alias").addEventListener("change", saveSliceAlias);
$("slice-style-alias").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  saveSliceAlias();
});
$("finish-slice-styles").addEventListener("click", saveSliceAlias);
$("slice-styles-dialog").addEventListener("cancel", saveSliceAlias);
$("slice-style-target").addEventListener("change", () => {
  saveSliceAlias();
  state.styleSlice = Number($("slice-style-target").value);
  renderSliceStyle();
});
$("slice-custom-labels").addEventListener("change", () => {
  const index = state.styleSlice;
  const labels = $("slice-custom-labels").checked ? effectiveSliceLabels(index) : null;
  setSliceStyle(index, {labels});
  renderSliceStyle();
});
$("slice-style-edges").addEventListener("change", () => {
  const value = $("slice-style-edges").value;
  setSliceStyle(state.styleSlice, {edges: value === "" ? null : value === "on"});
});
$("slice-style-all").addEventListener("click", () => {
  setSliceStyle(state.styleSlice, {labels: new Set(state.sections[state.styleSlice].indices)});
  renderSliceStyle();
});
$("slice-style-none").addEventListener("click", () => {
  setSliceStyle(state.styleSlice, {labels: new Set()});
  renderSliceStyle();
});

$("locator").addEventListener("change", () => {
  const value = $("locator").value;
  state.locator = value === "all" ? "all" : value === "" ? null : state.positions[Number(value)];
  $("slice-match").hidden = true;
  syncSpacingControl();
  focusTextureView(true);
  syncCameraTools();
  scheduleFigure();
});
for (const button of modes) button.addEventListener("click", () => {
  state.mode = button.dataset.mode;
  focusTextureView(true);
  syncMode();
  scheduleFigure();
});
for (const button of axes) button.addEventListener("click", () => {
  if (state.axis !== button.dataset.axis && typeof state.locator === "number") state.locator = undefined;
  state.axis = button.dataset.axis;
  for (const axisButton of axes) axisButton.setAttribute("aria-pressed", String(axisButton === button));
  positionError("");
  setPositions(state.axisPositions[state.axis] || makeSamples(5));
  focusTextureView(true);
});
$("distance").addEventListener("change", () => {
  positionError("");
  renderStrip();
  updateSectionStats();
  scheduleFigure();
});
for (const button of document.querySelectorAll("[data-samples]")) {
  button.addEventListener("click", () => {
    positionError("");
    setPositions(makeSamples(Number(button.dataset.samples)));
  });
}
$("open-sampling").addEventListener("click", openSampling);
for (const id of ["sampling-start", "sampling-end", "sampling-count"]) {
  $(id).addEventListener("input", refreshSampling);
}
$("sampling-reset").addEventListener("click", () => {
  fillSamplingRange(bounds());
  refreshSampling();
});
$("sampling-positions").addEventListener("change", (event) => {
  const input = event.target;
  if (input.dataset.sampleIndex === undefined) return;
  const index = Number(input.dataset.sampleIndex);
  const {picked} = state.samplingDraft;
  if (!input.checked) picked.delete(index);
  else if (picked.size < state.maxSlices) picked.add(index);
  updateSamplingSelection();
});
$("sampling-select-group").addEventListener("click", () => {
  const {grid, picked, page} = state.samplingDraft;
  const selectAll = grid.count <= state.maxSlices;
  const first = selectAll ? 0 : page * samplingPageSize;
  const end = selectAll ? grid.count : Math.min(grid.count, first + samplingPageSize);
  for (let index = first; index < end; index++) {
    picked.add(index);
  }
  updateSamplingSelection();
});
$("sampling-clear").addEventListener("click", () => {
  state.samplingDraft.picked.clear();
  updateSamplingSelection();
});
for (const [id, direction] of [["sampling-prev", -1], ["sampling-next", 1]]) {
  $(id).addEventListener("click", () => {
    state.samplingDraft.page += direction;
    renderSamplingPage();
  });
}
function jumpToSamplePage() {
  const jump = $("sampling-jump");
  const {grid} = state.samplingDraft;
  const index = Number(jump.value) - 1;
  if (!Number.isSafeInteger(index) || index < 0 || index >= grid.count) {
    jump.reportValidity();
    return;
  }
  state.samplingDraft.page = Math.floor(index / samplingPageSize);
  renderSamplingPage();
}
$("sampling-jump").addEventListener("change", jumpToSamplePage);
$("sampling-jump").addEventListener("keydown", (event) => {
  if (event.key === "Enter") jumpToSamplePage();
});
$("sampling-apply").addEventListener("click", () => {
  const {grid, picked} = state.samplingDraft;
  state.samplingRanges[state.axis] = grid;
  positionError("");
  setPositions([...picked].map((index) => sampleAt(grid, index)));
  $("sampling-dialog").close();
});
$("position").addEventListener("input", () => positionError(""));
$("position-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const inputs = $("position").value.split(/[\s,，、;；]+/).filter(Boolean).map(parseCoordinate);
  if (!inputs.length || inputs.some(Number.isNaN)) {
    positionError("请输入一个或多个有效数字。");
    return;
  }
  const limits = workingBounds();
  const [lo, hi] = limits;
  const grid = state.samplingRanges[state.axis];
  const precision = samplePrecision(grid);
  const values = inputs.map((value) => boundedPosition(value, limits, precision));
  if (values.some(Number.isNaN)) {
    positionError(`请输入 ${formatPosition(lo)} 至 ${formatPosition(hi)} u 之间的位置。`);
    return;
  }
  const replacing = event.submitter?.value === "replace";
  const positions = replacing ? [] : [...state.positions];
  const tolerance = Math.min(coordinateTolerance(lo, hi), grid?.step ? grid.step / 4 : Infinity);
  for (const position of values) {
    if (!positions.some((old) => Math.abs(old - position) <= tolerance)) positions.push(position);
  }
  if (positions.length > state.maxSlices) {
    positionError(`每张图最多 ${state.maxSlices} 片，请先移除部分切片。`);
    return;
  }
  if (!replacing && positions.length === state.positions.length) {
    positionError("这些位置已在切片列表中。");
    return;
  }
  $("position").value = "";
  positionError("");
  setPositions(positions);
});
$("slice-list").addEventListener("click", (event) => {
  const button = event.target.closest("[data-remove]");
  if (!button || state.positions.length <= 1) return;
  const index = Number(button.dataset.remove);
  setPositions(state.positions.filter((_, i) => i !== index));
  const neighbors = $("slice-list").querySelectorAll("[data-remove]:not(:disabled)");
  (neighbors[Math.min(index, neighbors.length - 1)] || $("position")).focus();
});
viewport.addEventListener("pointerdown", startViewDrag);
viewport.addEventListener("pointermove", moveViewDrag);
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
  viewport.addEventListener(type, finishViewDrag);
}
viewport.addEventListener("pointerleave", (event) => {
  if (state.drag && !state.drag.moved) finishViewDrag(event);
});
viewport.addEventListener("contextmenu", (event) => {
  if (currentViewport()) event.preventDefault();
});
viewport.addEventListener("wheel", wheelViewport, {passive: false});
viewport.addEventListener("keydown", keyboardViewport);
viewport.addEventListener("keydown", (event) => {
  const index = event.target.dataset.editTextures;
  if (index === undefined || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  openSliceTextures(Number(index));
});
fullscreenButton.addEventListener("click", toggleViewerFullscreen);
document.addEventListener("fullscreenchange", () => {
  if (viewer.hasAttribute("data-fullscreen") || document.fullscreenElement === viewer) syncViewerFullscreen();
});
fullscreenDialog.addEventListener("close", () => {
  viewerHome.insertBefore(viewer, viewerNeighbor);
  syncViewerFullscreen();
});
$("zoom-in").addEventListener("click", () => zoomViewport(1.2));
$("zoom-out").addEventListener("click", () => zoomViewport(1 / 1.2));
$("drag-pan").addEventListener("click", () => {
  state.panTool = !state.panTool;
  syncCameraTools();
});
$("reset-view").addEventListener("click", resetViewport);
$("texture-view").addEventListener("click", () => {
  focusTextureView();
  Object.assign(state.frames[state.mode], {zoom: 1, panX: 0, panY: 0});
  applyViewportFrame();
  scheduleFigure();
});
viewport.addEventListener("click", (event) => {
  const texturePanel = event.target.closest("[data-grid-slice]");
  if (texturePanel) {
    openSliceTextures(Number(texturePanel.dataset.gridSlice));
    return;
  }
  if (state.ignoreViewClick) {
    state.ignoreViewClick = false;
    return;
  }
  if (state.mode !== "model" || viewport.hasAttribute("aria-busy")) return;
  const region = event.target.closest("[data-region-index]");
  const plane = region?.closest("[data-slice-index]");
  if (!plane) return;
  const index = Number(region.dataset.regionIndex);
  const slice = Number(plane.dataset.sliceIndex);
  const caption = `${state.model.labels[index]} · 第 ${slice + 1} 片`;
  $("slice-match").textContent = caption;
  $("slice-match").title = caption;
  $("slice-match").hidden = false;
  applyLabelSelection([index], true);
  renderLabels();
  scheduleFigure();
});
$("open-export").addEventListener("click", () => {
  $("export-status").textContent = "";
  $("export-dialog").showModal();
});
$("open-details").addEventListener("click", openDetails);
$("detail-search").addEventListener("input", renderDetailLabels);
$("detail-active").addEventListener("change", renderDetailLabels);
$("download-labels").addEventListener("click", exportCoordinates);
for (const button of inspectorTabs) button.addEventListener("click", () => selectInspector(button.dataset.inspector));
$("detail-section-rows").addEventListener("click", (event) => {
  const chosen = event.target.closest("[data-detail-slice]");
  if (!chosen) return;
  state.detailSlice = Number(chosen.dataset.detailSlice);
  renderDetailSections();
  $("detail-section-rows").querySelector(`[data-detail-slice="${state.detailSlice}"]`).focus();
});
$("detail-section-labels").addEventListener("click", (event) => {
  const chosen = event.target.closest("[data-inspect-label]");
  if (!chosen) return;
  $("detail-search").value = state.model.labels[Number(chosen.dataset.inspectLabel)];
  $("detail-active").checked = false;
  selectInspector("labels");
  renderDetailLabels();
  $("detail-search").focus();
});
for (const button of exportButtons) button.addEventListener("click", () => exportFigure(button.dataset.export));
for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => $(button.dataset.close).close());
}

async function start() {
  try {
    const response = await request("/api/start");
    const config = await response.json();
    state.palettes = config.palettes;
    state.maxSlices = config.max_slices;
    state.occlusionFillDefaults = config.occlusion_fill_defaults ?? {};
    syncOcclusionFill();
    if (config.model) loadModel(config.model);
    else emptyPreview("导入 FBX 或 OBJ 模型开始切片。");
  } catch (error) {
    emptyPreview("无法读取本地工作台。");
    showNotice(error.message, true);
  }
}

start();
