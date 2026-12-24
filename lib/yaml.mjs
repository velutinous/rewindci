// A small YAML reader for GitHub Actions workflow files: block maps and lists, flow lists and maps,
// quoted and plain scalars, and block scalars (| and >). Anchors, aliases, tags and multi-document
// files are refused with a clear message instead of being read wrongly.

export class YamlError extends Error {}

function stripComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote && !(quote === '"' && text[i - 1] === "\\")) quote = null; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

function scalar(raw) {
  const text = raw.trim();
  if (text === "" || text === "~" || text === "null") return null;
  if (text[0] === '"') { try { return JSON.parse(text); } catch { throw new YamlError(`Can't read the quoted text ${text}`); } }
  if (text[0] === "'") return text.slice(1, -1).replace(/''/g, "'");
  if (text[0] === "[" || text[0] === "{") return flow(text);
  if (text[0] === "&" || text[0] === "*" || text.startsWith("!!")) throw new YamlError(`YAML anchors, aliases and tags are not supported: ${text}`);
  if (text === "true" || text === "false") return text === "true";
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

function flow(text) {
  let i = 0;
  const skip = () => { while (/\s/.test(text[i] ?? "")) i++; };
  const value = () => {
    skip();
    if (text[i] === "[") {
      i++; const list = [];
      for (;;) { skip(); if (text[i] === "]") { i++; return list; } list.push(value()); skip(); if (text[i] === ",") i++; else if (text[i] !== "]") throw new YamlError(`Unclosed list in ${text}`); }
    }
    if (text[i] === "{") {
      i++; const map = {};
      for (;;) {
        skip(); if (text[i] === "}") { i++; return map; }
        const key = String(token(":")); skip();
        if (text[i] !== ":") throw new YamlError(`Expected ":" in ${text}`);
        i++; map[key] = value(); skip();
        if (text[i] === ",") i++; else if (text[i] !== "}") throw new YamlError(`Unclosed map in ${text}`);
      }
    }
    return token(",]}");
  };
  const token = (stops) => {
    skip();
    const start = i;
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i++];
      while (i < text.length && (text[i] !== quote || (quote === '"' && text[i - 1] === "\\"))) i++;
      i++;
      return scalar(text.slice(start, i));
    }
    while (i < text.length && !stops.includes(text[i])) i++;
    return scalar(text.slice(start, i));
  };
  const out = value();
  skip();
  if (i < text.length) throw new YamlError(`Unexpected text after ${text.slice(0, i)}`);
  return out;
}

function keyAndRest(text) {
  // "key: value", with the key possibly quoted; a colon inside a plain value does not count unless followed by a space
  const quoted = /^(["'])((?:(?!\1).)*)\1\s*:(?:\s+(.*))?$/.exec(text);
  if (quoted) return [quoted[2], quoted[3] ?? ""];
  const plain = /^([^\s:#\[\]{},"'][^:#]*?)\s*:(?:\s+(.*))?$/.exec(text);
  return plain ? [plain[1], plain[2] ?? ""] : null;
}

export function parse(source) {
  const lines = [];
  for (const raw of source.replace(/\r\n?/g, "\n").split("\n")) {
    lines.push({ raw, indent: raw.length - raw.trimStart().length, text: stripComment(raw).trim() });
  }
  if (lines.some((l) => l.raw.trim() === "---" ) && lines.findIndex((l) => l.raw.trim() === "---") > lines.findIndex((l) => l.text)) throw new YamlError("Files with more than one YAML document are not supported.");
  let at = 0;
  const skipBlank = () => { while (at < lines.length && (!lines[at].text || lines[at].raw.trim() === "---")) at++; };

  function blockScalar(header, parentIndent) {
    const folded = header[0] === ">", keep = header.includes("+"), strip = header.includes("-");
    const body = [];
    let indent = null;
    while (at < lines.length) {
      const { raw } = lines[at];
      if (raw.trim() === "") { body.push(""); at++; continue; }
      const own = raw.length - raw.trimStart().length;
      if (own <= parentIndent) break;
      indent ??= own;
      body.push(raw.slice(Math.min(indent, own)));
      at++;
    }
    while (!keep && body.length && body[body.length - 1] === "") body.pop();
    let text = folded ? body.join("\n").replace(/([^\n])\n(?!\n|\s)/g, "$1 ") : body.join("\n");
    if (!strip) text += "\n";
    return text;
  }

  function valueAfter(rest, indent) {
    if (/^[|>][+-]?\d*$/.test(rest)) return blockScalar(rest, indent);
    if (rest !== "") {
      // a plain or quoted value can run over following, deeper lines
      let text = rest;
      if (/^["']/.test(rest) && !/^(["']).*\1$/.test(rest)) while (at < lines.length && !new RegExp(`${rest[0]}$`).test(text)) text += " " + lines[at++].text;
      return scalar(text);
    }
    skipBlank();
    if (at >= lines.length) return null;
    const next = lines[at];
    if (next.indent > indent) return block(next.indent);
    if (next.indent === indent && next.text.startsWith("- ") || next.indent === indent && next.text === "-") return list(indent);
    return null;
  }

  function list(indent) {
    const out = [];
    for (;;) {
      skipBlank();
      if (at >= lines.length) break;
      const line = lines[at];
      if (line.indent !== indent || !(line.text === "-" || line.text.startsWith("- "))) break;
      const rest = line.text.slice(1).trim();
      const inner = indent + (line.raw.slice(indent + 1).length - line.raw.slice(indent + 1).trimStart().length) + 1;
      if (rest === "") { at++; skipBlank(); out.push(at < lines.length && lines[at].indent > indent ? block(lines[at].indent) : null); continue; }
      const pair = /^[|>]/.test(rest) || /^[\[{"']/.test(rest) ? null : keyAndRest(rest);
      if (pair) {
        // "- key: value" starts a map whose other keys sit at the same column as this key
        lines[at] = { raw: " ".repeat(inner) + rest, indent: inner, text: rest };
        out.push(map(inner));
      } else { at++; out.push(valueAfter(rest, indent)); }
    }
    return out;
  }

  function map(indent) {
    const out = {};
    for (;;) {
      skipBlank();
      if (at >= lines.length) break;
      const line = lines[at];
      if (line.indent !== indent) { if (line.indent > indent) throw new YamlError(`Unexpected indentation at line ${at + 1}: ${line.raw.trim()}`); break; }
      if (line.text.startsWith("- ") || line.text === "-") break;
      const pair = keyAndRest(line.text);
      if (!pair) throw new YamlError(`Can't read line ${at + 1}: ${line.raw.trim()}`);
      at++;
      out[pair[0]] = valueAfter(pair[1].trim(), indent);
    }
    return out;
  }

  function block(indent) {
    const line = lines[at];
    return line.text.startsWith("- ") || line.text === "-" ? list(indent) : map(indent);
  }

  skipBlank();
  if (at >= lines.length) return null;
  const result = block(lines[at].indent);
  skipBlank();
  if (at < lines.length) throw new YamlError(`Can't read line ${at + 1}: ${lines[at].raw.trim()}`);
  return result;
}
