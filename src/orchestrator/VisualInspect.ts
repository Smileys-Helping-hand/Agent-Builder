/**
 * VisualInspect: looks at a built app the way a person would, at a desk and on a phone, and says what they would
 * trip over. The Verifier's "runs" check says the page loads without errors and is not blank; this says whether it
 * can be used once it has loaded:
 *
 *   - the page is wider than the screen (a phone scrolls sideways), and which elements push it out;
 *   - a picture that did not load;
 *   - text too faint to read against what is behind it (WCAG contrast: below 2:1 is an error, below AA a warning);
 *   - on a phone, buttons and links too small to tap (a warning).
 *
 * It renders in headless Chrome or Edge over the DevTools protocol, at 1280×900 and 390×844, takes a screenshot of
 * each, and returns findings worded as instructions for the next build pass. Findings are measured, not asked of a
 * model, so the same page always gets the same verdict.
 *
 * Build loop: generate → render → inspect (this) → correct (the repair pass gets the findings) → test → verify.
 */
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { WebSocket } from "ws";

import { serve } from "../game/Playtest.js";
import { findBrowser } from "./SiteAudit.js";

export interface VisualFinding {
  severity: "error" | "warning";
  viewport: "desktop" | "phone";
  check: "overflow" | "broken-image" | "contrast" | "tap-target";
  message: string;
}

export interface VisualReport {
  findings: VisualFinding[];
  screenshots: { desktop: string | null; phone: string | null };
  /** Errors block a build; warnings are reported. */
  passed: boolean;
}

export const VIEWPORTS = { desktop: { width: 1280, height: 900, mobile: false }, phone: { width: 390, height: 844, mobile: true } } as const;

/** What the page measures about itself. Runs inside the page; plain JavaScript, no imports. */
export const MEASURE = `(() => {
  // The layout viewport: on a phone, Chrome zooms out to fit a page that is too wide, and innerWidth grows with it.
  const W = document.documentElement.clientWidth;
  const out = { width: W, scrollWidth: document.documentElement.scrollWidth, overflow: [], brokenImages: [], contrast: [], tiny: [] };
  const name = (el) => {
    const cls = typeof el.className === "string" ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join(".") : "";
    const text = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("alt") || "").trim().replace(/\\s+/g, " ").slice(0, 30);
    return el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (cls ? "." + cls : "") + (text ? ' "' + text + '"' : "");
  };
  if (out.scrollWidth > W + 1) {
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.right > W + 1)) continue;
      const parent = el.parentElement;
      if (parent && parent !== document.body && parent.getBoundingClientRect().right > W + 1) continue;
      out.overflow.push({ el: name(el), right: Math.round(r.right) });
      if (out.overflow.length >= 5) break;
    }
  }
  for (const img of Array.from(document.images)) {
    if (img.complete && img.naturalWidth === 0 && getComputedStyle(img).display !== "none") out.brokenImages.push((img.getAttribute("src") || name(img)).slice(0, 80));
  }
  const parse = (c) => {
    const m = /rgba?\\(([^)]+)\\)/.exec(c || "");
    if (!m) return null;
    const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  // The colour painted behind an element's text: what is stacked under the middle of it, not only its ancestors
  // (a hero's headline sits over a sibling <img>). Unknown over a picture, a video, a canvas or a gradient.
  const opaque = (e) => {
    const s = getComputedStyle(e);
    if (/^(IMG|VIDEO|CANVAS|PICTURE|IFRAME)$/.test(e.tagName) || e instanceof SVGElement || (s.backgroundImage && s.backgroundImage !== "none")) return "picture";
    const c = parse(s.backgroundColor);
    return c && c.a >= 0.9 ? c : null;
  };
  const behind = (el, rect) => {
    const x = rect.left + rect.width / 2, y = rect.top + Math.min(rect.height / 2, 20);
    const stack = x >= 0 && y >= 0 && x < W && y < window.innerHeight ? document.elementsFromPoint(x, y) : [];
    const start = stack.indexOf(el);
    const layers = start >= 0 ? stack.slice(start) : [];
    if (!layers.length) for (let e = el; e; e = e.parentElement) layers.push(e);
    for (const e of layers) {
      const found = opaque(e);
      if (found === "picture") return null;
      if (found) return found;
    }
    return parse(getComputedStyle(document.documentElement).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
  };
  let looked = 0;
  for (const el of document.body.querySelectorAll("*")) {
    if (looked >= 500) break;
    if (!Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 1)) continue;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) < 0.1 || r.width === 0 || r.height === 0) continue;
    looked++;
    const fg = parse(s.color);
    const bg = behind(el, r);
    if (!fg || !bg || fg.a < 0.5) continue;
    const a = lum(fg), b = lum(bg);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const size = parseFloat(s.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) out.contrast.push({ el: name(el), ratio: Math.round(ratio * 100) / 100, large });
    if (out.contrast.length >= 12) break;
  }
  if (W < 500) {
    for (const el of document.querySelectorAll("a[href], button, input:not([type=hidden]), select, textarea, [role=button]")) {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || r.width === 0 || r.height === 0) continue;
      // A link inside a sentence is sized by its text; WCAG exempts it.
      if (el.tagName === "A" && s.display === "inline" && el.parentElement && el.parentElement.innerText.trim().length > el.innerText.trim().length + 20) continue;
      if (r.width < 24 || r.height < 24) out.tiny.push({ el: name(el), w: Math.round(r.width), h: Math.round(r.height) });
      if (out.tiny.length >= 8) break;
    }
  }
  return out;
})()`;

interface Measured {
  width: number;
  scrollWidth: number;
  overflow: Array<{ el: string; right: number }>;
  brokenImages: string[];
  contrast: Array<{ el: string; ratio: number; large: boolean }>;
  tiny: Array<{ el: string; w: number; h: number }>;
}

