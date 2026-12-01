"""Compose SVG figures from exact mesh/plane intersections."""
from __future__ import annotations

import csv
from colorsys import hls_to_rgb, rgb_to_hls
from dataclasses import dataclass, replace
from html import escape
from io import BytesIO, StringIO
import math
import re
from textwrap import wrap
from typing import Literal
from zipfile import ZIP_DEFLATED, ZipFile

import numpy as np

from mesh import AXES, MAX_SLICES
from surface import camera_basis


PALETTES = {
    "atlas": ["#43a891", "#7769b9", "#dfa04d", "#568bc8", "#cf718e", "#80a45c",
              "#62a8b6", "#b088c9", "#d28257", "#528f79", "#bd669e", "#abb452"],
    "mineral": ["#5085a7", "#5baa98", "#6677b9", "#933e87", "#38a3b5", "#a3b66c",
                "#6d91aa", "#7e65aa", "#417f79", "#d996ab", "#5a6ca2", "#82975d"],
    "histology": ["#a55c8c", "#df829d", "#775895", "#e7a589", "#6584a3", "#ca607a",
                  "#aaa2c3", "#ac754f", "#905fb2", "#60a99a", "#d381aa", "#866679"],
    "bright": ["#238b72", "#6055bd", "#e69b21", "#357cd3", "#d94b83", "#689e38",
               "#24a6b6", "#9d61cd", "#df764c", "#32897b", "#bf548d", "#a2a924"],
}
FRAME_COLORS = ["#319989", "#688ec3", "#9b78bc", "#d2915c", "#c56c93", "#75a77c"]
THEMES = {
    "paper": dict(bg="#f8faf6", text="#203b37", muted="#496862", line="#a6b9b0", pane="#edf5f1", dot="#b5c9bc"),
    "white": dict(bg="#ffffff", text="#1c2f2b", muted="#48645d", line="#a8bab3", pane="#edf5f1", dot="#bacbc0"),
    "ink": dict(bg="#172827", text="#edf9f2", muted="#aecbc0", line="#577570", pane="#213d37", dot="#47615b"),
    "transparent": dict(bg="none", text="#203b37", muted="#496862", line="#a6b9b0", pane="#edf5f1", dot="#b5c9bc"),
}
OCCLUSION_FILL_DEFAULTS = {theme: "#435354" if theme == "ink" else "#dfe4e3" for theme in THEMES}
HEX_COLOR = re.compile(r"#[0-9a-fA-F]{6}\Z")
MAX_SLICE_ALIAS = 32


def palette_colors(name, count):
    palette = PALETTES[name]
    colors = list(palette[:count])
    for index in range(len(palette), count):
        cycle, base = divmod(index, len(palette))
        color = palette[base]
        h, l, s = rgb_to_hls(*(int(color[i:i+2], 16) / 255 for i in (1, 3, 5)))
        hue = (h + ((cycle * .61803398875) % 1 - .5) * .074) % 1
        lightness = max(.36, min(.75, l + ((cycle * .41421356) % 1 - .5) * .20))
        saturation = max(.30, min(.79, s + ((cycle * .73205081) % 1 - .5) * .24))
        colors.append("#" + "".join(f"{round(channel * 255):02x}"
                                   for channel in hls_to_rgb(hue, lightness, saturation)))
    return colors


def number(value, minimum, maximum, label):
    value = float(value)
    if not math.isfinite(value) or not minimum <= value <= maximum:
        raise ValueError(f"{label}超出范围。")
    return value


def display(value):
    return format(float(value), ".7g").replace("-", "−")


def coordinate(value):
    return format(float(value), ".12g")


def selected_labels(values, count):
    if not isinstance(values, list) or any(type(i) is not int or not 0 <= i < count for i in values):
        raise ValueError("标签选择无效。")
    return frozenset(values)


@dataclass(frozen=True)
class SliceStyle:
    active: frozenset
    edges: bool
    alias: str = ""


@dataclass(frozen=True)
class Texture:
    href: str
    u: float
    v: float
    width: float
    height: float
    rotation: float
    opacity: float

    def matrix(self, project):
        angle = math.radians(self.rotation)
        c, s = math.cos(angle), math.sin(angle)
        x, y = project(self.u, self.v)
        x_right, y_right = project(self.u + c * self.width, self.v - s * self.width)
        x_down, y_down = project(self.u - s * self.height, self.v - c * self.height)
        return x_right - x, y_right - y, x_down - x, y_down - y, x, y


def parse_textures(raw, model, axis, positions, href):
    if not isinstance(raw, list) or len(raw) > len(positions) or (raw and href is None):
        raise ValueError("切片贴图设置无效。")
    if not raw:
        return ()
    left, right, bottom, top = plane_extents(model, axis)
    span = max(right - left, top - bottom)
    images = {}
    for entry in raw:
        position = number(entry.get("position"), positions[0], positions[-1], "贴图切片坐标")
        items = entry.get("items")
        if position not in positions or position in images or not isinstance(items, list) or len(items) > 16:
            raise ValueError("切片贴图设置无效。")
        placements = []
        for item in items:
            asset = item.get("asset")
            if not isinstance(asset, str) or not re.fullmatch(r"[0-9a-f]{32}", asset):
                raise ValueError("贴图文件无效。")
            placements.append(Texture(
                href(asset),
                number(item.get("u"), left, right, "贴图横向位置"),
                number(item.get("v"), bottom, top, "贴图纵向位置"),
                number(item.get("width"), 0, span, "贴图宽度"),
                number(item.get("height"), 0, span, "贴图高度"),
                number(item.get("rotation"), -180, 180, "贴图旋转角度"),
                number(item.get("opacity"), 0, 1, "贴图不透明度"),
            ))
        images[position] = tuple(placements)
    return tuple(images.get(position, ()) for position in positions)


