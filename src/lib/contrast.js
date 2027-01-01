/* WCAG 2 relative luminance and contrast of #RRGGBB / [r, g, b] colours. */
export const rgbOf = (c) => (Array.isArray(c) ? c : [1, 3, 5].map((i) => parseInt(String(c).slice(i, i + 2), 16)));
function luminance(c) {
  const [r, g, b] = rgbOf(c).map((v) => v / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/* What text needs to read (WCAG AA). */
export const TEXT_CONTRAST = 4.5;
