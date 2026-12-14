import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * jsdom has no layout, so axe can't check colour contrast on rendered pages.
 * This checks the palette in globals.css instead: every text colour against
 * every background it is used on must reach WCAG AA for normal text (4.5:1).
 */
const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
const vars = new Map([...root.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => [m[1]!, m[2]!]));

function color(name: string): string {
  if (name === "white") return "#ffffff";
  const value = vars.get(name);
  if (value === undefined) throw new Error(`--${name} is not a 6-digit hex colour in :root`);
  return value;
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

// Text colour → backgrounds it appears on (page, adverse rows, notices and the start divider).
const PAIRS: [string, string][] = [
  ["text", "white"],
  ["muted", "white"],
  ["accent", "white"],
  ["text", "adverse-bg"],
  ["muted", "adverse-bg"],
  ["accent", "adverse-bg"],
  ["adverse", "adverse-bg"],
  ["text", "marker-bg"],
  ["accent", "marker-bg"],
  ["marker", "marker-bg"],
];

describe("palette contrast", () => {
  it("computes the WCAG ratio", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  it.each(PAIRS)("--%s on %s reaches 4.5:1", (fg, bg) => {
    expect(contrast(color(fg), color(bg))).toBeGreaterThanOrEqual(4.5);
  });

  it("uses a visible focus outline in the accent colour (3:1 against the page)", () => {
    expect(css).toMatch(/a:focus-visible,[^{]*input:focus-visible,[^{]*\{\s*outline: 3px solid var\(--accent\)/);
    expect(contrast(color("accent"), "#ffffff")).toBeGreaterThanOrEqual(3);
  });
});