@dataclass(frozen=True)
class Options:
    axis: str
    positions: tuple
    active: frozenset
    colors: tuple
    slice_styles: tuple[SliceStyle, ...]
    model_colors: bool
    opacity: float
    mode: str
    theme: str
    spacing: float
    angle: float
    elevation: float
    outline: bool
    locator: int | Literal["all"] | None
    xray: bool
    occlusion: bool
    occlusion_fill: str
    guides: bool
    legend: bool
    distance: str
    title: str
    high_res: bool
    interactive: bool
    textures: tuple[tuple[Texture, ...], ...] = ()

    @classmethod
    def parse(cls, raw, model, texture_href=None):
        axis = raw.get("axis", "Z")
        if axis not in AXES:
            raise ValueError("请选择 X、Y 或 Z 方向。")
        a = AXES[axis][0]
        lo, hi = model.bounds[:, a]
        positions = raw.get("positions")
        if not isinstance(positions, list) or not 1 <= len(positions) <= MAX_SLICES:
            raise ValueError(f"请选择 1 到 {MAX_SLICES} 个切片。")
        positions = tuple(sorted({number(pos, lo, hi, "切片坐标") for pos in positions}))
        count = len(model.meshes)
        active = selected_labels(raw.get("active", list(range(count))), count)
        default_style = SliceStyle(active, raw.get("slice_edges", True) is True)
        styles = raw.get("slice_styles", [])
        if not isinstance(styles, list) or len(styles) > len(positions):
            raise ValueError("逐片设置无效。")
        by_position = {}
        for style in styles:
            if not isinstance(style, dict) or "position" not in style:
                raise ValueError("逐片设置缺少切片位置。")
            position = number(style["position"], lo, hi, "切片坐标")
            if position not in positions or position in by_position:
                raise ValueError("逐片设置的切片位置无效。")
            labels = selected_labels(style["labels"], count) if "labels" in style else active
            edges = style.get("edges", default_style.edges)
            if type(edges) is not bool:
                raise ValueError("切片标签边框设置无效。")
            alias = style.get("alias", "")
            if not isinstance(alias, str) or len(alias.strip()) > MAX_SLICE_ALIAS or any(
                ord(char) < 32 or "\ud800" <= char <= "\udfff" or char in "\ufffe\uffff" for char in alias
            ):
                raise ValueError(f"切片别名需使用单行文字，最多 {MAX_SLICE_ALIAS} 个字符。")
            by_position[position] = SliceStyle(labels, edges, alias.strip())
        palette = raw.get("palette", "atlas")
        base_colors = palette_colors(palette if palette in PALETTES else "atlas", len(model.meshes))
        custom = raw.get("colors", {})
        if not isinstance(custom, dict):
            raise ValueError("自定义颜色需要有效的标签与色值。")
        for i, color in enumerate(base_colors):
            value = custom.get(str(i), color)
            if not isinstance(value, str) or not HEX_COLOR.fullmatch(value):
                raise ValueError("请输入六位十六进制色值。")
            base_colors[i] = value
        mode = raw.get("mode", "stack")
        theme = raw.get("theme", "paper")
        distance = raw.get("distance", "absolute")
        if mode not in ("model", "stack", "grid", "overlay") or theme not in THEMES or distance not in ("absolute", "relative"):
            raise ValueError("图形设置无效。")
        occlusion_fill = raw.get("occlusion_fill")
        if occlusion_fill is None:
            occlusion_fill = OCCLUSION_FILL_DEFAULTS[theme]
        if not isinstance(occlusion_fill, str) or not HEX_COLOR.fullmatch(occlusion_fill):
            raise ValueError("空白填充色需要六位十六进制色值。")
        locator = raw.get("locator", 0)
        if locator != "all" and locator is not None and (type(locator) is not int or not 0 <= locator < len(positions)):
            raise ValueError("定位切面已经移除，请重新选择。")
        return cls(
            axis=axis, positions=positions, active=active, colors=tuple(base_colors),
            slice_styles=tuple(by_position.get(position, default_style) for position in positions),
            model_colors=raw.get("model_colors", True) is True,
            opacity=number(raw.get("opacity", 0.22), 0, 1, "未选标签不透明度"), mode=mode, theme=theme,
            spacing=number(raw.get("spacing", 1), 0.15, 4.5, "切面展开间距"),
            angle=number(raw.get("angle", 72), -180, 180, "水平视角"),
            elevation=number(raw.get("elevation", 11), -75, 75, "俯仰角"),
            outline=raw.get("outline", True) is True, locator=locator, xray=raw.get("xray", True) is True,
            occlusion=raw.get("occlusion", False) is True, occlusion_fill=occlusion_fill,
            guides=raw.get("guides", True) is True, legend=raw.get("legend", False) is True,
            distance=distance, title=str(raw.get("title", "")).strip()[:100],
            high_res=raw.get("high_res", False) is True,
            interactive=raw.get("interactive", False) is True,
            textures=parse_textures(raw.get("textures", []), model, axis, positions, texture_href),
        )

    def textures_at(self, index):
        return self.textures[index] if self.textures else ()


