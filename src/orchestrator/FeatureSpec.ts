/**
 * FeatureSpec: what a customer asked for, as a checklist a tester can accept or reject an app against.
 *
 * Why it exists: a site built from a template was graded on whether its words mentioned a short "must show" list.
 * Fynbos Physio (a booking app: practitioners, per-practitioner slots, no double booking, validation, a reference,
 * cancelling, a practice view, saved in the browser) scored 100 twice on reworded salon content, because the list
 * was "reference number" and "can cancel with that reference", and both phrases were on the page.
 *
 * The spec is written from the customer's words alone, before anyone looks at the app, and kept: the app being
 * checked cannot shape what it is checked against. Each requirement is one thing that can be checked on its own,
 * with a kind that decides how it is checked:
 *   behaviour  something a person does that the app must answer (book, choose, validate, save, cancel): a journey in
 *              a real browser, whose evidence must be something the person's actions changed on the page;
 *   content    something the page only has to show (prices, names, hours): found on the rendered page;
 *   look       colours, phone width, contrast, accessibility: the looks check's measurements.
 */
import crypto from "crypto";

import { GameModeOnError } from "../utils/GameMode.js";

/** The spec's answer is a list of up to 14 short requirements (~70 tokens each); more than this is the model rambling. */
export const SPEC_TOKENS = 2000;

export type RequirementKind = "behaviour" | "content" | "look";

export interface FeatureRequirement {
  /** R1, R2 … in the order the customer said them. */
  id: string;
  /** One checkable thing, in plain words. */
  text: string;
  kind: RequirementKind;
  /** "must" unless the customer said it was optional. */
  severity: "must" | "should";
  /** How a tester tells it works: something they do, and what they then see. */
  accept: string;
}

export interface FeatureSpec {
  /** Hash of the words the spec was written from: a changed brief gets a new spec. */
  briefHash: string;
  /** "model" or "sentences" (the fallback when no model answer could be read). */
  source: "model" | "sentences";
  writtenAt: string;
  requirements: FeatureRequirement[];
}

export const MAX_REQUIREMENTS = 14;

/** Sections the builder writes into a brief for itself, which are instructions, not what the customer asked for. */
const BUILDER_SECTION = /^(the site must show|how to build it|look and feel|rules|what our research confirmed[^:]*|this project was started[^:]*)\s*:?\s*$/i;

/**
 * The customer's own words in a brief. Orders from the site carry them under "What was asked for, in their words:";
 * anything else (a prompt typed into the app) is the whole brief less the sections the builder adds for itself.
 * Later instructions ("Now do this: …") and guidance notes are the customer's too, and are kept.
 */
export const customerWords = (brief: string): string => {
  const text = brief.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^what was asked for[^:]*:\s*$/i.test(line.trim()));
  const kept: string[] = [];
  let skipping = false;
  for (let i = start >= 0 ? start + 1 : 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^now do this\s*:/i.test(line)) {
      skipping = false;
      kept.push(line.replace(/^now do this\s*:\s*/i, ""));
      continue;
    }
    if (BUILDER_SECTION.test(line) || /^(business|the project is our)\b/i.test(line)) {
      skipping = true;
      continue;
    }
    // A new heading of the customer's own ("Pages:", "It must have:") ends a skipped builder section.
    if (skipping && /^[A-Z][^:]{2,40}:\s*$/.test(line) && !BUILDER_SECTION.test(line)) skipping = false;
    if (!skipping) kept.push(lines[i]);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
};

export const briefHash = (words: string): string => crypto.createHash("sha256").update(words.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);

export const specPrompt = (words: string): string => `A customer asked for this app. Turn their request into the checklist a tester will use to accept or reject the
finished app. You have not seen the app and must not guess how it is built.

The customer's request:
"""
${words.slice(0, 4000)}
"""

Rules:
- One item per thing they asked for that can be checked on its own. Split a sentence that asks for several things
  ("choose a practitioner or first available, pick a date and a free time") into separate items.
- kind "behaviour": something a person does and the app must respond to (choosing, booking, entering details that
  are validated, saving, cancelling, a list that changes, something kept after a page reload).
  kind "content": something the page only has to show (services, prices, names, hours, a policy).
  kind "look": colours, working at phone width, contrast, accessibility.
- severity "must" for everything they asked for; "should" only when they said it is optional ("if possible", "nice to have").
- accept: how a tester tells it works, as what they do and what they then see. Use their details (names, prices, rules).
- Only what the request says. Nothing extra. At most ${MAX_REQUIREMENTS} items; merge the smallest if there are more.

Answer with JSON only:
{"requirements":[{"text":"...","kind":"behaviour","severity":"must","accept":"..."}]}`;

