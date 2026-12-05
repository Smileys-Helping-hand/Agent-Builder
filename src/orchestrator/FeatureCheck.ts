/**
 * FeatureCheck: does the built app do what its brief asked, tried the way a person would try it, in a real browser.
 *
 * Each requirement of the spec (FeatureSpec) gets its own fresh page (empty storage). For a behaviour, a tester
 * model looks at the page as a numbered outline (buttons, links, fields, regions), takes one step at a time (click,
 * fill, select, reload) and checks what the page shows. The verdict is not the tester's word:
 *
 *  - "verified" needs a passing check that counts as evidence and no failing check after it. For a behaviour, a check
 *    counts only when the person's actions changed it: text that was NOT on the page at the start and is now, or text
 *    that WAS there earlier in the journey and is now gone. Words a template already shows ("Cancel", "Reference")
 *    prove nothing, so a reworded page cannot pass a booking requirement.
 *  - "failed": the tester found no way to do it, or a check of the result failed and nothing showed it working.
 *  - "partial": something it asked for was shown, but the journey never ended with it working.
 *  - "untested": it could not be tried (no browser, no readable answers, the budget ran out). Untested is not passed.
 *
 * A journey that verified a requirement is kept (data/feature-checks/<build>/journeys.json, outside the project, so
 * the build cannot edit what it is checked with) and replayed on the next pass without the model; only a journey
 * that no longer passes is explored again.
 */
import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { WebSocket } from "ws";

import { serve } from "../game/Playtest.js";
import { GameModeOnError } from "../utils/GameMode.js";
import type { FeatureRequirement, FeatureSpec } from "./FeatureSpec.js";
import { findBrowser } from "./SiteAudit.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── The page, as a tester sees it ───────────────────────────────────────────

/** An element, found again by what it is and says, not by a number that changes as the page does. */
export interface Descriptor {
  kind: string;
  name: string;
  nth: number;
}

export interface OutlineItem extends Descriptor {
  n: number;
  type?: string;
  value?: string;
  options?: string[];
  checked?: boolean;
  disabled?: boolean;
  selected?: boolean;
  href?: string;
}

export interface OutlineRegion extends Descriptor {
  n: number;
  text: string;
}

export interface Outline {
  items: OutlineItem[];
  regions: OutlineRegion[];
  text: string;
}

/** Runs in the page: numbers what a person can use (data-fc) and the regions they read (data-fc-region). */
export const OUTLINE_JS = `(() => {
  const clean = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === "none" || s.visibility === "hidden") return false; }
    return true;
  };
  const labelOf = (el) => {
    const aria = el.getAttribute("aria-label"); if (aria) return aria;
    const by = el.getAttribute("aria-labelledby");
    if (by) { const t = by.split(/\\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" "); if (clean(t)) return t; }
    if (el.labels && el.labels.length) return [...el.labels].map((l) => l.innerText).join(" ");
    return "";
  };
  const kindOf = (el) => {
    const tag = el.tagName.toLowerCase(); const role = el.getAttribute("role");
    if (tag === "a") return "link";
    if (tag === "select") return "select";
    if (tag === "textarea") return "textbox";
    if (tag === "input") { const t = (el.type || "text").toLowerCase(); if (t === "checkbox" || t === "radio") return t; if (t === "submit" || t === "button" || t === "reset") return "button"; return "textbox"; }
    if (tag === "button" || role === "button") return "button";
    return role || "clickable";
  };
  const nameOf = (el, kind) => clean(["textbox", "select", "checkbox", "radio"].includes(kind)
    ? (labelOf(el) || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "")
    : (labelOf(el) || el.innerText || el.value || el.getAttribute("title") || "")).slice(0, 90);
  document.querySelectorAll("[data-fc]").forEach((e) => e.removeAttribute("data-fc"));
  document.querySelectorAll("[data-fc-region]").forEach((e) => e.removeAttribute("data-fc-region"));
  const items = []; const seen = new Map();
  for (const el of document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=tab],[role=radio],[role=checkbox],[role=option],[role=link]')) {
    if (!shown(el)) continue;
    const kind = kindOf(el); const name = nameOf(el, kind);
    const key = kind + "|" + name; const nth = seen.get(key) || 0; seen.set(key, nth + 1);
    const n = items.length + 1; el.setAttribute("data-fc", String(n));
    const item = { n, kind, name, nth };
    if (kind === "textbox") { item.type = (el.type || el.tagName).toLowerCase(); item.value = clean(el.value).slice(0, 40); }
    if (kind === "select") { item.value = clean(el.options[el.selectedIndex] && el.options[el.selectedIndex].text); item.options = [...el.options].map((o) => clean(o.text)).slice(0, 15); }
    if (kind === "checkbox" || kind === "radio") item.checked = !!el.checked;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
    if (["aria-pressed", "aria-selected", "aria-checked", "aria-current"].some((a) => ["true", "page", "step"].includes(el.getAttribute(a) || "")) || /(^|[\\s_-])(selected|active|chosen|current)($|[\\s_-])/i.test(String(el.className || ""))) item.selected = true;
    if (kind === "link") { const h = el.getAttribute("href"); if (h) item.href = h.slice(0, 60); }
    items.push(item);
    if (items.length >= 160) break;
  }
  const regions = []; const rseen = new Map();
  for (const el of document.querySelectorAll('section,form,aside,dialog,table,[role=dialog],[role=region],[role=alert],[role=status],[aria-live]')) {
    if (!shown(el)) continue;
    const heading = el.querySelector("h1,h2,h3,h4,legend,caption");
    const name = clean(el.getAttribute("aria-label") || (heading && heading.innerText) || el.id || el.tagName.toLowerCase()).slice(0, 70);
    const kind = el.tagName.toLowerCase();
    const key = kind + "|" + name; const nth = rseen.get(key) || 0; rseen.set(key, nth + 1);
    const n = regions.length + 1; el.setAttribute("data-fc-region", String(n));
    regions.push({ n, kind, name, nth, text: clean(el.innerText).slice(0, 4000) });
    if (regions.length >= 40) break;
  }
  // A choice the app itself marks (aria-pressed/selected/current, a "selected" or "active" class) is read as a line of
  // text, so choosing a practitioner can be seen and checked like any message. Typed values and the browser's own
  // checkbox and radio ticks are not: they show what the tester did, not what the app did.
  const chosen = items.filter((i) => i.selected && !["textbox", "select", "checkbox", "radio"].includes(i.kind)).map((i) => "Selected: " + i.name);
  return { items, regions, text: (document.body ? document.body.innerText : "") + (chosen.length ? "\\n" + chosen.join("\\n") : "") };
})()`;

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** The model, as the check asks it. maxTokens caps one answer (ModelRouter.generate passes it on). */
export type Ask = (prompt: string, options?: { maxTokens?: number }) => Promise<string>;