def texture_art(textures, project):
    output = []
    for texture in textures:
        matrix = " ".join(format(value, ".12g") for value in texture.matrix(project))
        output.append(
            f'<image data-layer="slice-texture" href="{escape(texture.href, quote=True)}" '
            f'x="-.5" y="-.5" width="1" height="1" opacity="{texture.opacity:g}" '
            f'preserveAspectRatio="none" transform="matrix({matrix})" pointer-events="none"/>'
        )
    return "".join(output)


def texture_corners(matrix):
    a, b, c, d, x, y = matrix
    return [(x + i * a + j * c, y + i * b + j * d) for i in (-.5, .5) for j in (-.5, .5)]


def path(points, project, closed=False, precision=2):
    x, y = project(points[:, 0], points[:, 1])
    coords = " ".join(f"{a:.{precision}f},{b:.{precision}f}" for a, b in zip(x, y))
    return f"M{coords}{'Z' if closed else ''}" if coords else ""


def section_shapes(contours, project, options, style, precision=2):
    ordered = sorted(contours, key=lambda i: (i in style.active, i))
    for index in ordered:
        if index not in style.active and not options.opacity:
            continue
        section = contours[index]
        closed = "".join(path(points, project, True, precision) for points in section.closed if len(points) >= 3)
        opened = "".join(path(points, project, precision=precision) for points in section.open)
        yield index, closed, opened


def tissue(contours, project, options, style, thin=False, overlay_opacity=1, opaque_cuts=False):
    result = []
    edges = thin or style.edges
    neutral = "#9babad" if options.theme == "ink" else "#849398"
    for index, closed, opened in section_shapes(contours, project, options, style):
        active = index in style.active
        opacity = overlay_opacity * (1 if active else options.opacity)
        color = options.colors[index] if active else neutral
        if closed:
            fill = "none" if thin else color
            stroke_width = 1.15 if thin else 0.76
            edge = f' stroke="{color}" stroke-width="{stroke_width}" stroke-opacity="{opacity:.3f}"' if edges else ""
            fill_opacity = opacity if opaque_cuts else .86 * opacity
            result.append(f'<path d="{closed}" fill="{fill}" fill-rule="evenodd" fill-opacity="{fill_opacity:.3f}"'
                          f'{edge}/>')
        if opened and edges:
            result.append(f'<path d="{opened}" fill="none" stroke="{color}" stroke-width="1.15" '
                          f'stroke-opacity="{opacity:.3f}"/>')
    return "".join(result)


def registered_section(contours, project, options, style, theme, meshes):
    """Render cut surfaces with the model's palette and the cut's selection."""
    filled, edges = [], []
    dark = options.theme == "ink"
    neutral_fill = "#8a9ca0" if dark else "#a1adb0"
    neutral_edge = "#c1cdd0" if dark else "#53686e"
    context = math.sqrt(options.opacity)
    for index, closed, opened in section_shapes(contours, project, options, style):
        active = index in style.active
        color = options.colors[index] if active else neutral_fill
        stroke = color if active else neutral_edge
        if options.occlusion:
            fill_opacity = 1 if active else options.opacity
            stroke_opacity = fill_opacity
        else:
            highlight_fill = .44 if options.model_colors and style.edges else .74
            fill_opacity = highlight_fill if active else .30 * context
            stroke_opacity = .99 if active else .43 + .41 * context
        width = 1.45 if active else 1.05
        label = f'<g data-region-index="{index}"><title>{escape(meshes[index].name)}</title>'
        if closed:
            filled.append(f'{label}<path d="{closed}" fill="{color}" fill-rule="evenodd" '
                          f'fill-opacity="{fill_opacity:.3f}"/></g>')
        if style.edges and (closed or opened):
            outline = closed + opened
            edges.append(label)
            if active and options.xray and not options.occlusion:
                edges.append(f'<path d="{outline}" fill="none" stroke="{theme["pane"]}" '
                             f'stroke-opacity=".84" stroke-width="{width + 1.45:.2f}" pointer-events="none"/>')
            edges.append(f'<path d="{outline}" fill="none" stroke="{stroke}" stroke-width="{width:.2f}" '
                         f'stroke-opacity="{stroke_opacity:.3f}"/></g>')
    return "".join(filled), "".join(edges)


def point_list(points):
    return " ".join(f"{x:.2f},{y:.2f}" for x, y in points)


def text(x, y, value, fill, size=12, extra=""):
    return f'<text x="{x:.2f}" y="{y:.2f}" fill="{fill}" font-size="{size}" {extra}>{escape(str(value))}</text>'


def frame(corners, color, theme, alpha):
    points = point_list(corners)
    return (f'<g pointer-events="none"><polygon points="{points}" fill="{theme["pane"]}" fill-opacity="{alpha}" '
            f'stroke="{color}" stroke-width="1.13"/>'
            f'<polyline points="{point_list(corners[:2])}" fill="none" stroke="{color}" stroke-width="2" '
            f'stroke-opacity=".8"/></g>')


def axis_badge(x, y, basis, theme):
    ink = theme["muted"]
    parts = [f'<g transform="translate({x:.2f} {y:.2f})"><circle r="2.6" fill="{ink}"/>']
    for name, (dx, dy) in zip("XYZ", basis[:2].T):
        if math.hypot(dx, dy) < .16:
            continue
        parts.append(f'<path d="M0,0 L{32*dx:.2f},{32*dy:.2f}" fill="none" stroke="{ink}"/>')
        parts.append(text(43 * dx, 43 * dy + 3, name, ink, 10, "text-anchor='middle'"))
    parts.append("</g>")
    return "".join(parts)