const KINDS = new Set<RequirementKind>(["behaviour", "content", "look"]);

/** The model's checklist, read leniently. Null when nothing usable came back. */
export const parseSpec = (reply: string): FeatureRequirement[] | null => {
  const json = /\{[\s\S]*\}/.exec(reply)?.[0];
  if (!json) return null;
  let parsed: { requirements?: unknown };
  try {
    parsed = JSON.parse(json) as { requirements?: unknown };
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.requirements)) return null;
  const out: FeatureRequirement[] = [];
  const seen = new Set<string>();
  for (const raw of parsed.requirements as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== "object") continue;
    const text = String(raw.text ?? "").replace(/\s+/g, " ").trim();
    if (text.length < 4 || text.length > 300) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const kind = String(raw.kind ?? "").toLowerCase().replace("behavior", "behaviour") as RequirementKind;
    out.push({
      id: `R${out.length + 1}`,
      text,
      kind: KINDS.has(kind) ? kind : guessKind(text),
      // Anything not plainly marked optional is required: a model that marks the hard parts "should" does not get to skip them.
      severity: String(raw.severity ?? "").toLowerCase() === "should" ? "should" : "must",
      accept: String(raw.accept ?? "").replace(/\s+/g, " ").trim().slice(0, 400) || text
    });
    if (out.length >= MAX_REQUIREMENTS) break;
  }
  return out.length > 0 ? out : null;
};

const LOOK = /\b(colou?rs?|contrast|mobile|phone width|phones?\b|sideways|responsive|accessib\w*|font|dark mode|look|feel)\b/i;
const BEHAVIOUR =
  /\b(can(?:not|'t)?|choose|chooses|pick|picks|select|enter|enters|book|booked|booking|cancel\w*|sav(?:e|ed|es|ing)|kept|stor(?:e|ed)|submit\w*|validat\w*|search\w*|filter\w*|add|adds|remove\w*|sign(?:s)? (?:in|up)|log ?in|pay\w*|upload\w*|track\w*|lists?|confirm\w*|get|gets|taken)\b/i;

export const guessKind = (text: string): RequirementKind => (LOOK.test(text) && !/\b(book|cancel|save|enter|choose|pick)\b/i.test(text) ? "look" : BEHAVIOUR.test(text) ? "behaviour" : "content");

/**
 * The checklist without a model: one requirement per sentence (or list item) of the customer's words. Coarser than
 * the model's, never empty for a real request, and it still names every behaviour asked for.
 */
export const sentenceSpec = (words: string): FeatureRequirement[] => {
  const pieces = words
    .replace(/\r\n/g, "\n")
    .split(/\n+/)
    .flatMap((line) => (/^\s*[-*•]\s+/.test(line) ? [line.replace(/^\s*[-*•]\s+/, "")] : line.split(/(?<=[.!?])\s+(?=[A-Z])/)))
    .map((piece) => piece.replace(/\s+/g, " ").trim().replace(/[.!]+$/, ""))
    .filter((piece) => piece.length >= 8 && !/:$/.test(piece));
  const out: FeatureRequirement[] = [];
  for (const piece of pieces) {
    if (out.some((r) => r.text.toLowerCase() === piece.toLowerCase())) continue;
    out.push({ id: `R${out.length + 1}`, text: piece, kind: guessKind(piece), severity: "must", accept: piece });
    if (out.length >= MAX_REQUIREMENTS) break;
  }
  return out;
};

/** Write the spec for a brief: the model's checklist, or one requirement per sentence when it gives nothing usable. */
export const writeSpec = async (brief: string, ask: (prompt: string, options?: { maxTokens?: number }) => Promise<string>): Promise<FeatureSpec> => {
  const words = customerWords(brief);
  let requirements: FeatureRequirement[] | null = null;
  try {
    requirements = parseSpec(await ask(specPrompt(words), { maxTokens: SPEC_TOKENS }));
  } catch (error) {
    // Game mode switched on is not an answer: the pass is tried again once the build resumes.
    if (error instanceof GameModeOnError) throw error;
    requirements = null;
  }
  return {
    briefHash: briefHash(words),
    source: requirements ? "model" : "sentences",
    writtenAt: new Date().toISOString(),
    requirements: requirements ?? sentenceSpec(words)
  };
};