/**
 * The longest a tester's, second reader's or colour judge's answer may be: each is one short JSON object (~60
 * tokens). Uncapped, a reply ran on for over 30 minutes on 3 December (8192 tokens at ~4 a second, with the server's
 * context shift never making it stop) and held the whole run.
 */
export const REPLY_TOKENS = 300;

/**
 * Text as a check compares it: norm, and rand amounts written one way, so "R850", "R 850", "R850.00" and "R 850,00"
 * match each other, as do "R1 200", "R1,200" and "R1200". Only the spelling of an amount is forgiven: R850 never
 * matches R580, nor R8500 (each amount ends in a marker, so it matches whole), and the words around it must still be
 * on the page.
 */
export const matchable = (s: string): string =>
  norm(s).replace(/(^|[^a-z0-9])r\s?(\d{1,3}(?:[ , ]\d{3})+|\d+)(?:[.,]00)?(?!\d)/g, (_all, lead: string, amount: string) => `${lead}r${amount.replace(/[ , ]/g, "")}¤`);

/**
 * The lines of a check. A tester copies a card from the page as several lines ("Initial Assessment / R 850 / 60 min")
 * and leaves out one between (its description): each line is then checked on its own (3 December).
 */
export const checkLines = (words: string): string[] => words.split(/\s*\n\s*/).map(matchable).filter(Boolean);

/** Whether the words of a check are in this text (read through matchable): each of its lines, when it has several. */
export const shows = (scope: string, words: string): boolean => {
  const lines = checkLines(words);
  const page = matchable(scope);
  return lines.length > 0 && lines.every((line) => page.includes(line));
};

export interface PaletteEntry {
  role: "background" | "text" | "button" | "heading" | "link";
  hex: string;
  /** Share of the page's visible area (backgrounds) or of its elements (the rest), 0..1. */
  share: number;
}

/** Runs in the page: the colours of backgrounds (by area), text, headings, buttons and links. */
export const PALETTE_JS = `(() => {
  const hex = (c) => { const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?/.exec(c); if (!m || (m[4] !== undefined && Number(m[4]) < 0.5)) return null; return "#" + [m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, "0")).join(""); };
  const tally = { background: new Map(), text: new Map(), button: new Map(), heading: new Map(), link: new Map() };
  const add = (role, c, w) => { const h = hex(c); if (h) tally[role].set(h, (tally[role].get(h) || 0) + w); };
  const page = Math.max(1, document.documentElement.scrollWidth * document.documentElement.scrollHeight);
  add("background", getComputedStyle(document.body).backgroundColor, page * 0.2);
  add("background", getComputedStyle(document.documentElement).backgroundColor, page * 0.1);
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
    const s = getComputedStyle(el); if (s.display === "none" || s.visibility === "hidden") continue;
    add("background", s.backgroundColor, r.width * r.height);
    const tag = el.tagName;
    if (/^H[1-3]$/.test(tag)) add("heading", s.color, 1);
    else if (tag === "BUTTON" || el.getAttribute("role") === "button") add("button", s.backgroundColor, 1);
    else if (tag === "A") add("link", s.color, 1);
    else if (el.childNodes.length && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) add("text", s.color, 1);
  }
  const out = [];
  for (const [role, map] of Object.entries(tally)) {
    const total = [...map.values()].reduce((a, b) => a + b, 0) || 1;
    for (const [h, w] of [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, role === "background" ? 4 : 2)) out.push({ role, hex: h, share: Math.round((w / total) * 100) / 100 });
  }
  return out;
})()`;

/** A rough everyday name for a colour, so a reader need not decode hex: "dark green", "pale sand", "lilac". */
export const colourName = (hex: string): string => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return "unknown";
  const [r, g, b] = [m[1], m[2], m[3]].map((v) => parseInt(v, 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d !== 0) h = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  if (h < 0) h += 360;
  const shade = l < 0.22 ? "dark " : l > 0.85 ? "pale " : l > 0.65 ? "light " : "";
  if (s < 0.12) return l < 0.15 ? "black" : l > 0.92 ? "white" : `${shade}grey`;
  const hue =
    // Warm tints near white (a cream page) read as sand, whatever their computed saturation.
    h < 15 || h >= 345 ? "red" : h < 65 ? (l > 0.85 || (s < 0.55 && l > 0.55) ? "sand" : h < 40 ? "orange" : "yellow") : h < 170 ? "green" : h < 200 ? "teal" : h < 255 ? "blue" : h < 290 ? (l > 0.6 ? "lilac" : "purple") : "pink";
  return `${shade}${hue}`.trim();
};

export const colourPrompt = (req: FeatureRequirement, palette: PaletteEntry[]): string => `A customer asked for this about how their web app looks:
"${req.text}"

The colours the finished app actually uses (measured in a browser):
${palette.map((p) => `- ${p.role}: ${p.hex} (${colourName(p.hex)}), ${Math.round(p.share * 100)}% of ${p.role === "background" ? "the page's area" : `its ${p.role}s`}`).join("\n")}

Do these colours give what they asked for (judge the colours only, not layout)? JSON only: {"shown": true, "why": "one sentence"}`;

export const describeItem = (item: OutlineItem): string => {
  const bits = [`[${item.n}] ${item.kind} "${item.name}"`];
  if (item.type && item.type !== "text") bits.push(`(${item.type})`);
  if (item.value !== undefined) bits.push(`value="${item.value}"`);
  if (item.options) bits.push(`options: ${item.options.map((o) => `"${o}"`).join(", ")}`);
  if (item.checked !== undefined) bits.push(item.checked ? "checked" : "unchecked");
  if (item.selected) bits.push("(selected)");
  if (item.disabled) bits.push("(disabled)");
  if (item.href && /^#/.test(item.href)) bits.push(`→ ${item.href}`);
  return bits.join(" ");
};

/** Lines that are new in `after` (or gone from it), for "what changed after your step". */
export const textChanges = (before: string, after: string): { added: string[]; removed: string[] } => {
  const lines = (s: string) => s.split(/\n+/).map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l.length > 1);
  const a = new Set(lines(before));
  const b = new Set(lines(after));
  return { added: [...b].filter((l) => !a.has(l)), removed: [...a].filter((l) => !b.has(l)) };
};