def position_label(position, model, options):
    if options.distance == "relative":
        return f"Δ{options.axis} {display(position - model.bounds[0, AXES[options.axis][0]])}"
    return f"{options.axis} {display(position)}"


def slice_title(index, model, options):
    label = position_label(options.positions[index], model, options)
    alias = options.slice_styles[index].alias
    return f"{alias} · {label}" if alias else label


def scale_bar(x, y, scale, available, theme, vertical=False):
    target = available / (4 * scale)
    base = 10 ** math.floor(math.log10(target))
    length = max(n * base for n in (.5, 1, 2, 5, 10) if n * base <= target)
    pixels = length * scale
    if vertical:
        return (f'<path d="M{x-3:.2f},{y:.2f} h6 M{x:.2f},{y:.2f} v{-pixels:.2f} h-3 h6" '
                f'stroke="{theme["muted"]}" fill="none" stroke-width="1.15"/>'
                + text(x - 7, y - pixels/2 + 3, f"{display(length)} u", theme["muted"], 10, "text-anchor='end'"))
    end = x + pixels
    return (f'<path d="M{x:.2f},{y-3:.2f} v6 M{x:.2f},{y:.2f} H{end:.2f} M{end:.2f},{y-3:.2f} v6" '
            f'stroke="{theme["muted"]}" fill="none" stroke-width="1.15"/>'
            + text((x + end) / 2, y - 8, f"{display(length)} u", theme["muted"], 10, "text-anchor='middle'"))


def plane_extents(model, axis):
    a, u, v = AXES[axis]
    lo, hi = model.bounds
    width, height = hi[u] - lo[u], hi[v] - lo[v]
    margin = max(width, height, float(hi[a] - lo[a]) * .02) * .065
    return lo[u] - margin, hi[u] + margin, lo[v] - margin, hi[v] + margin


def section_limits(section):
    paths = [points for contour in section.values() for points in (*contour.closed, *contour.open)]
    if not paths:
        return None
    points = np.concatenate(paths)
    lower, upper = points.min(axis=0), points.max(axis=0)
    padding = max(upper - lower) * .075
    return lower[0] - padding, upper[0] + padding, lower[1] - padding, upper[1] + padding


def spatial_orientation(model, options):
    if options.mode == "stack":
        return AXES[options.axis]
    camera_axes = {"X": (2, 1, 0), "Y": AXES["Z"], "Z": AXES["Y"]}
    return camera_axes.get(model.info.get("up"), AXES["Z"])


def spatial_planes(model, options, sections):
    if options.mode == "model" and options.locator != "all":
        index = options.locator
        limits = section_limits(sections[index]) if index is not None else None
        if limits is None and index is not None and options.textures_at(index):
            limits = plane_extents(model, options.axis)
        return [(index, options.positions[index], limits)] if limits is not None else []
    middle = options.positions[0] + (options.positions[-1] - options.positions[0]) / 2
    limits = plane_extents(model, options.axis)
    planes = []
    for i, position in enumerate(options.positions):
        displaced = position + (position - middle) * (options.spacing - 1)
        bounds = (section_limits(sections[i]) or limits) if options.mode == "model" else limits
        planes.append((i, displaced, bounds))
    return planes


def spatial_origins(options, planes):
    return (options.mode == "model" and options.locator == "all"
            and options.guides and options.spacing != 1 and len(planes) > 1)


def browser_scene(model, options, sections):
    if options.mode not in ("model", "stack"):
        return None
    overview = options.mode == "model"
    a, u, v = AXES[options.axis]
    center, unit = model.surface.center, model.surface.depth_unit
    fixed = spatial_planes(model, options, sections)

    def normalize(u_pos, v_pos):
        return (u_pos - center[u]) / unit, (v_pos - center[v]) / unit

    planes = []
    for index, position, (left, right, bottom, top) in fixed:
        style = options.slice_styles[index]
        regions = [[label, closed, opened if style.edges else "", label in style.active]
                   for label, closed, opened in section_shapes(sections[index], normalize, options, style, precision=6)]
        planes.append({
            "index": index, "position": (position - center[a]) / unit,
            "origin": (options.positions[index] - center[a]) / unit,
            "corners": [normalize(x, y) for x, y in ((right, top), (left, top), (left, bottom), (right, bottom))],
            "color": FRAME_COLORS[index % len(FRAME_COLORS)], "edges": style.edges, "regions": regions,
            "named": bool(style.alias),
            "textures": [(texture.href, texture.matrix(normalize), texture.opacity)
                         for texture in options.textures_at(index)],
            "silhouette": ("".join(path(ring, normalize, True, 6)
                                   for ring in model.cut_outline(options.axis, options.positions[index]))
                           if options.occlusion else ""),
        })
    return {
        "orientation": spatial_orientation(model, options), "axis": (a, u, v),
        "width": 1040, "height": 554 if overview else 522, "overview": overview,
        "model": overview or options.outline,
        "modelColors": overview and options.model_colors,
        "active": sorted(options.active) if overview and options.model_colors else [], "colors": options.colors,
        "opacity": options.opacity, "theme": THEMES[options.theme], "dark": options.theme == "ink",
        "occlusion": options.occlusion, "occlusionFill": options.occlusion_fill,
        "guides": options.guides, "origins": spatial_origins(options, fixed),
        "axisGuide": ((0, (model.bounds[0, v] - center[v]) / unit)
                      if overview and options.locator == "all" and options.guides and len(fixed) > 1 else None),
        "planes": planes,
    }


