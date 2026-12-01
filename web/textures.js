"use strict";

const svgNamespace = "http://www.w3.org/2000/svg";
const maxSliceTextures = 16;
const maxTextureBytes = 16 * 1024 * 1024;

function textureSvg(tag, attributes) {
  const node = document.createElementNS(svgNamespace, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function textureUrl(modelId, asset) {
  return `/api/texture?id=${encodeURIComponent(modelId)}${asset ? `&asset=${encodeURIComponent(asset)}` : ""}`;
}

function releaseTexture(modelId, asset) {
  request(textureUrl(modelId, asset), {method: "DELETE"}).catch(() => {});
}

function addTextureButtons(svg, counts, label) {
  svg.setAttribute("role", "group");
  for (const panel of svg.querySelectorAll("[data-grid-slice]")) {
    const index = Number(panel.dataset.gridSlice);
    const count = counts[index];
    const [right, top] = panel.dataset.gridButton.split(" ").map(Number);
    const [x, y, width, height] = panel.dataset.gridCard.split(" ").map(Number);
    panel.append(textureSvg("rect", {x, y, width, height, fill: "transparent", class: "grid-texture-hit"}));
    const button = textureSvg("g", {
      class: "grid-texture-button", role: "button", tabindex: "0", "data-edit-textures": index,
      "aria-label": `${label(index)} · ${count ? `编辑 ${count} 张贴图` : "添加贴图"}`,
      transform: `translate(${right - 62} ${top})`,
    });
    const title = textureSvg("title", {});
    title.textContent = count ? `编辑 ${count} 张贴图` : "添加贴图";
    const caption = textureSvg("text", {x: 31, y: 16, "text-anchor": "middle"});
    caption.textContent = count ? `贴图 ${count}` : "＋ 贴图";
    button.append(title, textureSvg("rect", {width: 62, height: 24, rx: 5}), caption);
    panel.append(button);
  }
}

function textureFit(item, limits) {
  const [left, right, bottom, top] = limits;
  const angle = item.rotation * Math.PI / 180;
  const c = Math.abs(Math.cos(angle));
  const s = Math.abs(Math.sin(angle));
  const horizontal = c * item.ratio + s;
  const vertical = s * item.ratio + c;
  return {horizontal, vertical, height: Math.min((right - left) / horizontal, (top - bottom) / vertical)};
}

function fitTexture(item, limits, fraction) {
  const [left, right, bottom, top] = limits;
  const fit = textureFit(item, limits);
  item.height = fit.height * fraction;
  item.width = item.height * item.ratio;
  const halfU = item.height * fit.horizontal / 2;
  const halfV = item.height * fit.vertical / 2;
  item.u = Math.max(left + halfU, Math.min(item.u, right - halfU));
  item.v = Math.max(bottom + halfV, Math.min(item.v, top - halfV));
}

class SliceTextureEditor {
  constructor() {
    this.dialog = $("texture-dialog");
    this.stage = $("texture-stage");
    this.select = $("texture-item");
    this.file = $("texture-file");
    this.status = $("texture-status");
    this.dialog.addEventListener("close", () => this.cleanUp());
    this.dialog.addEventListener("cancel", (event) => {
      if (this.edit?.pending) event.preventDefault();
    });
    $("add-texture").addEventListener("click", () => this.file.click());
    $("apply-textures").addEventListener("click", () => this.apply());
    this.file.addEventListener("change", () => {
      const file = this.file.files[0];
      this.file.value = "";
      if (file) this.addFile(file);
    });
    this.select.addEventListener("change", () => this.choose(Number(this.select.value)));
    $("remove-texture").addEventListener("click", () => {
      const edit = this.edit;
      edit.items.splice(edit.selected, 1);
      edit.selected = Math.min(edit.selected, edit.items.length - 1);
      edit.dirty = true;
      this.setStatus("");
      this.rebuild();
      ($(edit.items.length ? "texture-item" : "add-texture")).focus();
    });
    for (const id of ["size", "rotation", "opacity"]) {
      $(`texture-${id}`).addEventListener("input", (event) => this.adjust(id, Number(event.target.value)));
    }
    this.stage.addEventListener("dragover", (event) => {
      if (event.dataTransfer.types.includes("Files")) {
        event.preventDefault();
        this.stage.setAttribute("data-drop", "");
      }
    });
    this.stage.addEventListener("dragleave", (event) => {
      if (!this.stage.contains(event.relatedTarget)) this.stage.removeAttribute("data-drop");
    });
    this.stage.addEventListener("drop", (event) => {
      event.preventDefault();
      this.stage.removeAttribute("data-drop");
      const file = event.dataTransfer.files[0];
      if (file) this.addFile(file, this.point(event));
    });
  }

  open({modelId, panel, title, theme, items, commit, restoreFocus}) {
    if (this.edit) return;
    const limits = panel.dataset.gridLimits.split(" ").map(Number);
    const [zoom, tx, ty] = panel.dataset.gridTransform.split(" ").map(Number);
    const [left, right, bottom, top] = limits;
    const width = (right - left) * zoom;
    const height = (top - bottom) * zoom;
    const svg = textureSvg("svg", {
      viewBox: `${left * zoom + tx} ${ty - top * zoom} ${width} ${height}`,
      width, height, tabindex: "0", role: "group", "aria-label": "切片贴图画布", "aria-describedby": "texture-hint",
    });
    const art = panel.querySelector("[data-grid-art]").cloneNode(true);
    for (const image of art.querySelectorAll("[data-layer=slice-texture]")) image.remove();
    const layer = textureSvg("g", {});
    svg.append(art, layer);
    this.edit = {
      modelId, limits, zoom, tx, ty, svg, layer, commit, restoreFocus,
      items: items.map((item) => ({...item})), selected: items.length - 1,
      assets: new Set(items.map((item) => item.asset)), initial: new Set(items.map((item) => item.asset)),
    };
    svg.addEventListener("pointerdown", (event) => this.startDrag(event));
    svg.addEventListener("pointermove", (event) => this.moveDrag(event));
    svg.addEventListener("lostpointercapture", () => {
      if (this.edit?.svg === svg) this.edit.drag = null;
    });
    svg.addEventListener("keydown", (event) => this.nudge(event));
    this.stage.dataset.theme = theme;
    this.stage.replaceChildren(svg);
    $("texture-slice").textContent = title;
    this.setStatus("");
    this.rebuild();
    this.dialog.showModal();
    $(items.length ? "texture-item" : "add-texture").focus();
  }

  setStatus(text, error = false) {
    this.status.textContent = text;
    this.status.toggleAttribute("data-error", error);
  }

  syncControls() {
    const {items, selected, pending, dirty} = this.edit;
    const item = items[selected];
    $("add-texture").disabled = Boolean(pending) || items.length >= maxSliceTextures;
    $("apply-textures").disabled = Boolean(pending) || !dirty;
    $("cancel-textures").disabled = Boolean(pending);
    $("texture-adjustments").hidden = !item;
    $("texture-adjustments").disabled = Boolean(pending);
    if (!item) return;
    this.select.value = String(selected);
    const size = 100 * item.height / textureFit(item, this.edit.limits).height;
    for (const [name, value, display] of [
      ["size", Number(size.toFixed(1)), `${fmt(item.width, 4)} u`],
      ["rotation", item.rotation, `${item.rotation}°`],
      ["opacity", Math.round(item.opacity * 100), `${Math.round(item.opacity * 100)}%`],
    ]) {
      $(`texture-${name}`).value = value;
      $(`texture-${name}-value`).textContent = display;
    }
  }

  rebuild() {
    const {items, layer, modelId} = this.edit;
    this.select.replaceChildren(...items.map((item, index) => {
      const option = element("option", "", item.name);
      option.value = index;
      return option;
    }));
    const box = {x: -.5, y: -.5, width: 1, height: 1};
    this.edit.groups = items.map((item, index) => {
      const group = textureSvg("g", {});
      group.append(
        textureSvg("image", {...box, href: textureUrl(modelId, item.asset), preserveAspectRatio: "none",
          opacity: item.opacity, "pointer-events": "none"}),
        textureSvg("rect", {...box, fill: "transparent", class: "texture-image-hit", "data-texture-index": index}),
      );
      return group;
    });
    this.edit.outline = textureSvg("g", {"pointer-events": "none"});
    for (let i = 0; i < 2; i++) this.edit.outline.append(textureSvg("rect", {...box, class: "texture-selection"}));
    layer.replaceChildren(...this.edit.groups, this.edit.outline);
    this.paint();
    this.syncControls();
  }

  paint() {
    const {items, groups, selected, outline, zoom, tx, ty} = this.edit;
    items.forEach((item, index) => {
      const angle = item.rotation * Math.PI / 180;
      const c = Math.cos(angle) * zoom;
      const s = Math.sin(angle) * zoom;
      const matrix = `matrix(${c * item.width} ${s * item.width} ${-s * item.height} ${c * item.height} ${tx + item.u * zoom} ${ty - item.v * zoom})`;
      groups[index].setAttribute("transform", matrix);
      groups[index].firstElementChild.setAttribute("opacity", item.opacity);
      if (index === selected) outline.setAttribute("transform", matrix);
    });
    outline.style.display = selected < 0 ? "none" : "";
  }

  choose(index) {
    this.edit.selected = index;
    this.paint();
    this.syncControls();
  }

  adjust(field, value) {
    const edit = this.edit;
    const item = edit.items[edit.selected];
    if (field === "rotation") item.rotation = value;
    if (field === "opacity") item.opacity = value / 100;
    const fraction = field === "size" ? value / 100 : Math.min(1, item.height / textureFit(item, edit.limits).height);
    fitTexture(item, edit.limits, fraction);
    this.change();
  }

  point(event) {
    const {svg, zoom, tx, ty} = this.edit;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());
    return [(point.x - tx) / zoom, (ty - point.y) / zoom];
  }

  startDrag(event) {
    const edit = this.edit;
    const index = event.target.dataset.textureIndex;
    if (index === undefined || event.button !== 0 || edit.pending || edit.drag) return;
    event.preventDefault();
    edit.svg.focus({preventScroll: true});
    this.choose(Number(index));
    const item = edit.items[edit.selected];
    const [u, v] = this.point(event);
    edit.drag = {pointer: event.pointerId, du: item.u - u, dv: item.v - v};
    edit.svg.setPointerCapture(event.pointerId);
  }

  moveDrag(event) {
    const drag = this.edit.drag;
    if (!drag || drag.pointer !== event.pointerId) return;
    const [u, v] = this.point(event);
    this.move(u + drag.du, v + drag.dv);
  }

  nudge(event) {
    const direction = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1]}[event.key];
    const {items, selected, zoom, pending} = this.edit;
    if (!direction || selected < 0 || pending || event.altKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    const item = items[selected];
    const step = (event.shiftKey ? 8 : 1) / zoom;
    this.move(item.u + direction[0] * step, item.v + direction[1] * step);
  }

  move(u, v) {
    const {items, selected, limits} = this.edit;
    const item = items[selected];
    const fraction = item.height / textureFit(item, limits).height;
    Object.assign(item, {u, v});
    fitTexture(item, limits, fraction);
    this.change();
  }

  change() {
    this.edit.dirty = true;
    this.paint();
    this.syncControls();
  }

  async addFile(file, point) {
    const edit = this.edit;
    if (!edit || edit.pending) return;
    if (edit.items.length >= maxSliceTextures) {
      this.setStatus(`每片最多添加 ${maxSliceTextures} 张图片。`, true);
      return;
    }
    if (!file.size || file.size > maxTextureBytes) {
      this.setStatus("请选择不超过 16 MB 的 PNG 或 JPG 图片。", true);
      return;
    }
    edit.pending = true;
    this.syncControls();
    this.setStatus("正在读取图片…");
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode().catch(() => { throw new Error("无法读取图片，请选择有效的 PNG 或 JPG 文件。"); });
      if (this.edit !== edit || !this.dialog.open) return;
      const response = await request(textureUrl(edit.modelId), {method: "POST", body: file});
      const {asset} = await response.json();
      if (this.edit !== edit || !this.dialog.open) {
        releaseTexture(edit.modelId, asset);
        return;
      }
      edit.assets.add(asset);
      const [left, right, bottom, top] = edit.limits;
      const [u, v] = point ?? [(left + right) / 2, (bottom + top) / 2];
      const item = {asset, name: file.name, ratio: image.naturalWidth / image.naturalHeight,
        u, v, rotation: 0, opacity: 1};
      fitTexture(item, edit.limits, .25);
      edit.items.push(item);
      edit.selected = edit.items.length - 1;
      edit.dirty = true;
      this.setStatus("");
      this.rebuild();
    } catch (error) {
      if (this.edit === edit) this.setStatus(error.message, true);
    } finally {
      URL.revokeObjectURL(url);
      edit.pending = false;
      if (this.edit === edit) this.syncControls();
    }
  }

  apply() {
    const edit = this.edit;
    edit.commit(edit.items);
    edit.keep = new Set(edit.items.map((item) => item.asset));
    this.dialog.close();
  }

  cleanUp() {
    const edit = this.edit;
    if (!edit) return;
    const keep = edit.keep ?? edit.initial;
    for (const asset of edit.assets) {
      if (!keep.has(asset)) releaseTexture(edit.modelId, asset);
    }
    this.edit = null;
    this.stage.replaceChildren();
    edit.restoreFocus();
  }
}