// ── Steps, checks and the evidence rule ─────────────────────────────────────

export type StepAction = "click" | "fill" | "select" | "reload" | "check";

export interface JourneyStep {
  action: StepAction;
  target?: Descriptor;
  value?: string;
  /** For a check: the words looked for, whether they should be there, and where. */
  text?: string;
  present?: boolean;
  within?: Descriptor;
  ok?: boolean;
  /** Whether this check counts as evidence (see the evidence rule). */
  evidence?: boolean;
  detail?: string;
  /** Lines the page showed for the first time after this step (for the skeptic and the report). */
  added?: string[];
}

/** One moment of the page: all its text, and each region's, keyed by what the region is. */
export interface Snapshot {
  body: string;
  regions: Record<string, string>;
}

export const regionKey = (d: Descriptor) => `${d.kind}|${d.name}|${d.nth}`;

export const snapshotOf = (outline: Outline): Snapshot => ({
  body: matchable(outline.text),
  regions: Object.fromEntries(outline.regions.map((r) => [regionKey(r), matchable(r.text)]))
});

/**
 * Whether a check that passed counts as evidence that a person's actions did something.
 * A content requirement only needs its words on the page. A behaviour needs a change: words that appear were not in
 * the same place at the start; words that are gone were there at some earlier moment of the journey.
 */
export const countsAsEvidence = (kind: FeatureRequirement["kind"], step: Pick<JourneyStep, "text" | "present" | "within">, history: Snapshot[]): boolean => {
  if (kind !== "behaviour") return true;
  const lines = checkLines(step.text ?? "");
  if (lines.length === 0 || history.length === 0) return false;
  const scope = (snap: Snapshot) => (step.within ? snap.regions[regionKey(step.within)] ?? "" : snap.body);
  // Shown now: at least one of its lines was not there at the start. Gone now: all of it was there at some moment.
  if (step.present !== false) return lines.some((line) => !scope(history[0]).includes(line));
  return history.some((snap) => lines.every((line) => scope(snap).includes(line)));
};

export type FeatureStatus = "verified" | "partial" | "failed" | "untested";

/**
 * The verdict on a journey, from its steps alone (the tester's own verdict only says when it stopped):
 * verified when the last check passed and at least one passed check counted as evidence.
 */
export const judgeJourney = (steps: JourneyStep[], testerSaid: "works" | "missing" | null): FeatureStatus => {
  const checks = steps.filter((s) => s.action === "check");
  const evidence = checks.some((c) => c.ok && c.evidence);
  const last = checks[checks.length - 1];
  if (evidence && last?.ok && testerSaid !== "missing") return "verified";
  if (checks.some((c) => c.ok && c.evidence)) return "partial";
  return testerSaid === null && checks.length === 0 ? "untested" : "failed";
};

// ── The browser ─────────────────────────────────────────────────────────────

export class FeaturePage {
  private ws!: WebSocket;
  private id = 0;
  private waiting = new Map<number, (m: { result?: Record<string, any> }) => void>();
  errors: string[] = [];
  private constructor(
    private chrome: ReturnType<typeof spawn>,
    private profile: string,
    private site: { url: string; close: () => void },
    readonly url: string
  ) {}