def draw_spatial(model, options, sections, theme, top):
    overview = options.mode == "model"
    expanded = overview and options.locator == "all"
    width, height = 1040, 554 if overview else 522
    a, u, v = AXES[options.axis]
    orientation = spatial_orientation(model, options)
    basis = camera_basis(orientation, options.angle, options.elevation)
    renderer = model.surface
    center = renderer.center
    planes = spatial_planes(model, options, sections)
    resolution = 1500 if options.high_res else 360 if options.interactive else 820
    whole = (renderer.view(orientation, options.angle, options.elevation, resolution,
                           interactive=options.interactive and not options.high_res)
             if overview or options.outline else None)

    def plane_projection(position):
        base = basis[:, a] * (position - center[a])

        def project(u_pos, v_pos):
            u_offset, v_offset = u_pos - center[u], v_pos - center[v]
            return (base[0] + basis[0, u] * u_offset + basis[0, v] * v_offset,
                    base[1] + basis[1, u] * u_offset + basis[1, v] * v_offset)
        return project

    mark_origins = spatial_origins(options, planes)
    projected_planes = []
    origin_frames = {}
    extent = []
    for index, position, (left, right, bottom, top_edge) in planes:
        project = plane_projection(position)
        corners_uv = ((right, top_edge), (left, top_edge), (left, bottom), (right, bottom))
        corners = [project(x, y) for x, y in corners_uv]
        projected_planes.append((index, position, corners, project))
        extent.extend(corners)
        for texture in options.textures_at(index):
            extent.extend(texture_corners(texture.matrix(project)))
        if mark_origins:
            origin_project = plane_projection(options.positions[index])
            origin = [origin_project(x, y) for x, y in corners_uv]
            origin_frames[index] = origin
            extent.extend(origin)
    axis_guide = []
    if expanded and options.guides and len(planes) > 1:
        axis_guide = [project(center[u], model.bounds[0, v]) for _, _, _, project in projected_planes]
        extent.extend(axis_guide)
    if whole:
        extent.extend((whole.origin, whole.origin + np.array([whole.width, whole.height]) / whole.pixels_per_unit))
    lower, upper = np.min(extent, axis=0), np.max(extent, axis=0)
    span = np.maximum(upper - lower, renderer.depth_unit * 1e-12)
    margin = (142, 92) if overview else (144, 130)
    zoom = min((width - margin[0]) / span[0], (height - margin[1]) / span[1])
    screen_center = np.array([width / 2, top + height / 2 - 8]) - (lower + (upper - lower) / 2) * zoom

    def screen(x, y):
        return screen_center[0] + x * zoom, screen_center[1] + y * zoom

    output = []
    if axis_guide:
        guide = [screen(*point) for point in axis_guide]
        output.append(f'<path data-layer="cut-axis" d="M{point_list([guide[0], guide[-1]])}" '
                      f'fill="none" stroke="{theme["line"]}" stroke-dasharray="3 5"/>')
        for index, (x, y) in enumerate(guide):
            color = FRAME_COLORS[index % len(FRAME_COLORS)]
            output.append(f'<circle cx="{x:.2f}" cy="{y:.2f}" r="2.4" fill="{color}" opacity=".7"/>')

    masks = {}
    if whole:
        opacity = options.opacity if overview else max(.08, options.opacity * .52)
        surface_labels = options.active if overview and options.model_colors else frozenset()
        image = renderer.image(whole, surface_labels, options.colors,
                               opacity, dark=options.theme == "ink", context_only=not overview)
        x, y = screen(*whole.origin)
        scale = zoom / whole.pixels_per_unit
        output.append(f'<image data-layer="model-surface" x="{x:.4f}" y="{y:.4f}" '
                      f'width="{whole.width*scale:.4f}" height="{whole.height*scale:.4f}" href="{image}"/>')
        if overview and planes and not options.occlusion:
            occluders = range(len(options.colors)) if options.opacity == 1 else surface_labels
            positions = [(index, position) for index, position, _ in planes]
            for index, origin, (mask_width, mask_height), href in renderer.slice_masks(
                whole, basis[:, a], a, positions, occluders
            ):
                mask_id = f"slice-depth-{index}"
                mask_x, mask_y = screen(*origin)
                output.append(
                    f'<mask id="{mask_id}" mask-type="luminance" maskUnits="userSpaceOnUse" '
                    f'x="0" y="{top}" width="{width}" height="{height}">'
                    f'<rect x="0" y="{top}" width="{width}" height="{height}" fill="white"/>'
                    f'<image x="{mask_x:.4f}" y="{mask_y:.4f}" width="{mask_width*scale:.4f}" '
                    f'height="{mask_height*scale:.4f}" href="{href}"/></mask>'
                )
                masks[index] = f' mask="url(#{mask_id})"'

    if not overview and options.guides and len(projected_planes) > 1:
        for corner in range(4):
            endpoints = [screen(*entry[2][corner]) for entry in projected_planes]
            output.append(f'<polyline points="{point_list(endpoints)}" fill="none" '
                          f'stroke="{theme["line"]}" stroke-dasharray="3 6" stroke-opacity=".63"/>')

    origin_labels = []
    if origin_frames:
        for index, _, corners, _ in projected_planes:
            color = FRAME_COLORS[index % len(FRAME_COLORS)]
            original = [screen(*point) for point in origin_frames[index]]
            label = slice_title(index, model, options)
            output.append(f'<g data-layer="slice-origin-frame" data-slice-index="{index}" pointer-events="none">'
                          f'<title>原位 {index + 1:02} · {escape(label)}</title>'
                          f'<polygon points="{point_list(original)}" fill="none" stroke="{color}" '
                          f'stroke-width="1.4" stroke-opacity=".53" stroke-dasharray="4 4"/></g>')
            anchor = max(range(4), key=lambda i: original[i][1])
            start, end = original[anchor], screen(*corners[anchor])
            if math.dist(start, end) >= 4:
                output.append(f'<path data-layer="slice-registration" data-slice-index="{index}" '
                              f'pointer-events="none" d="M{point_list([start, end])}" fill="none" '
                              f'stroke="{color}" stroke-width="1.2" stroke-opacity=".56" stroke-dasharray="2 4"/>')
            x, y = start
            origin_labels.append(
                f'<g data-layer="slice-origin-marker" data-slice-index="{index}" pointer-events="none">'
                f'<circle cx="{x:.2f}" cy="{y:.2f}" r="2.6" fill="{theme["pane"]}" '
                f'stroke="{color}" stroke-width="1.1" stroke-opacity=".8"/>'
                f'<rect x="{x-11:.2f}" y="{y+6:.2f}" width="22" height="15" rx="3" '
                f'fill="{theme["pane"]}" stroke="{color}" stroke-opacity=".65" stroke-dasharray="3 2"/>'
                + text(x, y + 17, f"{index + 1:02}", theme["muted"], 10, "text-anchor='middle' font-weight='700'")
                + "</g>"
            )

    layer = "expanded-slice" if expanded else "slice-locator" if overview else "slice-plane"
    slice_guides = []
    for index, _, corners, project in sorted(projected_planes, key=lambda plane: plane[1] * basis[2, a]):
        color = FRAME_COLORS[index % len(FRAME_COLORS)]
        screen_corners = [screen(*corner) for corner in corners]

        def project_slice(u_pos, v_pos):
            return screen(*project(u_pos, v_pos))

        label = slice_title(index, model, options)
        output.append(f'<g data-layer="{layer}" data-slice-index="{index}">'
                      f'<title>{escape(label)}</title>')
        border = ""
        if options.guides:
            if options.occlusion:
                guide = frame(screen_corners, color, theme, "0")
                slice_guides.append(f'<g data-layer="slice-guide" data-slice-index="{index}">{guide}</g>')
            else:
                border = frame(screen_corners, color, theme, ".05" if overview else ".18")
        style = options.slice_styles[index]
        mask = masks.get(index, "")
        images = texture_art(options.textures_at(index), project_slice)
        if options.occlusion:
            silhouette = "".join(path(ring, project_slice, True)
                                 for ring in model.cut_outline(options.axis, options.positions[index]))
            if silhouette:
                output.append(f'<path data-layer="slice-backing" d="{silhouette}" '
                              f'fill="{options.occlusion_fill}" fill-rule="evenodd"/>')
        if overview:
            fill, edges = registered_section(sections[index], project_slice, options, style, theme, model.meshes)
            if options.xray and mask:
                output.append(f'<g{mask}>{border}{fill}</g>{edges}{images}')
            else:
                output.append(f'<g{mask}>{border}{fill}{edges}{images}</g>')
        else:
            output.append(border + tissue(sections[index], project_slice, options, style,
                                          opaque_cuts=options.occlusion) + images)
        output.append("</g>")

    output.extend(slice_guides)
    output.extend(origin_labels)
    if origin_frames:
        output.append(text(width / 2, top + height - 17, "淡色虚线框 · 切片原位", theme["muted"], 11, "text-anchor='middle'"))

    stride = max(1, math.ceil(len(projected_planes) / 8))
    badges = []
    ordered = sorted(enumerate(projected_planes), key=lambda entry: not options.slice_styles[entry[1][0]].alias)
    for item, (index, _, corners, _) in ordered:
        alias = options.slice_styles[index].alias
        if not alias and (not options.guides or item % stride and item != len(projected_planes) - 1):
            continue
        name = alias if len(alias) <= 13 else alias[:12] + "…"
        label_width = 25 + (10 * len(name) + 12 if name else 0)
        x, y = min((screen(*p) for p in corners), key=lambda point: point[1])
        x = min(x - 1, width - label_width - 10)
        if any(x < right + 6 and x + label_width + 6 > left and abs(y - row) < 19
               for left, right, row in badges):
            continue
        color = FRAME_COLORS[index % len(FRAME_COLORS)]
        if name:
            output.append(f'<rect x="{x:.2f}" y="{y-20:.2f}" width="{label_width}" height="15" rx="4" '
                          f'fill="{theme["pane"]}" stroke="{color}" stroke-opacity=".55"/>')
            output.append(text(x + 30, y - 9, name, theme["text"], 10, "font-weight='650'"))
        output.append(f'<rect x="{x:.2f}" y="{y-20:.2f}" width="25" height="15" rx="4" fill="{color}"/>')
        output.append(text(x + 12.5, y - 9, f"{index + 1:02}", "#ffffff", 9,
                           "text-anchor='middle' font-weight='700'"))
        badges.append((x, x + label_width, y))
    if options.guides:
        output.append(axis_badge(62, top + height - 49, basis, theme))
        output.append(scale_bar(width - 151, top + height - 30, zoom, 245, theme))
    return width, height, "".join(output)


