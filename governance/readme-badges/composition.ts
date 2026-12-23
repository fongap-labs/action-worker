import { createHash } from "node:crypto";
import type { Language } from "./languages.ts";

export const asset = "docs/assets/language-composition.svg";
const begin = "<!-- BEGIN GENERATED readme-language-stats -->";
const end = "<!-- END GENERATED readme-language-stats -->";
const heading = "## 仓库语言构成";
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const escapeXml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
export function ink(color: string) {
  const [r = 0, g = 0, b = 0] = color
    .slice(1)
    .match(/../g)!
    .map((x) => Number.parseInt(x, 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000" : "#fff";
}
function fit(text: string, width: number, size: number) {
  return text.length * size * 0.74 > width
    ? ` textLength="${width}" lengthAdjust="spacingAndGlyphs"`
    : "";
}
export function chart(data: Language[]) {
  const total = data.reduce((n, d) => n + d.bytes, 0);
  if (!total) return null;
  const rows = data.filter((d, i) => !i || d.bytes * 1000 >= total);
  const other = total - rows.reduce((n, d) => n + d.bytes, 0);
  if (other) rows.push({ name: "Other", bytes: other, color: "#8b949e" });
  const height = Math.max(240, rows.length * 24 + 24),
    cy = height / 2;
  const pct = (d: Language) => `${((100 * d.bytes) / total).toFixed(1)}%`;
  const first = rows[0];
  if (!first) return null;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="${height}" viewBox="0 0 480 ${height}" role="img" aria-label="${rows.map((d) => `${escapeXml(d.name)} ${pct(d)}`).join(", ")}">`,
    "<style>svg{font-family:system-ui,sans-serif;fill:#1f2328;font-variant-numeric:tabular-nums}@media(prefers-color-scheme:dark){svg{fill:#f0f6fc}}</style>",
  ];
  let sum = 0;
  const labels = [];
  for (const [index, d] of rows.entries()) {
    const share = d.bytes / total,
      angle = (360 * (sum + d.bytes / 2)) / total;
    const y = cy + (index - (rows.length - 1) / 2) * 24;
    parts.push(
      `<circle cx="123" cy="${cy}" r="90" fill="none" stroke="${d.color}" stroke-width="30" pathLength="1" stroke-dasharray="${share} 1" transform="rotate(${(360 * sum) / total - 90} 123 ${cy})"/>`,
      `<g font-size="13"><circle cx="258" cy="${y}" r="6" fill="${d.color}"/><text x="272" y="${y + 4.5}"${fit(d.name, 131, 13)}>${escapeXml(d.name)}</text><text x="462" y="${y + 4.5}" text-anchor="end">${pct(d)}</text></g>`,
    );
    if (share >= 0.05) {
      const width = Math.min(40, share * 2 * Math.PI * 78 - 4);
      labels.push(
        `<text font-size="11" font-weight="600" fill="${ink(d.color)}" transform="translate(123 ${cy}) rotate(${angle}) translate(0 -90) rotate(${angle > 90 && angle < 270 ? 180 : 0})" y="4"${fit(pct(d), width, 11)}>${pct(d)}</text>`,
      );
    }
    sum += d.bytes;
  }
  parts.push(
    '<g text-anchor="middle">',
    ...labels,
    `<text x="123" y="${cy - 13}" font-size="16"${fit(first.name, 124, 16)}>${escapeXml(first.name)}</text>`,
    `<text x="123" y="${cy + 27}" font-size="36" font-weight="600"${fit(pct(first), 128, 36)}>${pct(first)}</text>`,
    "</g>",
    "</svg>",
    "",
  );
  const body = parts.join("\n");
  return `<!-- action-worker multi-product ${digest(body)} -->\n${body}`;
}
export function owned(svg: string | null) {
  return Boolean(
    svg &&
      svg.startsWith(
        `<!-- action-worker multi-product ${digest(svg.slice(svg.indexOf("\n") + 1))} -->\n`,
      ),
  );
}
export function rewrite(readme: string, show: boolean) {
  const eol = readme.includes("\r\n") ? "\r\n" : "\n";
  const block = [
    heading,
    "",
    begin,
    '<div align="center">',
    `<img src="${asset}" width="480" alt="仓库语言构成">`,
    "</div>",
    end,
  ].join(eol);
  let text = readme;
  if (text.includes(begin) || text.includes(end)) {
    if (
      text.split(begin).length !== 2 ||
      text.split(end).length !== 2 ||
      text.indexOf(end) < text.indexOf(begin)
    )
      throw Error("Ambiguous generated markers");
    const region = text.slice(
      text.indexOf(begin),
      text.indexOf(end) + end.length,
    );
    if (text.includes(block))
      text = text.replace(block + eol, "").replace(block, "");
    else if (
      show &&
      /^<!-- BEGIN GENERATED readme-language-stats -->\r?\n<img src="docs\/assets\/language-composition\.svg" width="80%" alt="语言构成：[^"\r\n]+">\r?\n<!-- END GENERATED readme-language-stats -->$/.test(
        region,
      )
    )
      text = text.replace(region + eol + eol, "").replace(region, "");
    else throw Error("Unrecognized README region");
  }
  if (show && (text.includes(heading) || text.includes(asset)))
    throw Error("Manual language section or image");
  if (!show)
    return text.endsWith(eol + eol) ? text.slice(0, -eol.length) : text;
  return (
    text +
    (text.endsWith(eol + eol) ? "" : text.endsWith(eol) ? eol : eol + eol) +
    block +
    eol
  );
}
