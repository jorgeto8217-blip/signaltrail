import axe from "axe-core";
import { JSDOM } from "jsdom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RootLayout from "../app/layout";

/**
 * Renders a page inside the root layout and loads it into a DOM. Next.js adds
 * the <head> (title from `metadata`) itself, so it is added here the same way.
 */
export function renderDocument(page: ReactNode, title = "SignalTrail"): JSDOM {
  const body = renderToStaticMarkup(<RootLayout>{page}</RootLayout>);
  const html = body.replace(/^<html([^>]*)>/, `<html$1><head><title>${title}</title></head>`);
  return new JSDOM(`<!DOCTYPE html>${html}`, { runScripts: "outside-only", pretendToBeVisual: true });
}

export interface AxeProblem {
  rule: string;
  impact: string | null | undefined;
  targets: string[];
}

/**
 * Runs axe-core with the WCAG 2.1 A/AA rules and best practices. Colour
 * contrast needs real layout, which jsdom doesn't do; `contrast.test.ts`
 * checks the palette instead.
 */
export async function axeProblems(dom: JSDOM): Promise<AxeProblem[]> {
  const window = dom.window as unknown as Window & { axe: typeof axe; eval(source: string): void };
  window.eval(axe.source);
  const results = await window.axe.run(window.document, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] },
    rules: { "color-contrast": { enabled: false } },
    resultTypes: ["violations"],
  });
  return results.violations.map((v) => ({
    rule: v.id,
    impact: v.impact,
    targets: v.nodes.map((n) => n.target.join(" ")),
  }));
}

const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]";

/**
 * Keyboard-only use, checked on the markup: the skip link comes first and
 * lands on a focusable <main>, nothing changes the natural tab order, every
 * link goes somewhere, in-page links have a target on the page, every form
 * can be submitted with a button, and nothing keeps information in a
 * hover-only `title` on an element the keyboard can't reach.
 */
export function keyboardProblems(dom: JSDOM): string[] {
  const document = dom.window.document;
  const problems: string[] = [];
  const focusable = [...document.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.getAttribute("tabindex") !== "-1" && !el.hasAttribute("disabled"),
  );

  const first = focusable[0];
  if (first === undefined || !first.classList.contains("skip-link")) {
    problems.push("the first focusable element is not the skip link");
  }
  const main = document.querySelector("main");
  if (main === null || main.id !== "main" || main.getAttribute("tabindex") !== "-1") {
    problems.push('<main> must be id="main" with tabindex="-1" so the skip link can move focus to it');
  }
  if (document.querySelectorAll("main").length !== 1) problems.push("expected exactly one <main>");

  for (const el of document.querySelectorAll<HTMLElement>("[tabindex]")) {
    if (Number(el.getAttribute("tabindex")) > 0) problems.push(`positive tabindex on <${el.localName}>`);
  }
  for (const a of document.querySelectorAll("a")) {
    const href = a.getAttribute("href");
    if (href === null || href.trim() === "") {
      problems.push(`link without href: "${a.textContent}"`);
    } else if (href.startsWith("#")) {
      const id = decodeURIComponent(href.slice(1));
      if (id === "" || document.getElementById(id) === null) problems.push(`in-page link to missing #${id}`);
    } else if (href.startsWith("javascript:")) {
      problems.push(`script link: "${a.textContent}"`);
    }
  }
  for (const form of document.querySelectorAll("form")) {
    if (form.querySelector('button[type="submit"], input[type="submit"]') === null) {
      problems.push(`form "${form.getAttribute("aria-label") ?? ""}" has no submit button`);
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>("[title]")) {
    if (el.localName === "title") continue;
    const reachable = el.matches(FOCUSABLE) || el.closest("a[href], button") !== null;
    const shown = (el.textContent ?? "").includes(el.getAttribute("title") ?? "");
    if (!reachable && !shown) problems.push(`hover-only title on <${el.localName}>: "${el.getAttribute("title")}"`);
  }
  return problems;
}