def draw_grid(model, options, sections, theme, top):
    count = len(sections)
    columns = min(4 if count > 6 else 3, count)
    cell_w, cell_h = (1040 - 2 * 35) / columns, 260
    if count == 1:
        cell_h = 430
    names = [wrap(style.alias, width=int((cell_w - 69) / 11), break_on_hyphens=False)
             for style in options.slice_styles]
    extra_header = max((14 * (len(lines) - 1 + options.guides) for lines in names if lines), default=0)
    x0, x1, y0, y1 = plane_extents(model, options.axis)
    zoom = min((cell_w - 30) / (x1 - x0), (cell_h - 72) / (y1 - y0))
    cell_h += extra_header
    output = []
    for i, section in enumerate(sections):
        left = 35 + (i % columns) * cell_w
        row_top = top + 14 + (i // columns) * cell_h
        cx, cy = left + cell_w / 2, row_top + (cell_h - 24 + extra_header) / 2
        tx, ty = cx - (x0 + x1) / 2 * zoom, cy + (y0 + y1) / 2 * zoom
        output.append(
            f'<g data-grid-slice="{i}" data-grid-button="{left+cell_w-14:.4f} {row_top+cell_h-46:.4f}" '
            f'data-grid-card="{left+5:.4f} {row_top:.4f} {cell_w-10:.4f} {cell_h-14:.4f}" '
            f'data-grid-transform="{zoom:.17g} {tx:.17g} {ty:.17g}" '
            f'data-grid-limits="{x0:.17g} {x1:.17g} {y0:.17g} {y1:.17g}">'
        )
        edge = FRAME_COLORS[i % len(FRAME_COLORS)]
        if options.guides:
            output.append(f'<rect x="{left+5:.2f}" y="{row_top:.2f}" width="{cell_w-10:.2f}" height="{cell_h-14}" '
                          f'rx="8" fill="{theme["pane"]}" fill-opacity=".45" stroke="{theme["line"]}" stroke-opacity=".6"/>')
        lines = names[i]
        if options.guides or lines:
            output.append(f'<circle cx="{left+22:.2f}" cy="{row_top+19:.2f}" r="3" fill="{edge}"/>')
            coordinate_label = position_label(options.positions[i], model, options)
            if lines:
                output.append(f'<g><title>{escape(slice_title(i, model, options))}</title>')
                output.append(text(left + 32, row_top + 23, f"{i+1:02}", theme["muted"], 11))
                for row, line in enumerate(lines):
                    output.append(text(left + 52, row_top + 23 + 14 * row, line, theme["text"], 11, "font-weight='650'"))
                if options.guides:
                    output.append(text(left + 52, row_top + 23 + 14 * len(lines), coordinate_label, theme["muted"], 10.5))
                output.append("</g>")
            else:
                output.append(text(left + 32, row_top + 23, f"{i+1:02}   {coordinate_label}",
                                   theme["text"], 11, "font-weight='600'"))
        def project(u, v):
            return cx + (u - (x0 + x1) / 2) * zoom, cy - (v - (y0 + y1) / 2) * zoom

        output.append(f'<g data-grid-art="">{tissue(section, project, options, options.slice_styles[i])}'
                      f'{texture_art(options.textures_at(i), project)}</g>')
        if options.guides:
            output.append(scale_bar(left + 18, row_top + cell_h - 32, zoom, cell_w - 35, theme))
        output.append("</g>")
    return 1040, math.ceil(count / columns) * cell_h + 15, "".join(output)


def draw_overlay(model, options, sections, theme, top):
    x0, x1, y0, y1 = plane_extents(model, options.axis)
    width, height = 1040, 492
    zoom = min((width - 180) / (x1 - x0), (height - 82) / (y1 - y0))
    cy = top + height / 2

    def project(u, v):
        return width / 2 + (u - (x0 + x1) / 2) * zoom, cy - (v - (y0 + y1) / 2) * zoom

    output = []
    if options.guides:
        a, b = project(x0, y1)
        c, d = project(x1, y0)
        output.append(frame([(a,b), (c,b), (c,d), (a,d)], theme["line"], theme, ".45"))
        output.append(scale_bar(width - 135, top + height - 38, zoom, 170, theme))
    opacity = max(.32, 1 / (len(sections) ** .34))
    output.extend(tissue(section, project, options, style, thin=True, overlay_opacity=opacity)
                  for section, style in zip(sections, options.slice_styles))
    return width, height, "".join(output)


def label_legend(labels, options, indices, active, theme, top):
    if not options.legend or not indices:
        return "", 0
    elements = []
    entries = sorted(indices)
    shown = entries[:32]
    for place, i in enumerate(shown):
        x, y = 42 + (place % 4) * 247, top + 19 + (place // 4) * 21
        opacity = 1 if i in active else max(options.opacity, .24)
        color = options.colors[i] if i in active else "#849398"
        name = labels[i] if len(labels[i]) <= 26 else labels[i][:23] + "…"
        elements.append(f'<rect x="{x}" y="{y-8}" width="9" height="9" rx="2" fill="{color}" opacity="{opacity:.3f}"/>')
        elements.append(text(x + 15, y, name, theme["text"], 11))
    if len(entries) > len(shown):
        elements.append(text(42, top + 19 + math.ceil(len(shown) / 4) * 21,
                             f"+ {len(entries) - len(shown)} labels", theme["muted"], 11))
    return "".join(elements), (math.ceil(len(shown) / 4) + (len(entries) > len(shown))) * 21 + 13


def slice_footer(model, options, visible, theme, top, width):
    indices = (list(range(len(options.positions))) if options.guides
               else [i for i in visible if options.slice_styles[i].alias])
    divider = f'<path d="M42,{top} H{width-42}" stroke="{theme["line"]}" stroke-opacity=".58"/>'
    if options.mode == "grid":
        return (divider, 7) if options.guides else ("", 0)
    if not indices:
        return "", 0
    longest = max(len(options.slice_styles[i].alias) for i in indices)
    columns = min(6, (width - 88) // (37 + 12 * longest))
    row_height = 34 if longest and options.guides else 18
    output = [divider]
    for place, i in enumerate(indices):
        x = 44 + (place % columns) * (width - 88) / columns
        y = top + 21 + (place // columns) * row_height
        if options.mode in ("model", "stack"):
            color = FRAME_COLORS[i % len(FRAME_COLORS)]
            output.append(f'<rect x="{x:.2f}" y="{y-8}" width="7" height="7" rx="2" fill="{color}"/>')
        alias = options.slice_styles[i].alias
        label = position_label(options.positions[i], model, options)
        output.append(text(x + 13, y, f"{i+1:02}  {alias or label}", theme["text" if alias else "muted"],
                           11.5 if alias else 10.5, "font-weight='650'" if alias else ""))
        if alias and options.guides:
            output.append(text(x + 13, y + 13, label, theme["muted"], 10.5))
    return "".join(output), math.ceil(len(indices) / columns) * row_height + 15


def draw(model, options, sections=None):
    sections = [model.cut(options.axis, p) for p in options.positions] if sections is None else sections
    theme = THEMES[options.theme]
    top = 62 if options.title else 0
    renderer = {"model": draw_spatial, "stack": draw_spatial, "grid": draw_grid, "overlay": draw_overlay}[options.mode]
    width, height, art = renderer(model, options, sections, theme, top)
    header = text(42, 40, options.title, theme["text"], 23, "font-weight='650'") if options.title else ""
    section_ids = range(len(sections))
    if options.mode == "model" and options.locator != "all":
        section_ids = () if options.locator is None else (options.locator,)
    foot, footer_height = slice_footer(model, options, section_ids, theme, top + height, width)
    active = set().union(*(sections[i].keys() & options.slice_styles[i].active for i in section_ids))
    if options.mode == "model" and options.model_colors:
        active.update(options.active)
    shown = active
    if options.mode != "model" and options.opacity:
        shown = set().union(*(s.keys() for s in sections))
    legend, legend_height = label_legend([m.name for m in model.meshes], options, shown, active, theme,
                                         top + height + footer_height)
    total_h = top + height + footer_height + legend_height
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{total_h}" viewBox="0 0 {width} {total_h}" '
        'font-family="Helvetica Neue, Arial, PingFang SC, Microsoft YaHei, sans-serif" role="img" '
        'stroke-linejoin="round" stroke-linecap="round">'
        f'<title>{escape(options.title or model.filename)} · {options.axis} slices</title>'
        f'<rect width="100%" height="100%" fill="{theme["bg"]}"/>'
        f'{header}{art}<g data-layer="figure-captions">{foot}{legend}</g></svg>'
    )
    return svg, [{"labels": len(s), "selected": len(s.keys() & style.active),
                   "open": sum(len(c.open) for c in s.values()), "indices": list(s)}
                 for s, style in zip(sections, options.slice_styles)]


def csv_label(name):
    if name.lstrip().startswith(("=", "+", "-", "@")) or name.startswith(("\t", "\r", "\n")):
        return "'" + name
    return name


def label_coordinates(model):
    table = StringIO()
    writer = csv.writer(table)
    writer.writerow(["label", "surface_center_x", "surface_center_y", "surface_center_z",
                     "x_min", "x_max", "y_min", "y_max", "z_min", "z_max",
                     "size_x", "size_y", "size_z", "surface_area_model_units_squared", "triangles"])
    for mesh in model.meshes:
        details = mesh.details
        bounds = [value for axis in zip(*details["bounds"]) for value in axis]
        values = [*details["center"], *bounds, *details["extent"], details["area"]]
        writer.writerow([csv_label(mesh.name), *(coordinate(value) if value is not None else "" for value in values),
                         details["triangles"]])
    return table.getvalue().encode("utf-8-sig")


def bundle(model, options):
    out = BytesIO()
    table = StringIO()
    writer = csv.writer(table)
    writer.writerow(["slice", "axis", "coordinate_model_units", "distance_from_min", "label",
                     "selected", "color", "closed_loops", "open_paths"])
    with ZipFile(out, "w", compression=ZIP_DEFLATED) as archive:
        cuts = [model.cut(options.axis, position) for position in options.positions]
        combined, _ = draw(model, options, cuts)
        archive.writestr("overview.svg", combined)
        digits = max(2, len(str(len(cuts))))
        for i, (pos, style, section) in enumerate(zip(options.positions, options.slice_styles, cuts), 1):
            single = replace(options, mode="grid", positions=(pos,), slice_styles=(style,),
                             textures=(options.textures_at(i - 1),))
            svg, _ = draw(model, single, [section])
            archive.writestr(f"slices/{i:0{digits}d}_{options.axis}_{coordinate(pos)}.svg", svg)
            offset = coordinate(pos - model.bounds[0, AXES[options.axis][0]])
            if not section:
                writer.writerow([i, options.axis, coordinate(pos), offset, "", "", "", 0, 0])
            for label, contours in sorted(section.items()):
                name = csv_label(model.meshes[label].name)
                writer.writerow([i, options.axis, coordinate(pos), offset, name, int(label in style.active),
                                 options.colors[label], len(contours.closed), len(contours.open)])
        archive.writestr("sections.csv", table.getvalue().encode("utf-8-sig"))
        archive.writestr("labels.csv", label_coordinates(model))
    return out.getvalue()