/** Findings from what a page measured at one viewport (exported for tests). */
export function judge(viewport: "desktop" | "phone", m: Measured): VisualFinding[] {
  const found: VisualFinding[] = [];
  if (m.scrollWidth > m.width + 1) {
    found.push({
      severity: "error",
      viewport,
      check: "overflow",
      message: `At ${m.width}px wide the page is ${m.scrollWidth}px wide, so it scrolls sideways${m.overflow.length ? `; pushed out by ${m.overflow.map((o) => `${o.el} (to ${o.right}px)`).join(", ")}` : ""}. Make it fit: max-width: 100%, flex-wrap, or a narrower layout at this width.`
    });
  }
  for (const src of m.brokenImages) found.push({ severity: "error", viewport, check: "broken-image", message: `The picture ${src} does not load. Point it at a file that exists, or remove it.` });
  for (const c of m.contrast) {
    const illegible = c.ratio < 2;
    found.push({
      severity: illegible ? "error" : "warning",
      viewport,
      check: "contrast",
      message: `${c.el}: text contrast ${c.ratio}:1 against what is behind it ${illegible ? "is too faint to read" : `is below the ${c.large ? "3" : "4.5"}:1 readers need`}. Darken the text or lighten the background (or the reverse).`
    });
  }
  for (const t of m.tiny) found.push({ severity: "warning", viewport, check: "tap-target", message: `${t.el} is ${t.w}×${t.h}px on a phone, too small to tap reliably (24px at least, 44px is comfortable).` });
  return found;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const VisualInspect = {
  /**
   * Inspect the built app in `target`: a folder with index.html (served over http so its own files load) or a URL.
   * Screenshots go to `outDir`. Null when there is no browser to look with.
   */
  async inspect(target: string, outDir = path.join(os.tmpdir(), "ab-visual")): Promise<VisualReport | null> {
    const browser = findBrowser();
    if (!browser) return null;
    fs.mkdirSync(outDir, { recursive: true });
    const site = /^https?:\/\//.test(target) ? { url: target, close: () => undefined } : await serve(target);
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ab-visual-profile-"));
    const port = 9450 + Math.floor(Math.random() * 240);
    const chrome = spawn(browser, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--hide-scrollbars", "--no-first-run", "about:blank"], { stdio: "ignore", windowsHide: true });
    const report: VisualReport = { findings: [], screenshots: { desktop: null, phone: null }, passed: false };
    try {
      let socketUrl: string | undefined;
      for (let i = 0; i < 60 && !socketUrl; i++) {
        await sleep(400);
        socketUrl = await fetch(`http://127.0.0.1:${port}/json`)
          .then((r) => r.json() as Promise<Array<{ type: string; webSocketDebuggerUrl: string }>>)
          .then((list) => list.find((t) => t.type === "page")?.webSocketDebuggerUrl)
          .catch(() => undefined);
      }
      if (!socketUrl) throw new Error("The browser did not start.");
      const ws = new WebSocket(socketUrl, { maxPayload: 64 * 1024 * 1024 });
      await new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      let id = 0;
      const waiting = new Map<number, (m: { result?: Record<string, any> }) => void>();
      ws.on("message", (raw) => {
        const message = JSON.parse(String(raw)) as { id?: number; result?: Record<string, any> };
        if (message.id && waiting.has(message.id)) {
          waiting.get(message.id)!(message);
          waiting.delete(message.id);
        }
      });
      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<{ result?: Record<string, any> }>((resolve) => {
          const n = ++id;
          waiting.set(n, resolve);
          ws.send(JSON.stringify({ id: n, method, params }));
        });
      await send("Page.enable");
      await send("Runtime.enable");
      for (const [viewport, size] of Object.entries(VIEWPORTS) as Array<[keyof typeof VIEWPORTS, (typeof VIEWPORTS)[keyof typeof VIEWPORTS]]>) {
        await send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.mobile });
        await send("Page.navigate", { url: site.url });
        // Let scripts draw, fonts settle and pictures arrive.
        await sleep(2500);
        const measured = (await send("Runtime.evaluate", { expression: MEASURE, returnByValue: true })).result?.result?.value as Measured | undefined;
        if (measured) report.findings.push(...judge(viewport, measured));
        const shot = await send("Page.captureScreenshot", { format: "png" });
        if (shot.result?.data) {
          const file = path.join(outDir, `${viewport}.png`);
          fs.writeFileSync(file, Buffer.from(String(shot.result.data), "base64"));
          report.screenshots[viewport] = file;
        }
      }
      ws.close();
    } finally {
      chrome.kill();
      site.close();
      await sleep(600);
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      } catch {
        // left in the temp folder
      }
    }
    report.passed = !report.findings.some((f) => f.severity === "error");
    return report;
  },

  /** The findings as the text a check shows and a repair pass reads. */
  describe(report: VisualReport): string {
    if (report.findings.length === 0) return "Looked at it at 1280px and on a 390px phone: it fits the screen, every picture loads and the text is readable.";
    const errors = report.findings.filter((f) => f.severity === "error");
    const warnings = report.findings.filter((f) => f.severity === "warning");
    return [
      errors.length ? `Looked at it in a browser, and a person would trip over:\n${errors.map((f) => `• (${f.viewport}) ${f.message}`).join("\n")}` : "Looked at it in a browser: nothing blocks a person from using it.",
      warnings.length ? `Worth improving:\n${warnings.slice(0, 10).map((f) => `• (${f.viewport}) ${f.message}`).join("\n")}` : ""
    ]
      .filter(Boolean)
      .join("\n\n");
  }
};
