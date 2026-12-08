// Read-only Figma Plugin API script, run through the Figma MCP `use_figma` tool once per part of
// its packed result (`use_figma` caps a result at 48,000 bytes). It never mutates the file. The
// orchestrator substitutes PART, ROOT, PICK and the packing functions before sending it.
const PART = __PART__;
const PART_SIZE = __PART_SIZE__;
const MAX_PARTS = __MAX_PARTS__;
const ROOT = __ROOT__;
const PICK = __PICK__;
__PACK__;
const MAX_FRAMES = 6;
const ICON_MAX = 256;
const SVG_MAX = 60000;
const r2 = (v) => Math.round(v * 100) / 100;
const mixed = (v) => v === figma.mixed || v === undefined;
const warnings = [];
const fonts = new Map();
const h2 = (v) => Math.round(v * 255).toString(16).padStart(2, '0');
const col = (c, a) => `#${h2(c.r)}${h2(c.g)}${h2(c.b)}${a < 1 ? h2(a) : ''}`;
const paints = (list) => (mixed(list) ? [] : list).filter((p) => p.visible !== false).map((p) => {
  const a = (p.opacity === undefined ? 1 : p.opacity);
  if (p.type === 'SOLID') return { k: 's', c: col(p.color, a) };
  if (p.type === 'IMAGE') return { k: 'i', h: p.imageHash, m: p.scaleMode, o: a };
  if (p.type.startsWith('GRADIENT_')) {
    return {
      k: 'g', g: p.type.slice(9), tf: p.gradientTransform,
      st: p.gradientStops.map((s) => ({ c: col(s.color, s.color.a * a), p: r2(s.position) })),
    };
  }
  return { k: p.type.toLowerCase() };
});
const VECTOR_TYPES = ['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'POLYGON', 'LINE', 'ELLIPSE'];
function vectorOnly(n) {
  if (VECTOR_TYPES.includes(n.type)) return true;
  if (!('children' in n) || !n.children.length || n.type === 'TEXT') return false;
  if ('fills' in n && paints(n.fills).some((p) => p.k === 'i')) return false;
  return n.children.filter((c) => c.visible).every((c) => vectorOnly(c) || (c.type === 'RECTANGLE' && !paints(c.fills).some((p) => p.k === 'i')));
}
async function svgOf(n) {
  try {
    let svg = await n.exportAsync({ format: 'SVG_STRING' });
    if (typeof svg !== 'string') svg = String.fromCharCode(...svg);
    if (svg.length > SVG_MAX) return null;
    return svg;
  } catch (error) {
    warnings.push(`svg ${n.id}: ${error.message}`);
    return null;
  }
}
const SIZE = { FIXED: 'x', HUG: 'h', FILL: 'f' };
function lh(v, size) {
  if (!v || mixed(v) || v.unit === 'AUTO') return null;
  return v.unit === 'PIXELS' ? r2(v.value) : r2((v.value / 100) * size);
}
function ls(v, size) {
  if (!v || mixed(v)) return 0;
  return v.unit === 'PIXELS' ? r2(v.value) : r2((v.value / 100) * size);
}
async function ser(n, ox, oy) {
  if (n.visible === false) return null;
  const b = n.absoluteBoundingBox || { x: ox, y: oy, width: n.width, height: n.height };
  const o = {
    id: n.id, n: n.name, t: n.type, x: r2(b.x - ox), y: r2(b.y - oy), w: r2(b.width), h: r2(b.height),
  };
  if ('opacity' in n && n.opacity < 1) o.o = r2(n.opacity);
  if ('rotation' in n && Math.abs(n.rotation) > 0.01) o.rot = r2(n.rotation);
  if ('isMask' in n && n.isMask) o.mask = 1;
  if ('fills' in n) { const f = paints(n.fills); if (f.length) o.f = f; }
  if ('strokes' in n) {
    const s = paints(n.strokes);
    if (s.length) {
      o.s = s;
      o.sa = n.strokeAlign;
      o.sw = mixed(n.strokeWeight)
        ? [n.strokeTopWeight, n.strokeRightWeight, n.strokeBottomWeight, n.strokeLeftWeight]
        : n.strokeWeight;
      if (n.dashPattern && n.dashPattern.length) o.dash = 1;
    }
  }
  if ('cornerRadius' in n) {
    if (mixed(n.cornerRadius)) o.r = [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius];
    else if (n.cornerRadius) o.r = n.cornerRadius;
  }
  if ('effects' in n && n.effects.length) {
    o.fx = n.effects.filter((e) => e.visible !== false).map((e) => (e.type.endsWith('SHADOW')
      ? { k: e.type === 'DROP_SHADOW' ? 'ds' : 'is', c: col(e.color, e.color.a), x: e.offset.x, y: e.offset.y, b: e.radius, s: e.spread || 0 }
      : { k: e.type === 'LAYER_BLUR' ? 'lb' : 'bb', b: e.radius }));
  }
  if ('clipsContent' in n && n.clipsContent) o.clip = 1;
  if ('layoutMode' in n && n.layoutMode !== 'NONE') {
    o.lm = n.layoutMode[0];
    o.p = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft];
    o.gap = n.primaryAxisAlignItems === 'SPACE_BETWEEN' ? 0 : n.itemSpacing;
    o.pa = n.primaryAxisAlignItems;
    o.ca = n.counterAxisAlignItems;
    if (n.layoutWrap === 'WRAP') { o.wrap = 1; o.cgap = n.counterAxisSpacing || 0; }
    if (n.strokesIncludedInLayout) o.sil = 1;
  }
  if ('layoutPositioning' in n && n.layoutPositioning === 'ABSOLUTE') o.abs = 1;
  if ('layoutSizingHorizontal' in n) { o.sh = SIZE[n.layoutSizingHorizontal]; o.sv = SIZE[n.layoutSizingVertical]; }
  if ('layoutGrow' in n && n.layoutGrow) o.grow = n.layoutGrow;
  if ('layoutAlign' in n && n.layoutAlign === 'STRETCH') o.st = 1;
  if ('minWidth' in n && n.minWidth) o.mnw = n.minWidth;
  if ('maxWidth' in n && n.maxWidth) o.mxw = n.maxWidth;
  if ('constraints' in n) o.cn = [n.constraints.horizontal[0], n.constraints.vertical[0]];
  if (n.type === 'TEXT') {
    o.txt = n.characters;
    o.ta = n.textAlignHorizontal;
    o.tv = n.textAlignVertical;
    o.ar = n.textAutoResize;
    o.seg = n.getStyledTextSegments([
      'fontName', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'fills', 'textDecoration', 'textCase', 'hyperlink',
    ]).map((s) => {
      fonts.set(`${s.fontName.family}|${s.fontName.style}|${s.fontWeight}`, { f: s.fontName.family, st: s.fontName.style, w: s.fontWeight });
      return {
        s: s.start, e: s.end, f: s.fontName.family, st: s.fontName.style, w: s.fontWeight, fs: s.fontSize,
        lh: lh(s.lineHeight, s.fontSize), ls: ls(s.letterSpacing, s.fontSize), c: paints(s.fills),
        d: s.textDecoration === 'NONE' ? undefined : s.textDecoration,
        tc: s.textCase === 'ORIGINAL' ? undefined : s.textCase,
        a: s.hyperlink && s.hyperlink.type === 'URL' ? s.hyperlink.value : undefined,
      };
    });
    return o;
  }
  const small = b.width <= ICON_MAX && b.height <= ICON_MAX;
  if (VECTOR_TYPES.includes(n.type) || (small && vectorOnly(n))) {
    const svg = await svgOf(n);
    if (svg) { o.svg = svg; return o; }
    o.raster = 1;
    return o;
  }
  if ('children' in n) {
    o.c = [];
    for (const child of n.children) {
      const item = await ser(child, ox, oy);
      if (item) o.c.push(item);
    }
  }
  return o;
}
let root = ROOT ? await figma.getNodeByIdAsync(ROOT) : figma.root.children[0];
if (!root) return { v: 1, error: `node ${ROOT} was not found in this file` };
let page = root;
while (page && page.type !== 'PAGE') page = page.parent;
if (page) await page.loadAsync();
const isFrame = (n) => ['FRAME', 'COMPONENT', 'INSTANCE'].includes(n.type) && n.visible !== false;
let frames;
if (PICK) {
  frames = [];
  for (const id of PICK) {
    const node = await figma.getNodeByIdAsync(id);
    if (!node || !isFrame(node)) return { v: 1, error: `--figma-frames entry ${id} is not a frame in this file` };
    frames.push(node);
  }
} else if (isFrame(root)) {
  frames = [root];
} else {
  frames = ('children' in root ? root.children : []).filter((n) => isFrame(n) && n.width >= 280);
}
const listed = frames.map((f) => ({ id: f.id, name: f.name, w: r2(f.width), h: r2(f.height) }));
if (!frames.length) return { v: 1, error: `no frames under ${root.type} "${root.name}"`, frames: listed };
if (frames.length > MAX_FRAMES) return { v: 1, error: `${frames.length} frames under "${root.name}"; pass --figma-frames`, frames: listed };
const widths = listed.map((f) => Math.round(f.w));
if (new Set(widths).size !== widths.length) return { v: 1, error: 'several frames share one width; pass --figma-frames', frames: listed };
const out = [];
for (const frame of frames) {
  const b = frame.absoluteBoundingBox;
  const rb = frame.absoluteRenderBounds || b;
  const tree = await ser(frame, b.x, b.y);
  out.push({
    id: frame.id, name: frame.name, w: r2(b.width), h: r2(b.height),
    rb: { x: r2(rb.x - b.x), y: r2(rb.y - b.y), w: r2(rb.width), h: r2(rb.height) }, tree,
  });
}
const data = {
  v: 1, summary: listed, root: { id: root.id, name: root.name, type: root.type }, page: page ? page.name : null,
  fonts: [...fonts.values()], warnings, frames: out,
};
return dumpPart(data, PART, PART_SIZE, MAX_PARTS);
