/**
 * Transport for the Figma dump. `use_figma` refuses a script result over 48,000 bytes, so the dump
 * is packed (JSON-safe ASCII + LZ77, typically 5-10x smaller) and, when still too big, returned in
 * parts: the same read-only script is sent once per part, differing only in its PART constant.
 *
 * `asciiJson`, `packText`, `checksum` and `dumpPart` also run inside Figma's plugin sandbox:
 * dumpScript inlines their source, so they must stay self-contained (no imports, no outer names
 * other than each other).
 */

/** Packed characters per `use_figma` result, well under Figma's 48,000-byte cap. */
export const PART_SIZE = 40000;
/** Part scripts prepared per capture; a design that needs more must be captured in fewer frames. */
export const MAX_PARTS = 8;

/** JSON as printable ASCII without `"`, `\` or `~`, so it needs no escaping inside a JSON string. */
export function asciiJson(value) {
  return JSON.stringify(value)
    .replace(/[\u007e-\uffff'`]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/["\\]/g, (char) => (char === '"' ? "'" : '`'));
}

/** LZ77 over text without `~`: `~<length><distance>` repeats earlier text, everything else is literal. */
export function packText(text) {
  const digits = [];
  for (let code = 33; code < 127; code += 1) if (code !== 34 && code !== 92) digits.push(String.fromCharCode(code));
  const number = (value) => {
    let out = '';
    let rest = value;
    while (rest >= 46) {
      out += digits[46 + (rest % 46)];
      rest = Math.floor(rest / 46);
    }
    return out + digits[rest];
  };
  const MIN = 4;
  const size = text.length;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(size);
  const hash = (at) => Math.imul(text.charCodeAt(at) | (text.charCodeAt(at + 1) << 8)
    | (text.charCodeAt(at + 2) << 16) | (text.charCodeAt(at + 3) << 24), 2654435761) >>> 16;
  const insert = (at) => {
    if (at + MIN > size) return;
    const key = hash(at);
    prev[at] = head[key];
    head[key] = at;
  };
  const out = [];
  let literal = 0;
  let at = 0;
  while (at < size) {
    let bestLength = 0;
    let bestDistance = 0;
    if (at + MIN <= size) {
      let candidate = head[hash(at)];
      for (let depth = 0; candidate >= 0 && depth < 64; depth += 1) {
        if (text.charCodeAt(candidate + bestLength) === text.charCodeAt(at + bestLength)) {
          let length = 0;
          while (at + length < size && text.charCodeAt(candidate + length) === text.charCodeAt(at + length)) length += 1;
          if (length > bestLength) {
            bestLength = length;
            bestDistance = at - candidate;
          }
        }
        candidate = prev[candidate];
      }
    }
    const token = bestLength >= MIN ? `~${number(bestLength - MIN)}${number(bestDistance - 1)}` : '';
    if (token && token.length < bestLength) {
      if (literal < at) out.push(text.slice(literal, at));
      out.push(token);
      for (let step = 0; step < bestLength; step += 1) insert(at + step);
      at += bestLength;
      literal = at;
    } else {
      insert(at);
      at += 1;
    }
  }
  if (literal < size) out.push(text.slice(literal));
  return out.join('');
}

/** 32-bit FNV-1a, to prove the parts were joined back into exactly what Figma packed. */
export function checksum(text) {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) hash = Math.imul(hash ^ text.charCodeAt(at), 16777619);
  return (hash >>> 0).toString(16);
}

/** The `use_figma` result for one part of the packed dump. */
export function dumpPart(data, part, size, max) {
  const packed = packText(asciiJson(data));
  const parts = Math.max(1, Math.ceil(packed.length / size));
  if (parts > max) {
    return {
      v: 2,
      error: `the design needs ${parts} use_figma calls, more than ${max}; pass --figma-frames with fewer frames or link a smaller node`,
      summary: data.summary,
    };
  }
  return {
    v: 2, part, parts, summary: data.summary, sum: checksum(packed), length: packed.length,
    data: packed.slice(part * size, (part + 1) * size),
  };
}

/** Reverses packText. */
export function unpackText(packed) {
  const value = new Map();
  for (let code = 33; code < 127; code += 1) if (code !== 34 && code !== 92) value.set(String.fromCharCode(code), value.size);
  const out = [];
  let at = 0;
  const number = () => {
    let result = 0;
    let scale = 1;
    for (;;) {
      const digit = value.get(packed[at]);
      at += 1;
      if (digit === undefined) throw new Error(`corrupt packed text at ${at - 1}`);
      if (digit < 46) return result + digit * scale;
      result += (digit - 46) * scale;
      scale *= 46;
    }
  };
  while (at < packed.length) {
    if (packed[at] !== '~') {
      out.push(packed.charCodeAt(at));
      at += 1;
      continue;
    }
    at += 1;
    const length = number() + 4;
    const distance = number() + 1;
    if (distance > out.length) throw new Error(`corrupt packed text at ${at}`);
    const from = out.length - distance;
    for (let step = 0; step < length; step += 1) out.push(out[from + step]);
  }
  let text = '';
  for (let start = 0; start < out.length; start += 8192) text += String.fromCharCode(...out.slice(start, start + 8192));
  return text;
}

/** Reverses asciiJson. */
export function parseAsciiJson(text) {
  return JSON.parse(text.replace(/['`]/g, (char) => (char === "'" ? '"' : '\\')));
}

/** Joins the parts returned by `use_figma` (a Map of part number to data) back into the dump. */
export function unpackDump({ parts, sum, length }, chunks) {
  const packed = Array.from({ length: parts }, (_, part) => chunks.get(part) ?? '').join('');
  if (packed.length !== length || checksum(packed) !== sum) {
    throw new Error(`its ${parts} part(s) do not add up to what Figma sent; a result was cut short`);
  }
  return parseAsciiJson(unpackText(packed));
}

/** The plugin-side functions, as source to inline into the dump script. */
export const PACK_SOURCE = [asciiJson, packText, checksum, dumpPart].map((fn) => fn.toString()).join('\n');
