/**
 * Deterministic Figma snapshot builder. Turns one capture — the `use_figma` dump plus each
 * frame's render and the original image fills — into a static page the frozen discovery and
 * parity tools can load like any live site:
 *
 * - one DOM tree per breakpoint frame, carrying Figma's exact values (fonts, colours, radii,
 *   strokes, shadows) with auto-layout expressed as flexbox, so the evidence agents read is the
 *   design's own;
 * - every box sized and placed exactly where Figma puts it (verified by figma-source.mjs);
 * - the frame's own render laid over the page, so a screenshot of the source *is* the design.
 *
 * Nothing here calls Figma or a model.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PNG } from 'pngjs';

export const SNAPSHOT_FILE = 'index.html';

const EXTENSION = { png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp', svg: 'svg' };

const round = (value) => Math.round(value * 100) / 100;
const px = (value) => `${round(value)}px`;

export function slugify(value, fallback = 'node') {
  const slug = String(value || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40).replace(/-+$/g, '');
  if (!slug) return fallback;
  return /^[0-9]/.test(slug) ? `n-${slug}` : slug;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]));
}

function styleAttribute(style) {
  const entries = Object.entries(style).filter(([, value]) => value !== undefined && value !== null && value !== '');
  return entries.length ? ` style="${escapeHtml(entries.map(([key, value]) => `${key}: ${value}`).join('; '))}"` : '';
}

/** `#rrggbb` or `#rrggbbaa` → a CSS colour the browser reports back unchanged. */
export function cssColor(hex) {
  const value = String(hex || '').replace('#', '');
  if (value.length !== 8) return `#${value}`;
  const [r, g, b, a] = [0, 2, 4, 6].map((index) => Number.parseInt(value.slice(index, index + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${round(a / 255)})`;
}

function invert([[a, b, tx], [c, d, ty]]) {
  const det = a * d - b * c || 1;
  return [[d / det, -b / det, (b * ty - d * tx) / det], [-c / det, a / det, (c * tx - a * ty) / det]];
}

const apply = (m, x, y) => ({ x: m[0][0] * x + m[0][1] * y + m[0][2], y: m[1][0] * x + m[1][1] * y + m[1][2] });

/** Figma gradient paint → CSS gradient, mapping its handles onto the box. */
export function cssGradient(paint, width, height) {
  const inverse = invert(paint.tf || [[1, 0, 0], [0, 1, 0]]);
  const stops = (paint.st || []);
  if (paint.g === 'LINEAR') {
    const start = apply(inverse, 0, 0.5);
    const end = apply(inverse, 1, 0.5);
    const dx = (end.x - start.x) * width;
    const dy = (end.y - start.y) * height;
    const angle = Math.atan2(dx, -dy);
    const ux = Math.sin(angle);
    const uy = -Math.cos(angle);
    const length = Math.abs(width * ux) + Math.abs(height * uy) || 1;
    const originX = width / 2 - (ux * length) / 2;
    const originY = height / 2 - (uy * length) / 2;
    const along = (point) => ((point.x * width - originX) * ux + (point.y * height - originY) * uy) / length;
    const t0 = along(start);
    const t1 = along(end);
    const list = stops.map((stop) => `${cssColor(stop.c)} ${round((t0 + stop.p * (t1 - t0)) * 100)}%`);
    return `linear-gradient(${round((angle * 180) / Math.PI)}deg, ${list.join(', ')})`;
  }
  const center = apply(inverse, 0.5, 0.5);
  const at = `${round(center.x * 100)}% ${round(center.y * 100)}%`;
  const list = stops.map((stop) => `${cssColor(stop.c)} ${round(stop.p * 100)}%`);
  if (paint.g === 'ANGULAR') return `conic-gradient(at ${at}, ${list.join(', ')})`;
  const edgeX = apply(inverse, 1, 0.5);
  const edgeY = apply(inverse, 0.5, 1);
  const rx = Math.hypot((edgeX.x - center.x) * width, (edgeX.y - center.y) * height);
  const ry = Math.hypot((edgeY.x - center.x) * width, (edgeY.y - center.y) * height);
  return `radial-gradient(${px(rx)} ${px(ry)} at ${at}, ${list.join(', ')})`;
}

function firstSolid(paints) {
  const solid = (paints || []).find((paint) => paint.k === 's');
  if (solid) return cssColor(solid.c);
  const gradient = (paints || []).find((paint) => paint.k === 'g');
  return gradient?.st?.length ? cssColor(gradient.st[0].c) : null;
}

function genericFamily(family) {
  if (/mono|code|courier/i.test(family)) return 'monospace';
  if (/serif/i.test(family) && !/sans/i.test(family)) return 'serif';
  return 'sans-serif';
}

function walk(node, visit, parent = null, depth = 0) {
  visit(node, parent, depth);
  for (const child of node.c || []) walk(child, visit, node, depth + 1);
}

/** One owner of every file the snapshot writes, so identical bytes are stored once. */
function createAssets(outDir) {
  const dir = path.join(outDir, 'assets');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const byDigest = new Map();
  const taken = new Set();
  const files = [];
  return {
    files,
    write(stem, extension, bytes) {
      const digest = crypto.createHash('sha1').update(bytes).digest('hex');
      if (byDigest.has(digest)) return byDigest.get(digest);
      let name = `${slugify(stem, 'asset')}-${digest.slice(0, 8)}.${extension}`;
      if (taken.has(name)) name = `${slugify(stem, 'asset')}-${digest.slice(0, 12)}.${extension}`;
      taken.add(name);
      fs.writeFileSync(path.join(dir, name), bytes);
      const relative = `assets/${name}`;
      byDigest.set(digest, relative);
      files.push({ path: relative, bytes: bytes.length, sha1: digest });
      return relative;
    },
  };
}

function cropPng(png, { x, y, w, h }) {
  const left = Math.max(0, Math.round(x));
  const top = Math.max(0, Math.round(y));
  const width = Math.min(png.width - left, Math.round(w));
  const height = Math.min(png.height - top, Math.round(h));
  if (width <= 0 || height <= 0) return null;
  const out = new PNG({ width, height });
  PNG.bitblt(png, out, left, top, width, height, 0, 0);
  return PNG.sync.write(out);
}

const CHROME = /\b(header|footer|nav|navigation|navbar|menu|top ?bar|masthead)\b/i;
const BUTTON = /\b(button|btn|cta)\b/i;
const LINKS = /\b(nav|navigation|links?|menu)\b/i;

function sectionTag(name) {
  if (/\b(header|navbar|nav ?bar|top ?bar|masthead)\b/i.test(name)) return 'header';
  if (/\bfooter\b/i.test(name)) return 'footer';
  if (/^\s*nav(igation)?\b/i.test(name)) return 'nav';
  return 'section';
}

/** Headings are chosen per frame from size and weight, never inside chrome or buttons. */
function headingLevels(tree) {
  const candidates = [];
  const visit = (node, context) => {
    const next = {
      chrome: context.chrome || CHROME.test(node.n || ''),
      button: context.button || BUTTON.test(node.n || ''),
    };
    if (node.t === 'TEXT' && !next.chrome && !next.button) {
      const segment = mainSegment(node);
      if (segment) candidates.push({ node, size: segment.fs, weight: segment.w, explicit: node.n.match(/^h([1-6])\b/i) });
    }
    for (const child of node.c || []) visit(child, next);
  };
  visit(tree, { chrome: false, button: false });
  const largest = Math.max(0, ...candidates.map((entry) => entry.size));
  const levels = new Map();
  let h1 = false;
  for (const entry of candidates) {
    let tag = 'p';
    if (entry.explicit) tag = `h${entry.explicit[1]}`;
    else if (!h1 && entry.size === largest && largest >= 32) { tag = 'h1'; h1 = true; }
    else if (entry.size >= 28) tag = 'h2';
    else if (entry.size >= 18 && entry.weight >= 600) tag = 'h3';
    levels.set(entry.node.id, tag);
  }
  return levels;
}

function mainSegment(node) {
  const segments = node.seg || [];
  return segments.slice().sort((a, b) => (b.e - b.s) - (a.e - a.s))[0] || null;
}

function textStyle(segment) {
  const style = {
    'font-family': `"${segment.f}", ${genericFamily(segment.f)}`,
    'font-size': px(segment.fs),
    'font-weight': String(segment.w),
    'font-style': /italic/i.test(segment.st) ? 'italic' : undefined,
    'line-height': segment.lh ? px(segment.lh) : 'normal',
    'letter-spacing': segment.ls ? px(segment.ls) : undefined,
    color: firstSolid(segment.c) || undefined,
    'text-decoration': segment.d === 'UNDERLINE' ? 'underline' : segment.d === 'STRIKETHROUGH' ? 'line-through' : undefined,
    'text-transform': { UPPER: 'uppercase', LOWER: 'lowercase', TITLE: 'capitalize' }[segment.tc],
    'font-variant': segment.tc === 'SMALL_CAPS' || segment.tc === 'SMALL_CAPS_FORCED' ? 'small-caps' : undefined,
  };
  return style;
}

function textHtml(text) {
  return escapeHtml(text).replace(/\r?\n|\u2028/g, '<br>');
}

/** Only what a run differs in from the element's own style becomes an inline span. */
function textContent(node, base) {
  const segments = node.seg || [];
  if (segments.length <= 1) {
    const link = segments[0]?.a;
    const inner = textHtml(node.txt);
    return link ? `<a href="${escapeHtml(link)}">${inner}</a>` : inner;
  }
  const baseStyle = textStyle(base);
  return segments.map((segment) => {
    const own = textStyle(segment);
    const diff = Object.fromEntries(Object.entries(own).filter(([key, value]) => value !== baseStyle[key]));
    const inner = textHtml(node.txt.slice(segment.s, segment.e));
    if (segment.a) return `<a href="${escapeHtml(segment.a)}"${styleAttribute(diff)}>${inner}</a>`;
    return Object.keys(diff).length ? `<span${styleAttribute(diff)}>${inner}</span>` : inner;
  }).join('');
}

const JUSTIFY = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', SPACE_BETWEEN: 'space-between' };
const ALIGN = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', BASELINE: 'baseline' };
const FIT = { FILL: 'cover', FIT: 'contain', CROP: 'cover', TILE: 'none' };

function strokeWidths(node) {
  if (!node.s?.length) return [0, 0, 0, 0];
  return Array.isArray(node.sw) ? node.sw : [node.sw || 0, node.sw || 0, node.sw || 0, node.sw || 0];
}

/** Whether a container lays its children out as flex, or absolutely at Figma's coordinates. */
function usesFlex(node, absolute) {
  return Boolean(node.lm && node.lm !== 'G' && node.c?.length && !absolute.has(node.id) && node.gap >= 0 && (node.cgap ?? 0) >= 0);
}

function needsRaster(node) {
  return Boolean(node.raster || (node.rot && node.t !== 'TEXT') || node.c?.some((child) => child.mask));
}

/**
 * Renders one frame's tree. `absolute` holds container ids whose children must be placed at
 * Figma's coordinates because flex did not reproduce them (see figma-source.mjs).
 */
function renderFrame(frame, context) {
  const levels = headingLevels(frame.tree);
  const { assets, images, render, absolute, design, warnings } = context;

  const raster = (node) => {
    const bytes = render ? cropPng(render.png, {
      x: node.x + render.offsetX, y: node.y + render.offsetY, w: node.w, h: node.h,
    }) : null;
    if (!bytes) {
      warnings.push(`${node.id} "${node.n}" could not be cropped from the frame render`);
      return null;
    }
    return assets.write(node.n, 'png', bytes);
  };

  const imageFor = (node, paint) => {
    const stored = images[paint.h];
    if (stored && fs.existsSync(stored.file)) {
      return assets.write(node.n, stored.extension, fs.readFileSync(stored.file));
    }
    warnings.push(`image fill ${paint.h} of ${node.id} "${node.n}" was not downloaded; cropped from the frame render`);
    return raster(node);
  };

  const render0 = (node, parent, inherited) => {
    const name = node.n || '';
    const context0 = {
      depth: inherited.depth + 1,
      chrome: inherited.chrome || CHROME.test(name),
      button: inherited.button || BUTTON.test(name),
      links: inherited.links || LINKS.test(name),
    };
    const parentFlex = parent ? usesFlex(parent, absolute) : false;
    const [bt, br, bb, bl] = parent?.border || [0, 0, 0, 0];
    const style = {};
    if (!parent) {
      style.position = 'relative';
    } else if (parentFlex && !node.abs) {
      style.position = 'relative';
      style.flex = '0 0 auto';
    } else {
      style.position = 'absolute';
      style.left = px(node.x - parent.x - bl);
      style.top = px(node.y - parent.y - bt);
    }
    style.width = px(node.w);
    style.height = px(node.h);
    if (node.o !== undefined) style.opacity = String(node.o);

    const classes = [];
    const prefix = name.includes('/') ? slugify(name.split('/')[0], '') : '';
    if (prefix) classes.push(prefix);
    classes.push(slugify(name));
    const attributes = [`data-figma-id="${escapeHtml(node.id)}"`];
    const entry = {
      name, type: node.t, box: { x: node.x, y: node.y, w: node.w, h: node.h },
      sizing: node.sh ? { horizontal: { x: 'fixed', h: 'hug', f: 'fill' }[node.sh], vertical: { x: 'fixed', h: 'hug', f: 'fill' }[node.sv] } : undefined,
    };
    design.nodes[node.id] = entry;

    // Pixels Figma composes in ways CSS cannot (masks, rotation, oversized vectors) ship as a crop.
    if (node.svg || needsRaster(node)) {
      const asset = node.svg ? assets.write(name, 'svg', Buffer.from(node.svg, 'utf8')) : raster(node);
      entry.asset = asset;
      if (!asset) return `<div class="${classes.join(' ')}" ${attributes.join(' ')}${styleAttribute(style)}></div>`;
      style['object-fit'] = 'contain';
      if (node.r) style['border-radius'] = Array.isArray(node.r) ? node.r.map(px).join(' ') : px(node.r);
      return `<img class="${classes.join(' ')}" ${attributes.join(' ')} src="${asset}" alt=""${styleAttribute(style)}>`;
    }

    if (node.t === 'TEXT') {
      const segment = mainSegment(node) || { f: 'sans-serif', fs: 16, w: 400, c: node.f };
      let tag = levels.get(node.id) || 'p';
      if (context0.button) tag = 'span';
      else if (context0.links && !/^h/.test(tag)) tag = 'a';
      else if (context0.chrome && /^h/.test(tag)) tag = 'p';
      Object.assign(style, textStyle(segment), {
        margin: '0',
        'text-align': { LEFT: 'left', CENTER: 'center', RIGHT: 'right', JUSTIFIED: 'justify' }[node.ta],
        'white-space': node.ar === 'WIDTH_AND_HEIGHT' ? 'nowrap' : undefined,
        overflow: node.ar === 'TRUNCATE' ? 'hidden' : undefined,
        'text-overflow': node.ar === 'TRUNCATE' ? 'ellipsis' : undefined,
        'text-shadow': (node.fx || []).filter((effect) => effect.k === 'ds')
          .map((effect) => `${px(effect.x)} ${px(effect.y)} ${px(effect.b)} ${cssColor(effect.c)}`).join(', ') || undefined,
      });
      if (node.tv === 'CENTER' || node.tv === 'BOTTOM') {
        Object.assign(style, { display: 'flex', 'flex-direction': 'column', 'justify-content': node.tv === 'CENTER' ? 'center' : 'flex-end' });
      }
      const href = tag === 'a' ? ' href="#"' : '';
      entry.tag = tag;
      entry.text = node.txt;
      entry.font = {
        family: segment.f, style: segment.st, weight: segment.w, size: segment.fs,
        line_height: segment.lh ?? 'normal', letter_spacing: segment.ls || 0, color: firstSolid(segment.c),
      };
      const inner = textContent(node, segment);
      const content = style.display === 'flex' ? `<span>${inner}</span>` : inner;
      return `<${tag} class="${classes.join(' ')}" ${attributes.join(' ')}${href}${styleAttribute(style)}>${content}</${tag}>`;
    }

    const fills = node.f || [];
    const imageFill = fills.find((paint) => paint.k === 'i');
    const children = node.c || [];
    if (imageFill && !children.length) {
      const asset = imageFor(node, imageFill);
      entry.asset = asset;
      entry.tag = 'img';
      Object.assign(style, {
        'object-fit': FIT[imageFill.m] || 'cover',
        'border-radius': node.r ? (Array.isArray(node.r) ? node.r.map(px).join(' ') : px(node.r)) : undefined,
      });
      return `<img class="${classes.join(' ')}" ${attributes.join(' ')} src="${asset || ''}" alt="${escapeHtml(name)}"${styleAttribute(style)}>`;
    }

    let tag = 'div';
    if (!parent) tag = 'div';
    else if (context0.depth === 1) tag = sectionTag(name);
    else if (/^\s*nav(igation)?\b/i.test(name)) tag = 'nav';
    else if (BUTTON.test(name) && !inherited.button) tag = 'a';

    // Paint: fills bottom-to-top in Figma, top-to-bottom in CSS.
    const layers = [];
    for (const paint of fills.slice().reverse()) {
      if (paint.k === 's') layers.push({ color: cssColor(paint.c) });
      else if (paint.k === 'g') layers.push({ image: cssGradient(paint, node.w, node.h) });
      else if (paint.k === 'i') {
        const asset = imageFor(node, paint);
        if (asset) layers.push({ image: `url("${asset}")`, size: { FILL: 'cover', FIT: 'contain', TILE: 'auto' }[paint.m] || 'cover' });
      }
    }
    if (layers.length === 1 && layers[0].color) {
      style['background-color'] = layers[0].color;
    } else if (layers.length) {
      style['background-image'] = layers.map((layer) => layer.image || `linear-gradient(${layer.color}, ${layer.color})`).join(', ');
      style['background-size'] = layers.map((layer) => layer.size || 'auto').join(', ');
      style['background-position'] = layers.map(() => 'center').join(', ');
      style['background-repeat'] = layers.map((layer) => (layer.size === 'auto' && layer.image?.startsWith('url') ? 'repeat' : 'no-repeat')).join(', ');
    }
    if (node.r) style['border-radius'] = Array.isArray(node.r) ? node.r.map(px).join(' ') : px(node.r);
    if (node.clip) style.overflow = 'hidden';

    const shadows = (node.fx || []).filter((effect) => effect.k === 'ds' || effect.k === 'is')
      .map((effect) => `${effect.k === 'is' ? 'inset ' : ''}${px(effect.x)} ${px(effect.y)} ${px(effect.b)} ${px(effect.s)} ${cssColor(effect.c)}`);
    const blur = (node.fx || []).find((effect) => effect.k === 'lb');
    const backdrop = (node.fx || []).find((effect) => effect.k === 'bb');
    if (blur) style.filter = `blur(${px(blur.b / 2)})`;
    if (backdrop) style['backdrop-filter'] = `blur(${px(backdrop.b / 2)})`;

    // A stroke never moves Figma's children unless the frame includes strokes in its layout, which
    // is exactly CSS border-box; otherwise the border is taken out of the padding, or drawn inset.
    const flex = usesFlex(node, absolute);
    const padding = flex ? [...node.p] : [0, 0, 0, 0];
    let border = [0, 0, 0, 0];
    const strokeColor = firstSolid(node.s);
    if (strokeColor) {
      const widths = strokeWidths(node);
      const dashed = node.dash ? 'dashed' : 'solid';
      const absorbed = !flex || node.sil || widths.every((width, index) => padding[index] >= width);
      if (node.sa === 'INSIDE' && absorbed) {
        border = widths;
        const sides = ['top', 'right', 'bottom', 'left'];
        widths.forEach((width, index) => {
          if (width) style[`border-${sides[index]}`] = `${px(width)} ${dashed} ${strokeColor}`;
        });
        if (flex && !node.sil) for (let index = 0; index < 4; index += 1) padding[index] -= widths[index];
      } else if (node.sa === 'INSIDE') {
        const [t, r, b, l] = widths;
        if (t) shadows.push(`inset 0 ${px(t)} 0 0 ${strokeColor}`);
        if (b) shadows.push(`inset 0 ${px(-b)} 0 0 ${strokeColor}`);
        if (l) shadows.push(`inset ${px(l)} 0 0 0 ${strokeColor}`);
        if (r) shadows.push(`inset ${px(-r)} 0 0 0 ${strokeColor}`);
      } else {
        const width = Math.max(...widths);
        style.outline = `${px(width)} ${dashed} ${strokeColor}`;
        if (node.sa === 'CENTER') style['outline-offset'] = px(-width / 2);
      }
      entry.stroke = { color: strokeColor, widths, align: node.sa };
    }
    if (shadows.length) style['box-shadow'] = shadows.join(', ');

    if (flex) {
      Object.assign(style, {
        display: 'flex',
        'flex-direction': node.lm === 'H' ? 'row' : 'column',
        'flex-wrap': node.wrap ? 'wrap' : undefined,
        'align-content': node.wrap ? 'flex-start' : undefined,
        'justify-content': JUSTIFY[node.pa] || 'flex-start',
        'align-items': ALIGN[node.ca] || 'flex-start',
        gap: node.wrap ? `${px(node.cgap || 0)} ${px(node.gap)}` : px(node.gap),
        padding: padding.map(px).join(' '),
      });
      attributes.push('data-figma-layout="flex"');
    }
    if (node.lm) {
      entry.layout = {
        direction: node.lm === 'H' ? 'row' : node.lm === 'V' ? 'column' : 'grid',
        gap: node.gap, wrap_gap: node.cgap, padding: node.p, justify: JUSTIFY[node.pa], align: ALIGN[node.ca],
        wrap: Boolean(node.wrap),
      };
    }
    entry.tag = tag;
    entry.fills = fills.map((paint) => (paint.k === 's' ? cssColor(paint.c) : paint.k === 'g' ? 'gradient' : 'image'));
    if (node.r) entry.radius = node.r;
    if (shadows.length) entry.shadows = shadows;

    const self = { ...node, border };
    const inner = children.map((child) => render0(child, self, context0)).join('');
    const href = tag === 'a' ? ' href="#"' : '';
    return `<${tag} class="${classes.join(' ')}" ${attributes.join(' ')}${href}${styleAttribute(style)}>${inner}</${tag}>`;
  };

  const html = render0(frame.tree, null, { depth: -1, chrome: false, button: false, links: false });
  // The frame root carries the breakpoint; the selection script keeps exactly one of them.
  return html.replace(/^<div class="/, `<div data-width="${Math.round(frame.w)}" class="figma-frame `);
}

function fontLinks(fonts) {
  const byFamily = new Map();
  for (const font of fonts || []) {
    if (!byFamily.has(font.f)) byFamily.set(font.f, new Set());
    byFamily.get(font.f).add(`${/italic/i.test(font.st) ? 1 : 0},${font.w}`);
  }
  return [...byFamily.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([family, pairs]) => {
    const axes = [...pairs].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(';');
    return `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, '+')}:ital,wght@${axes}&display=block`;
  });
}

function tokens(dump) {
  const colors = new Map();
  const typography = new Map();
  const spacing = new Map();
  const radii = new Map();
  const count = (map, key, extra) => {
    const entry = map.get(key) || { ...extra, count: 0 };
    entry.count += 1;
    map.set(key, entry);
  };
  for (const frame of dump.frames) {
    walk(frame.tree, (node) => {
      for (const paint of [...(node.f || []), ...(node.s || [])]) if (paint.k === 's') count(colors, cssColor(paint.c), { value: cssColor(paint.c) });
      for (const segment of node.seg || []) {
        const key = [segment.f, segment.w, segment.fs, segment.lh, segment.ls].join('|');
        count(typography, key, {
          family: segment.f, style: segment.st, weight: segment.w, size: segment.fs,
          line_height: segment.lh ?? 'normal', letter_spacing: segment.ls || 0, sample: node.txt.slice(0, 40),
        });
        for (const paint of segment.c || []) if (paint.k === 's') count(colors, cssColor(paint.c), { value: cssColor(paint.c) });
      }
      if (node.lm) {
        for (const value of [node.gap, node.cgap, ...(node.p || [])]) if (value) count(spacing, value, { value });
      }
      if (node.r) for (const value of [].concat(node.r)) if (value) count(radii, value, { value });
    });
  }
  const sorted = (map) => [...map.values()].sort((a, b) => b.count - a.count);
  return {
    colors: sorted(colors), typography: sorted(typography), spacing: sorted(spacing), radii: sorted(radii),
  };
}

/**
 * Builds index.html, assets/, design.json and snapshot.json inside `captureDir`.
 * @param {{ captureDir: string, overlay?: boolean, absolute?: Iterable<string> }} options
 */
export function buildFigmaSnapshot({ captureDir, overlay = true, absolute = [] }) {
  const capture = JSON.parse(fs.readFileSync(path.join(captureDir, 'capture.json'), 'utf8'));
  const dump = JSON.parse(fs.readFileSync(path.join(captureDir, 'dump.json'), 'utf8'));
  if (dump.error) throw new Error(`Figma capture reported: ${dump.error}`);
  const absoluteIds = new Set(absolute);
  const assets = createAssets(captureDir);
  const warnings = [...(dump.warnings || [])];
  const images = Object.fromEntries(Object.entries(capture.images || {}).map(([hash, file]) => [hash, {
    file: path.join(captureDir, file),
    extension: EXTENSION[path.extname(file).slice(1).toLowerCase()] || 'png',
  }]));
  const design = {
    schema_version: 1,
    source: { figma_url: capture.figma_url, file_key: capture.file_key, node_id: capture.node_id },
    breakpoints: [],
    frames: [],
    tokens: tokens(dump),
    fonts: dump.fonts || [],
    nodes: {},
  };

  const frames = dump.frames.slice().sort((a, b) => a.w - b.w);
  const rendered = [];
  const overlays = [];
  for (const frame of frames) {
    const meta = (capture.frames || []).find((entry) => entry.id === frame.id) || {};
    let render = null;
    if (meta.render && fs.existsSync(path.join(captureDir, meta.render))) {
      const png = PNG.sync.read(fs.readFileSync(path.join(captureDir, meta.render)));
      // A frame that does not clip exports its overflow too; `rb` is where that render starts.
      const offsetX = frame.rb ? -frame.rb.x : 0;
      const offsetY = frame.rb ? -frame.rb.y : 0;
      render = { png, offsetX, offsetY, file: meta.render };
      overlays.push({ id: frame.id, width: png.width, height: png.height, left: -offsetX, top: -offsetY, file: meta.render });
    } else {
      warnings.push(`frame ${frame.id} "${frame.name}" has no render; the snapshot shows the reconstruction only`);
    }
    rendered.push(renderFrame(frame, {
      assets, images, render, absolute: absoluteIds, design, warnings,
    }));
    design.breakpoints.push(Math.round(frame.w));
    design.frames.push({
      id: frame.id, name: frame.name, width: frame.w, height: frame.h, render: meta.render || null,
      sections: (frame.tree.c || []).map((child) => ({ id: child.id, name: child.n, tag: design.nodes[child.id]?.tag, box: design.nodes[child.id]?.box })),
    });
  }

  const background = firstSolid(frames[frames.length - 1]?.tree?.f) || '#ffffff';
  const overlayCss = overlays.map((entry) => `body.figma-overlay[data-frame="${entry.id}"]::after { left: ${px(entry.left)}; top: ${px(entry.top)}; `
    + `width: ${px(entry.width)}; height: ${px(entry.height)}; background-image: url("${entry.file}"); }`).join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="design/site-url/tools/lib/figma-snapshot.mjs">
<title>${escapeHtml(dump.root?.name || 'Figma design')}</title>
${fontLinks(dump.fonts).map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}">`).join('\n')}
<style>
html, body { margin: 0; padding: 0; }
body { position: relative; background: ${background}; -webkit-font-smoothing: antialiased; }
.figma-frame, .figma-frame * { box-sizing: border-box; }
.figma-frame :is(p, h1, h2, h3, h4, h5, h6) { margin: 0; }
.figma-frame a { color: inherit; text-decoration: none; }
.figma-frame img { display: block; }
body.figma-overlay::after { content: ""; position: absolute; pointer-events: none; z-index: 2147483647; background-repeat: no-repeat; background-size: 100% 100%; }
${overlayCss}
</style>
</head>
<body>
${rendered.join('\n')}
<script>
(() => {
  // One Figma frame per breakpoint: keep the widest frame that fits the viewport.
  const frames = Array.from(document.querySelectorAll('.figma-frame'));
  const fit = frames.filter((frame) => Number(frame.dataset.width) <= window.innerWidth);
  const chosen = fit.length ? fit[fit.length - 1] : frames[0];
  for (const frame of frames) if (frame !== chosen) frame.remove();
  document.body.dataset.frame = chosen.dataset.figmaId;
  if (${overlay ? 'true' : 'false'} && !/[?&]overlay=0\\b/.test(location.search)) document.body.classList.add('figma-overlay');
})();
</script>
</body>
</html>
`;
  const indexPath = path.join(captureDir, SNAPSHOT_FILE);
  fs.writeFileSync(indexPath, html, 'utf8');
  fs.writeFileSync(path.join(captureDir, 'design.json'), `${JSON.stringify(design, null, 2)}\n`, 'utf8');

  return {
    indexPath,
    url: pathToFileURL(indexPath).href,
    breakpoints: design.breakpoints,
    frames: design.frames,
    fonts: fontLinks(dump.fonts),
    assets: assets.files,
    warnings,
    absolute: [...absoluteIds],
  };
}

/** Expected box of every node, keyed by frame width, for the geometry check. */
export function expectedBoxes(dump) {
  const byWidth = {};
  for (const frame of dump.frames) {
    const boxes = {};
    walk(frame.tree, (node, parent) => {
      boxes[node.id] = { x: node.x, y: node.y, w: node.w, h: node.h, parent: parent?.id || null };
    });
    byWidth[Math.round(frame.w)] = boxes;
  }
  return byWidth;
}