  /** A headless browser on the built app in `distDir` (a folder with index.html) or a URL. Null with no browser here. */
  static async open(distDir: string, viewport = { width: 1280, height: 900, mobile: false }): Promise<FeaturePage | null> {
    const browser = findBrowser();
    if (!browser) return null;
    const site = /^https?:\/\//.test(distDir) ? { url: distDir, close: () => undefined } : await serve(distDir);
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ab-features-"));
    const port = 9200 + Math.floor(Math.random() * 240);
    const chrome = spawn(browser, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "about:blank"], { stdio: "ignore", windowsHide: true });
    const page = new FeaturePage(chrome, profile, site, site.url);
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
      page.ws = new WebSocket(socketUrl, { maxPayload: 64 * 1024 * 1024 });
      await new Promise((resolve, reject) => {
        page.ws.once("open", resolve);
        page.ws.once("error", reject);
      });
      page.ws.on("message", (raw) => {
        const message = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, any>; result?: Record<string, any> };
        if (message.id && page.waiting.has(message.id)) {
          page.waiting.get(message.id)!(message);
          page.waiting.delete(message.id);
        }
        if (message.method === "Runtime.exceptionThrown") page.errors.push(`script error: ${message.params?.exceptionDetails?.exception?.description ?? message.params?.exceptionDetails?.text}`.slice(0, 300));
      });
      await page.send("Runtime.enable");
      await page.send("Page.enable");
      await page.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
      return page;
    } catch (error) {
      await page.close();
      throw error;
    }
  }

  /** One browser command. A page that never answers (a blocked script, a closed tab) fails it after 30 s, not never. */
  private send(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<{ result?: Record<string, any> }> {
    return new Promise((resolve, reject) => {
      const n = ++this.id;
      const timer = setTimeout(() => {
        this.waiting.delete(n);
        reject(new Error(`the browser did not answer ${method} in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.waiting.set(n, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.ws.send(JSON.stringify({ id: n, method, params }));
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const out = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return out.result?.result?.value as T;
  }

  /** Load the app and wait for it to draw. */
  async load(): Promise<void> {
    await this.send("Page.navigate", { url: this.url });
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (await this.eval<boolean>(`document.readyState === "complete" && !!document.body && document.body.innerText.trim().length > 0`)) break;
    }
    await sleep(400);
  }

  /** A fresh start for the next requirement: nothing saved from the last one. */
  async fresh(): Promise<void> {
    await this.load();
    await this.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} return true; })()`);
    await this.load();
    this.errors = [];
  }

  outline(): Promise<Outline> {
    return this.eval<Outline>(OUTLINE_JS);
  }

  /** The colours a visitor sees most, by role, with how much of the page each covers. */
  palette(): Promise<PaletteEntry[]> {
    return this.eval<PaletteEntry[]>(PALETTE_JS);
  }

  /** Do one step on the element numbered `n` in the latest outline. */
  async act(action: "click" | "fill" | "select", n: number, value = ""): Promise<string> {
    const result = await this.eval<string>(`(() => {
      const el = document.querySelector('[data-fc="${n}"]');
      if (!el) return "no such element";
      el.scrollIntoView({ block: "center" });
      const action = ${JSON.stringify(action)}; const value = ${JSON.stringify(value)};
      if (action === "click") { el.click(); return "ok"; }
      if (action === "fill") {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value");
        if (!setter || !setter.set) return "not a field";
        el.focus(); setter.set.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); el.blur();
        return "ok";
      }
      if (el.tagName !== "SELECT") return "not a list to choose from";
      const want = value.toLowerCase().trim();
      const option = [...el.options].find((o) => o.text.toLowerCase().trim() === want || o.value.toLowerCase() === want) || [...el.options].find((o) => o.text.toLowerCase().includes(want));
      if (!option) return "no option " + JSON.stringify(value);
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, option.value);
      el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok";
    })()`);
    await sleep(350);
    return result ?? "no answer";
  }

  async close(): Promise<void> {
    try {
      this.ws?.close();
    } catch {
      // already closed
    }
    this.chrome.kill();
    this.site.close();
    await sleep(500);
    try {
      fs.rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // left in the temp folder
    }
  }
}

/** The element in `outline` a descriptor names (same kind, name and position among its namesakes). */
export const findItem = (outline: Outline, d: Descriptor): OutlineItem | undefined =>
  outline.items.find((i) => i.kind === d.kind && i.name === d.name && i.nth === d.nth) ??
  // The same control renamed by a count or a selection mark ("Thandi Mokoena ✓") is still the same control.
  outline.items.find((i) => i.kind === d.kind && i.nth === d.nth && i.name.length > 3 && (i.name.startsWith(d.name) || d.name.startsWith(i.name)));

export const findRegion = (outline: Outline, d: Descriptor): OutlineRegion | undefined => outline.regions.find((r) => r.kind === d.kind && r.name === d.name && r.nth === d.nth);

// ── The tester ──────────────────────────────────────────────────────────────

export interface TesterMove {
  action: StepAction | "done";
  target?: number | string;
  value?: string;
  text?: string;
  present?: boolean;
  within?: number | string;
  verdict?: "works" | "missing";
  why?: string;
}

/** The first whole JSON object in a reply (a model that answers with two gets its first one read). */
export const firstObject = (reply: string): string | null => {
  const start = reply.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let quoted = false;
  for (let i = start; i < reply.length; i++) {
    const ch = reply[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return reply.slice(start, i + 1);
  }
  return null;
};

export const parseMove = (reply: string): TesterMove | null => {
  const json = firstObject(reply);
  if (!json) return null;
  try {
    const move = JSON.parse(json) as TesterMove;
    const action = String(move.action ?? "").toLowerCase();
    if (!["click", "fill", "select", "reload", "check", "done"].includes(action)) return null;
    return { ...move, action: action as TesterMove["action"], verdict: move.verdict === "works" || move.verdict === "missing" ? move.verdict : undefined };
  } catch {
    return null;
  }
};

const stepLine = (step: JourneyStep): string => {
  const what =
    step.action === "check"
      ? `check that "${step.text}" is ${step.present === false ? "NOT " : ""}shown${step.within ? ` in ${step.within.kind} "${step.within.name}"` : ""}`
      : step.action === "reload"
        ? "reload the page"
        : `${step.action} ${step.target?.kind ?? ""} "${step.target?.name ?? "?"}"${step.value !== undefined && step.action !== "click" ? ` with "${step.value}"` : ""}`;
  const result = step.action === "check" ? (step.ok ? (step.evidence ? "PASSED" : "passed, but those words were already there before you did anything, so it proves nothing") : "FAILED") : step.ok ? "done" : `did not work (${step.detail})`;
  return `${what} → ${result}`;
};

export const testerPrompt = (
  brief: string,
  req: FeatureRequirement,
  steps: JourneyStep[],
  outline: Outline,
  changes: { added: string[]; removed: string[] } | null,
  note: string,
  plan: string[] = []
): string => {
  const items = outline.items.map(describeItem).join("\n");
  const regions = outline.regions.map((r) => `(S${r.n}) ${r.kind} "${r.name}"`).join("\n");
  const chosen = outline.text.split("\n").filter((l) => l.startsWith("Selected: "));
  return `You are a QA tester checking ONE requirement of a web app, in a real browser, by using it as a customer would.

What the customer asked for:
${brief.slice(0, 1800)}

The requirement (${req.kind}): ${req.text}
How to tell it works: ${req.accept}
${plan.length ? `\nYour plan (follow it in order; if the page differs, do the nearest thing it offers):\n${plan.map((p, i) => `  ${i + 1}. ${p}`).join("\n")}\n` : ""}${chosen.length ? `\nMarked as chosen on the page now: ${chosen.map((l) => `"${l}"`).join(", ")}\n` : ""}
What you have done so far:
${steps.length ? steps.map((s, i) => `${i + 1}. ${stepLine(s)}`).join("\n") : "nothing yet (the page has just opened, with nothing saved)"}
${changes ? `\nAfter your last step, the page now also shows:\n${changes.added.slice(0, 25).map((l) => `+ ${l.slice(0, 140)}`).join("\n") || "(nothing new)"}${changes.removed.length ? `\nand no longer shows:\n${changes.removed.slice(0, 12).map((l) => `- ${l.slice(0, 140)}`).join("\n")}` : ""}\n` : ""}
What you can use on the page now (number, kind, name, state):
${items || "(nothing)"}

Regions of the page:
${regions || "(none)"}

The page's text (start):
${outline.text.replace(/\n{2,}/g, "\n").slice(0, 1500)}
${note ? `\n${note}\n` : ""}
Take ONE step. Answer with ONE JSON object only, one of:
{"action":"click","target":12}
{"action":"fill","target":7,"value":"082 123 4567"}
{"action":"select","target":9,"value":"Follow-up"}
{"action":"reload"}
{"action":"check","text":"exact words you now expect to see","present":true}
{"action":"check","text":"words that should now be gone","present":false,"within":"S3"}
{"action":"done","verdict":"works","why":"one sentence"}
{"action":"done","verdict":"missing","why":"one sentence"}

${req.kind === "content" ? CONTENT_HOW : BEHAVIOUR_HOW}`;
};

/** One call before a behaviour is explored: the steps a customer would take, so the tester follows a route. */
export const planPrompt = (req: FeatureRequirement, outline: Outline): string => `A QA tester is about to check one requirement of a web app by using it in a browser. Write the plan they follow.

Requirement: ${req.text}
How to tell it works: ${req.accept}

What is on the page when it opens (number, kind, name):
${outline.items.slice(0, 60).map(describeItem).join("\n") || "(nothing)"}

The page's text (start):
${outline.text.replace(/\n{2,}/g, "\n").slice(0, 1200)}

Write 3 to 10 short steps, in the order a customer would take them, using the names on the page where you can
("Click Book this on Initial Assessment", "Choose a date with free times", "Fill Phone with 082 123 4567"). Fill every
field a form needs with realistic values. If the requirement is about something being kept, refused or cancelled, first
make the thing (a booking, an order), then do what tests it. End with what to check, in words the page would show.

JSON only: {"plan": ["step", "step", "..."]}`;

export const parsePlan = (reply: string): string[] => {
  const json = firstObject(reply);
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as { plan?: unknown };
    return Array.isArray(parsed.plan) ? parsed.plan.map((p) => String(p).replace(/\s+/g, " ").trim().slice(0, 160)).filter(Boolean).slice(0, 10) : [];
  } catch {
    return [];
  }
};

/** A content requirement is about what the page says: read, check a few words, decide. */
const CONTENT_HOW = `How to test (this requirement is CONTENT: what the page says, not something to do):
- Read the page's text above. If a section is hidden behind a button or tab, click it once.
- Check one or two short, exact phrases from the page that show it (a service name, a price such as "R850", a
  duration such as "45 min"). Copy them as the page writes them.
- As soon as a check PASSES and it shows the requirement, answer done with "works". Do not check every item one by one.
- If the page does not say it anywhere, answer done with "missing".`;

/** A behaviour has to be done and seen to happen; words that were there all along prove nothing. */
const BEHAVIOUR_HOW = `How to test (this requirement is BEHAVIOUR: something the app must do):
- Do what a customer would do (fill fields with realistic values, press the buttons), then check what the page now shows.
- Buttons and links are clicked; only a textbox is filled and only a select is selected. If there is no textbox for
  what you need yet, click what opens the form (a "Book" button, a time, a service) first.
- A choice the app marks as chosen shows as a line "Selected: <name>"; check that line to show a choice took.
- If the page says nothing is available or nothing happened, change a choice (another date, time or option) instead
  of repeating the same click.
- A check passes only on words the page shows; use short, exact words you expect (a name, a time, a message), and
  "within" to look in one region. Words that were on the page before you did anything prove nothing.
- To test that something is kept, reload and check it is still shown. To test that something is refused, try it and
  check for the message or that it did not happen.
- "works" only after a check that PASSED showed the result of your actions. If the app has no way to do this, or it
  does not behave as asked, answer done with "missing" and say what happened.`;

export interface Journey {
  /** Hash of the requirement's text: a journey belongs to what it checks, not to a number. */
  key: string;
  steps: JourneyStep[];
  recordedAt: string;
}

export interface FeatureResult {
  id: string;
  text: string;
  kind: FeatureRequirement["kind"];
  severity: FeatureRequirement["severity"];
  status: FeatureStatus;
  method: "browser journey" | "replayed journey" | "looks check" | "not tried";
  /** high: a journey showed it; medium: measured by the looks check; low: not shown. */
  confidence: "high" | "medium" | "low";
  steps: JourneyStep[];
  why: string;
}

export interface FeatureReport {
  results: FeatureResult[];
  coverage: { required: number; verified: number; partial: number; failed: number; untested: number };
  passed: boolean;
  modelCalls: number;
  durationMs: number;
  errors: string[];
}

export const requirementKey = (req: FeatureRequirement): string => crypto.createHash("sha256").update(`${req.kind}|${norm(req.text)}`).digest("hex").slice(0, 16);

export interface RunOptions {
  /** The built app: a folder with index.html. */
  distDir: string;
  brief: string;
  spec: FeatureSpec;
  /** The tester model. */
  ask: Ask;
  /** Journeys that verified before, by requirement key. */
  journeys?: Record<string, Journey>;
  /** The looks check's verdict, for look requirements (null when it did not run). */
  looks?: { passed: boolean; output: string } | null;
  maxStepsPerRequirement?: number;
  /** Steps for a content requirement, which is read rather than done (default 8, never above maxStepsPerRequirement). */
  maxContentSteps?: number;
  /** Model calls for the whole run; requirements left when it runs out stay untested. */
  budget?: number;
  /** Waits before each try at opening a fresh browser after one stopped answering (default 10 s, 30 s, 60 s). */
  reopenWaitsMs?: number[];
  log?: (line: string) => void;
}

/** Replay a recorded journey without the model. Its steps come back with this run's results. */
export const replay = async (page: FeaturePage, req: FeatureRequirement, journey: Journey): Promise<JourneyStep[]> => {
  await page.fresh();
  let outline = await page.outline();
  const history = [snapshotOf(outline)];
  const out: JourneyStep[] = [];
  for (const recorded of journey.steps) {
    const step: JourneyStep = { action: recorded.action, target: recorded.target, value: recorded.value, text: recorded.text, present: recorded.present, within: recorded.within };
    if (step.action === "reload") {
      await page.load();
      step.ok = true;
    } else if (step.action === "check") {
      const region = step.within ? findRegion(outline, step.within) : undefined;
      const scope = step.within ? region?.text ?? "" : outline.text;
      step.ok = (step.present !== false) === shows(scope, step.text ?? "") && (!step.within || Boolean(region) || step.present === false);
      step.evidence = step.ok && countsAsEvidence(req.kind, step, history);
    } else {
      const item = step.target ? findItem(outline, step.target) : undefined;
      const result = item ? await page.act(step.action, item.n, step.value) : "not on the page any more";
      step.ok = result === "ok";
      step.detail = step.ok ? undefined : result;
    }
    out.push(step);
    if (!step.ok) break;
    outline = await page.outline();
    history.push(snapshotOf(outline));
  }
  return out;
};

/** Why a tester's exploration ended: its own verdict, the step limit, or something that stopped it being tried. */
export type StopReason = "verdict" | "steps" | "budget" | "unreadable" | "error";

/** Explore one requirement with the tester model, one step at a time. */
export const explore = async (
  page: FeaturePage,
  brief: string,
  req: FeatureRequirement,
  ask: Ask,
  maxSteps: number,
  spend: () => boolean
): Promise<{ steps: JourneyStep[]; said: "works" | "missing" | null; why: string; calls: number; stop: StopReason }> => {
  await page.fresh();
  let outline = await page.outline();
  const history = [snapshotOf(outline)];
  const steps: JourneyStep[] = [];
  let changes: { added: string[]; removed: string[] } | null = null;
  let note = "";
  let calls = 0;
  let unreadable = 0;
  let refusedWorks = 0;
  // A behaviour is a route (open the form, choose, fill, confirm, then check): planned once, so the tester follows
  // it instead of wandering. On 3 December, unplanned, it clicked "Book this" 15 times on a day with nothing free.
  let plan: string[] = [];
  if (req.kind === "behaviour" && spend()) {
    calls++;
    try {
      plan = parsePlan(await ask(planPrompt(req, outline), { maxTokens: REPLY_TOKENS }));
    } catch (error) {
      if (error instanceof GameModeOnError) throw error;
    }
  }
  for (let turn = 0; turn < maxSteps + 8 && steps.length < maxSteps; turn++) {
    if (!spend()) return { steps, said: null, why: "the run's budget of tester calls ran out", calls, stop: "budget" };
    calls++;
    let reply: string;
    try {
      reply = await ask(testerPrompt(brief, req, steps, outline, changes, note, plan), { maxTokens: REPLY_TOKENS });
    } catch (error) {
      if (error instanceof GameModeOnError) throw error;
      return { steps, said: null, why: `the tester model could not be asked: ${(error as Error)?.message ?? error}`, calls, stop: "error" };
    }
    note = "";
    const move = parseMove(reply);
    if (!move) {
      if (++unreadable >= 3) return { steps, said: null, why: "the tester's answers could not be read", calls, stop: "unreadable" };
      note = "Your last answer was not one JSON object of the kinds listed. Answer with exactly one.";
      continue;
    }
    unreadable = 0;
    if (move.action === "done") {
      const said = move.verdict ?? "missing";
      // "works" with nothing to show for it is not accepted: told why, the tester goes on (twice), then it is its verdict.
      if (said === "works" && judgeJourney(steps, "works") !== "verified" && refusedWorks < 2) {
        refusedWorks++;
        note = "Not accepted: no check that PASSED has shown the result of your actions yet. Do the steps and check what the page shows.";
        continue;
      }
      return { steps, said, why: String(move.why ?? "").slice(0, 300), calls, stop: "verdict" };
    }
    const targetItem = move.target !== undefined ? outline.items.find((i) => i.n === Number(move.target)) : undefined;
    // Only a textbox takes typing and only a list takes a choice: "fill link Book now" cost a step and said nothing
    // (3 December, seven times in one journey). Refused before it is a step, with what the page does offer.
    if (targetItem && ((move.action === "fill" && targetItem.kind !== "textbox") || (move.action === "select" && targetItem.kind !== "select"))) {
      const want = move.action === "fill" ? "textbox" : "select";
      const offered = outline.items.filter((i) => i.kind === want).map((i) => `[${i.n}] "${i.name}"`).slice(0, 12);
      note = `[${targetItem.n}] is a ${targetItem.kind}: it can only be clicked. ${offered.length ? `The ${want === "textbox" ? "fields you can fill" : "lists you can choose from"} now: ${offered.join(", ")}.` : `There is no ${want} on the page now: click what opens the form (a service, a date, a time, a Book button) first.`}`;
      continue;
    }
    // The same control (by name: a page has many "Book this") three times while the page did not change goes
    // nowhere: the tester is told to change a choice instead.
    const sameControl = (s: JourneyStep) => s.action === move.action && s.value === (move.action === "click" ? undefined : String(move.value ?? "")) && !!targetItem && !!s.target && s.target.kind === targetItem.kind && s.target.name === targetItem.name;
    const recent = steps.slice(-4).filter(sameControl);
    if (move.action !== "check" && move.action !== "reload" && recent.length >= 2 && !(recent[recent.length - 1].added?.length)) {
      note = `You have used "${targetItem?.name.slice(0, 60)}" ${recent.length} times and the page did not change. Do something else: another date, time, option or field, or the next step of your plan.`;
      continue;
    }
    const step: JourneyStep = { action: move.action };
    if (move.action === "reload") {
      await page.load();
      step.ok = true;
    } else if (move.action === "check") {
      step.text = String(move.text ?? "").slice(0, 120);
      step.present = move.present !== false;
      const regionNo = Number(String(move.within ?? "").replace(/^S/i, ""));
      const region = move.within !== undefined && move.within !== "" ? outline.regions.find((r) => r.n === regionNo) : undefined;
      if (region) step.within = { kind: region.kind, name: region.name, nth: region.nth };
      if (!step.text.trim()) {
        note = "A check needs the words to look for.";
        continue;
      }
      // The page has not changed since a check of these words failed: it would fail again (one tester repeated a
      // failing check four times running). It is not run; the tester is told how to word it.
      const lastStep = steps[steps.length - 1];
      if (lastStep?.action === "check" && !lastStep.ok && lastStep.present === step.present && matchable(lastStep.text ?? "") === matchable(step.text)) {
        note = `That check just FAILED and the page has not changed: the page does not show "${step.text.slice(0, 80)}" as written. Copy ONE short line exactly as it appears in the page's text above (a name, or a price), or do something on the page first.`;
        continue;
      }
      step.ok = step.present === shows(region ? region.text : outline.text, step.text);
      step.evidence = step.ok && countsAsEvidence(req.kind, step, history);
      // A check that passed as evidence may be all the requirement needs: the tester is told so, plainly, instead of
      // being left to keep checking (a content requirement once wandered 18 steps past a passing check).
      if (step.evidence) note = `Your last check PASSED. If what you have shown so far covers "how to tell it works", answer {"action":"done","verdict":"works","why":"..."} now. Only if part of it is still not shown, take the next step for that part.`;
    } else {
      const item = outline.items.find((i) => i.n === Number(move.target));
      if (!item) {
        note = `There is no element [${move.target}] on the page now. Use a number from the list.`;
        continue;
      }
      step.target = { kind: item.kind, name: item.name, nth: item.nth };
      if (move.action !== "click") step.value = String(move.value ?? "");
      const result = await page.act(move.action, item.n, step.value);
      step.ok = result === "ok";
      step.detail = step.ok ? undefined : result;
    }
    steps.push(step);
    const before = outline.text;
    outline = await page.outline();
    history.push(snapshotOf(outline));
    changes = step.action === "check" ? null : textChanges(before, outline.text);
    if (changes) step.added = changes.added.slice(0, 6).map((l) => l.slice(0, 120));
    // What a step made appear is the evidence a behaviour needs, and the tester was not using it: on 4 December the
    // first click added "Selected: Thandi Mokoena" and it clicked on for 17 steps without checking it. It is handed
    // the check to make; the check still has to pass as evidence and the second reader still judges it.
    const fresh = changes?.added.map((l) => l.trim()).filter((l) => l.length >= 3 && l.length <= 120).slice(0, 3) ?? [];
    if (req.kind === "behaviour" && step.action !== "check" && step.ok && fresh.length && !note) {
      note = `Your last step made the page show something new: ${fresh.map((l) => `"${l}"`).join(", ")}. If that is how to tell it works (or a part of it), check it now: {"action":"check","text":${JSON.stringify(fresh[0])}}. If it is not, take the next step of your plan.`;
    }
  }
  return { steps, said: null, why: `stopped after ${maxSteps} steps without a verdict`, calls, stop: "steps" };
};

/** The tester's evidence, put to a second reader who did not collect it: does it show the requirement, as asked? */
export const skepticPrompt = (req: FeatureRequirement, steps: JourneyStep[]): string => `A tester says this requirement of a web app works. Decide whether their evidence really shows it.

Requirement (${req.kind}): ${req.text}
How to tell it works: ${req.accept}

What the tester did, and what the page showed after each step:
${steps.map((s, i) => `${i + 1}. ${stepLine(s)}${s.added?.length ? `\n   page then showed: ${s.added.map((l) => `"${l}"`).join(", ")}` : ""}`).join("\n")}

${req.kind === "content" ? SKEPTIC_CONTENT : SKEPTIC_BEHAVIOUR}

JSON only: {"shown": true, "why": "one sentence"}`;

/**
 * Content is what the page says, so words that were there from the start are the evidence (on 3 December the
 * behaviour rule below, given for a price list, made a second reader doubt prices the page showed).
 */
const SKEPTIC_CONTENT = `This requirement is CONTENT: it is met when the page shows the words. A check that PASSED found those exact
words on the page. Answer "shown": true if the words the passing checks found show what "how to tell it works" asks
for (for example a service with its minutes and a price). Messages after other steps do not matter. Answer
"shown": false only if the words found are not what was asked (another service, no price, a placeholder).`;

const SKEPTIC_BEHAVIOUR = `Answer "shown": true only if these steps and what the page showed demonstrate the requirement as described (a generic
"thank you" message does not show a booking was saved; a word that was already on the page shows nothing). Answer
"shown": false if any part of "how to tell it works" was not demonstrated.`;

export const parseSkeptic = (reply: string): { shown: boolean; why: string } | null => {
  const json = firstObject(reply);
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as { shown?: unknown; why?: unknown };
    if (typeof parsed.shown !== "boolean") return null;
    return { shown: parsed.shown, why: String(parsed.why ?? "").slice(0, 300) };
  } catch {
    return null;
  }
};

/** Check every requirement of the spec against the built app. */
export const runFeatureCheck = async (options: RunOptions): Promise<FeatureReport | null> => {
  const started = Date.now();
  const log = options.log ?? (() => undefined);
  let page = await FeaturePage.open(options.distDir);
  if (!page) return null;
  const maxSteps = options.maxStepsPerRequirement ?? 18;
  const contentSteps = Math.min(maxSteps, options.maxContentSteps ?? 8);
  // Enough for every requirement to use all its steps and a second reader (plus the turns a refused or unreadable
  // answer costs): a fixed 150 left the last three of a 13-requirement spec untested (3 December).
  const fullRun = options.spec.requirements.reduce((sum, r) => sum + (r.kind === "look" ? 1 : (r.kind === "content" ? contentSteps : maxSteps) + 10), 0);
  let left = options.budget ?? fullRun;
  // Every model call is spent here, so the count holds when a requirement is cut short by the browser.
  let modelCalls = 0;
  const spend = () => {
    if (left <= 0) return false;
    left--;
    modelCalls++;
    return true;
  };
  const results: FeatureResult[] = [];
  const errors: string[] = [];
  // A browser that stopped answering is opened again, with time for the PC to recover: on 4 December a fresh one
  // also failed to start straight after a stall, and every requirement after it went untested.
  const reopen = async (): Promise<FeaturePage | null> => {
    for (const wait of options.reopenWaitsMs ?? [10_000, 30_000, 60_000]) {
      await sleep(wait);
      const next = await FeaturePage.open(options.distDir).catch(() => null);
      if (next) return next;
    }
    return null;
  };
  const checkOne = async (page: FeaturePage, req: FeatureRequirement): Promise<void> => {
      const base = { id: req.id, text: req.text, kind: req.kind, severity: req.severity };
      if (req.kind === "look") {
        const looks = options.looks;
        // Fit, contrast, phone width: the looks check measures them. A colour asked for is judged on the colours
        // the page really uses, measured here; the looks check says nothing about whether green is green.
        const wantsColour = /\b(colou?rs?|palette|green|blue|red|sand|beige|gold|pink|purple|lilac|orange|yellow|teal|brown|black|white|grey|gray|dark|light|pastel|earthy|warm|cool|calm)\b/i.test(req.text);
        const wantsMeasure = !wantsColour || /\b(contrast|readab\w*|phone|mobile|width|scroll\w*|responsive|accessib\w*|fits?)\b/i.test(req.text);
        let colour: { shown: boolean; why: string } | null = null;
        let palette: PaletteEntry[] = [];
        if (wantsColour && spend()) {
          await page.fresh();
          palette = (await page.palette()) ?? [];
          try {
            colour = parseSkeptic(await options.ask(colourPrompt(req, palette), { maxTokens: REPLY_TOKENS }));
          } catch (error) {
            if (error instanceof GameModeOnError) throw error;
          }
        }
        const colourOk = !wantsColour ? true : colour ? colour.shown : null;
        const measureOk = !wantsMeasure ? true : looks ? looks.passed : null;
        const status: FeatureStatus = colourOk === false || measureOk === false ? "failed" : colourOk === null || measureOk === null ? "untested" : "verified";
        const why = [
          wantsColour ? (colour ? `colours ${colour.shown ? "fit" : "do not fit"}: ${colour.why} (measured: ${palette.slice(0, 5).map((p) => `${p.role} ${p.hex} ${colourName(p.hex)}`).join(", ")})` : "the colours could not be judged") : "",
          wantsMeasure ? (looks ? (looks.passed ? "measured at 1280 px and on a 390 px phone: fits, readable contrast, pictures load" : looks.output.split("\n").slice(0, 4).join(" ")) : "the looks check did not run") : ""
        ]
          .filter(Boolean)
          .join("; ");
        results.push({ ...base, status, method: looks || colour ? "looks check" : "not tried", confidence: status === "verified" ? "medium" : "low", steps: [], why });
        log(`${req.id} ${status}: ${why}`);
        return;
      }
      const known = options.journeys?.[requirementKey(req)];
      if (known) {
        const steps = await replay(page, req, known);
        if (judgeJourney(steps, "works") === "verified" && steps.length === known.steps.length) {
          results.push({ ...base, status: "verified", method: "replayed journey", confidence: "high", steps, why: "the journey that showed it working before still does" });
          log(`${req.id} verified (replayed)`);
          return;
        }
        log(`${req.id}: the recorded journey no longer passes; exploring again`);
      }
      const run = await explore(page, options.brief, req, options.ask, req.kind === "content" ? contentSteps : maxSteps, spend);
      // The tester's verdict, or the step limit, is a verdict on the app; a run that could not be tried is not.
      const judged = judgeJourney(run.steps, run.said);
      let status: FeatureStatus = run.stop === "verdict" || run.stop === "steps" || judged === "verified" ? judged : "untested";
      let why = run.why || (status === "verified" ? "a check after the customer's steps showed it" : "");
      if (status === "verified" && spend()) {
        let verdict: { shown: boolean; why: string } | null = null;
        try {
          verdict = parseSkeptic(await options.ask(skepticPrompt(req, run.steps), { maxTokens: REPLY_TOKENS }));
        } catch (error) {
          if (error instanceof GameModeOnError) throw error;
        }
        if (verdict && !verdict.shown) {
          status = "partial";
          why = `a second reader was not convinced: ${verdict.why}`;
        }
      }
      results.push({
        ...base,
        status,
        method: run.steps.length || run.said ? "browser journey" : "not tried",
        confidence: status === "verified" ? "high" : "low",
        steps: run.steps,
        why
      });
      log(`${req.id} ${status}: ${why}`);
  };
  try {
    for (const req of options.spec.requirements) {
      // A page that stopped answering (4 December, twice, under a busy PC) is not a verdict on this requirement and
      // must not end the run: it is tried once more in a fresh browser, then it is untested and the run goes on.
      for (let attempt = 1; ; attempt++) {
        if (!page) page = await reopen();
        if (!page) {
          results.push({ id: req.id, text: req.text, kind: req.kind, severity: req.severity, status: "untested", method: "not tried", confidence: "low", steps: [], why: "the browser could not be opened again" });
          break;
        }
        try {
          await checkOne(page, req);
          break;
        } catch (error) {
          if (error instanceof GameModeOnError) throw error;
          const why = `the browser stopped answering while it was tried: ${(error as Error)?.message ?? error}`;
          errors.push(...page.errors, why);
          await page.close().catch(() => undefined);
          page = null;
          if (attempt >= 2) {
            results.push({ id: req.id, text: req.text, kind: req.kind, severity: req.severity, status: "untested", method: "not tried", confidence: "low", steps: [], why });
            log(`${req.id} untested: ${why}`);
            break;
          }
          log(`${req.id}: ${why}; trying it again in a fresh browser`);
        }
      }
    }
    if (page) errors.push(...page.errors);
  } finally {
    await page?.close();
  }
  const musts = results.filter((r) => r.severity === "must");
  const count = (s: FeatureStatus) => musts.filter((r) => r.status === s).length;
  const coverage = { required: musts.length, verified: count("verified"), partial: count("partial"), failed: count("failed"), untested: count("untested") };
  return { results, coverage, passed: musts.length > 0 && coverage.verified === musts.length, modelCalls, durationMs: Date.now() - started, errors };
};

/** Journeys that verified, to be replayed next time (merged over the ones kept before). */
export const keptJourneys = (spec: FeatureSpec, report: FeatureReport, before: Record<string, Journey> = {}): Record<string, Journey> => {
  const out = { ...before };
  for (const result of report.results) {
    const req = spec.requirements.find((r) => r.id === result.id);
    if (!req || result.status !== "verified" || result.steps.length === 0) continue;
    out[requirementKey(req)] = { key: requirementKey(req), steps: result.steps.map(({ ok, evidence, detail, added, ...step }) => step), recordedAt: new Date().toISOString() };
  }
  return out;
};

/** The report as the check's output: what to fix first, then the coverage, then each requirement with its evidence. */
export const describeReport = (report: FeatureReport): string => {
  const c = report.coverage;
  const line = `Feature coverage: ${c.verified}/${c.required} required features verified in a browser${c.partial ? `, ${c.partial} partial` : ""}${c.failed ? `, ${c.failed} failed` : ""}${c.untested ? `, ${c.untested} untested` : ""}.`;
  const order: FeatureStatus[] = ["failed", "partial", "untested"];
  const first = report.results.filter((r) => r.severity === "must" && r.status !== "verified").sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))[0];
  const trace = (r: FeatureResult) => r.steps.slice(-8).map((s, i) => `  ${i + 1}. ${stepLine(s)}`).join("\n");
  const each = report.results
    .map((r) => `${r.status === "verified" ? "✓" : r.status === "partial" ? "~" : r.status === "untested" ? "?" : "✗"} ${r.id} [${r.kind}${r.severity === "should" ? ", optional" : ""}] ${r.text} — ${r.status} (${r.method})${r.why ? `: ${r.why}` : ""}`)
    .join("\n");
  if (!first) return `${line}\nEvery required feature was tried in a browser and works.\n\n${each}`;
  return `Not finished: ${first.id} does not work yet: ${first.text}
Next, make ${first.id} work as a real feature a customer can use, and keep everything else as it is: its logic in a new
module (e.g. src/lib/<feature>.ts, with a test beside it; the kit files stay as they are), its screen or section reachable
from src/App.tsx, its words in src/content.ts. Saved data goes in localStorage when the brief says it is kept in the browser.
${first.steps.length ? `What happened when a tester tried it:\n${trace(first)}\n` : ""}${first.why ? `Tester: ${first.why}\n` : ""}
${line}

${each}`;
};
