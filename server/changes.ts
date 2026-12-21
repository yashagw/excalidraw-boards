// Agent changes, and undoing them.
//
// Every MCP edit is recorded as the before and after copy of each element it
// touched (store.ts keeps them in data/changes/, never in a board file). Undo
// puts back what one change did, field by field, and leaves alone anything that
// changed since: an edit the user made after the agent always stays. Every
// element it touches gets a version bump, so the result merges into open tabs
// like any other edit, and no element ever leaves a board except as a tombstone.
import { randomBytes } from "node:crypto";
import { boundRefs, boxOf, centerLabel, linearAbs, setLinearAbs } from "./edit.ts";
import { boundaryPoint, centerOf } from "./geometry.ts";
import { placementGroup } from "./library.ts";
import { type Element, type Scene, bump } from "./scene.ts";

export type ElementChange = { id: string; before: Element | null; after: Element };

export type Change = {
  id: string;
  /** Who made it: "Claude", "Cursor", … or "Agent". */
  agent: string;
  /** The MCP tool that made it. */
  tool: string;
  summary: string;
  at: number;
  /** The elements it named: shown and outlined in the Activity panel. */
  ids: string[];
  elements: ElementChange[];
  /** Set once undone: when, and what the undo changed, which a redo puts back. */
  undone?: { at: number; elements: ElementChange[] };
};

/** A change without its element copies, for the browser and for agents. */
export type ChangeInfo = Omit<Change, "elements" | "undone"> & { undone: number | null };

export type Verb = "Added" | "Changed" | "Deleted";

export type RevertResult = {
  scene: Scene;
  /** Ids of whole things (a shape with its label, a library icon), not of their parts. */
  removed: string[];
  restored: string[];
  reverted: string[];
  /** Left as they are because they changed after the change being undone. */
  kept: string[];
  /** Live elements the revert touched, for the editor to bring into view. */
  focus: string[];
};

const LINEAR = new Set(["arrow", "line"]);
const BOOKKEEPING = new Set(["version", "versionNonce", "updated"]);
// Links to other elements: put back with the rest, but on their own not worth telling anyone about.
const LINKS = new Set(["startBinding", "endBinding", "frameId"]);

export const newChangeId = () => randomBytes(9).toString("base64url");

export const changeInfo = ({ elements: _e, undone, ...rest }: Change): ChangeInfo => ({ ...rest, undone: undone?.at ?? null });

/** What an edit did: every element whose version moved, and every new one. */
export function diffElements(before: readonly Element[], after: readonly Element[]): ElementChange[] {
  const prev = new Map(before.map((e) => [e.id, e]));
  const out: ElementChange[] = [];
  for (const el of after) {
    const p = prev.get(el.id);
    if (!p) {
      if (!el.isDeleted) out.push({ id: el.id, before: null, after: el });
    } else if (p.version !== el.version || p.versionNonce !== el.versionNonce) {
      out.push({ id: el.id, before: p, after: el });
    }
  }
  return out;
}

/** Deep equality for element fields. A missing field and null are the same, and key order does not matter. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-6;
  if (typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => same(v, bb[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) if (!same(ao[k], bo[k])) return false;
  return true;
}

// Fields that change together and so are put back together: an arrow's path,
// a text's content and the size it implies, a shape's position, its size.
const GEOMETRY = "geometry";
function unitsOf(type: string): { name: string; keys: string[] }[] {
  if (LINEAR.has(type)) return [{ name: GEOMETRY, keys: ["x", "y", "points", "width", "height"] }];
  if (type === "text") {
    return [
      { name: "content", keys: ["text", "originalText", "fontSize", "lineHeight", "width", "height"] },
      { name: "position", keys: ["x", "y"] },
    ];
  }
  return [
    { name: GEOMETRY, keys: ["x", "y"] },
    { name: GEOMETRY, keys: ["width", "height"] },
  ];
}

type Ref = { id: string; type: string };

/**
 * boundElements after undoing before → after: the refs it removed come back. The
 * refs it added stay for now; revert() drops those whose element it removes, so
 * an arrow the change added and the user kept stays bound.
 */
function mergeRefs(cur: Element, before: Element, after: Element): Ref[] | null {
  const has = new Set(boundRefs(after).map((r) => r.id));
  const out = [...boundRefs(cur)] as Ref[];
  for (const r of boundRefs(before) as Ref[]) if (!has.has(r.id) && !out.some((o) => o.id === r.id)) out.push(r);
  return out.length ? out : null;
}

/**
 * The fields of `cur` to set to undo before → after. A field (or unit of fields)
 * is put back only while it still has the value the change gave it.
 */
function fieldPatch(cur: Element, before: Element, after: Element) {
  const changed = new Set(
    [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => !BOOKKEEPING.has(k) && !same(before[k], after[k])),
  );
  // A label's position follows its shape; revert() re-centres it afterwards.
  if (isLabel(cur)) for (const k of ["x", "y"]) changed.delete(k);
  const patch: Partial<Element> = {};
  const reverted = new Set<string>();
  let conflict = false;
  if (changed.delete("boundElements")) {
    const refs = mergeRefs(cur, before, after);
    if (!same(refs, cur.boundElements)) patch.boundElements = refs;
  }
  const units = [...unitsOf(cur.type), ...[...changed].map((k) => ({ name: k, keys: [k] }))];
  for (const unit of units) {
    if (!unit.keys.some((k) => changed.has(k))) continue;
    for (const k of unit.keys) changed.delete(k);
    if (unit.keys.every((k) => same(cur[k], after[k]))) {
      for (const k of unit.keys) patch[k] = before[k];
      reverted.add(unit.name);
    } else {
      conflict = true;
    }
  }
  return { patch, reverted, conflict };
}

const boundTo = (b: unknown) => (b as { elementId?: string } | null | undefined)?.elementId ?? null;
const PATH = new Set(["x", "y", "points", "width", "height"]);

/**
 * Did anyone change this element (made by the change) after it was made? What
 * the editor works out by itself does not count: a label's position, a bound
 * arrow's path (it follows the shapes it joins), arrows bound to the element.
 * A label added to it, a restyle, or binding an arrow elsewhere does.
 */
function changedSince(cur: Element, after: Element): boolean {
  if (cur.version === after.version && cur.versionNonce === after.versionNonce) return false;
  const boundArrow = LINEAR.has(cur.type) && Boolean(boundTo(cur.startBinding) || boundTo(cur.endBinding));
  for (const k of new Set([...Object.keys(cur), ...Object.keys(after)])) {
    if (BOOKKEEPING.has(k) || k === "boundElements") continue;
    if (isLabel(cur) && (k === "x" || k === "y")) continue;
    if (boundArrow && PATH.has(k)) continue;
    if (k === "startBinding" || k === "endBinding") {
      if (boundTo(cur[k]) !== boundTo(after[k])) return true;
      continue;
    }
    if (!same(cur[k], after[k])) return true;
  }
  const texts = (e: Element) => boundRefs(e).filter((r) => r.type === "text").map((r) => r.id);
  return !same(texts(cur), texts(after));
}

const isLabel = (e: Element) => e.type === "text" && typeof e.containerId === "string";
const isLibraryMain = (e: Element) => Boolean((e.customData as { libraryMain?: boolean } | undefined)?.libraryMain);

/** Elements that only make sense together: a shape or arrow and its label, the parts of a library icon. Returns id → piece. */
function piecesOf(els: readonly Element[]): Map<string, string> {
  const parent = new Map(els.map((e) => [e.id, e.id]));
  const find = (x: string): string => {
    while (parent.get(x) !== x) x = parent.get(x)!;
    return x;
  };
  const union = (a: string, b: string) => parent.has(a) && parent.has(b) && parent.set(find(a), find(b));
  const firstOfGroup = new Map<string, string>();
  for (const e of els) {
    if (typeof e.containerId === "string") union(e.id, e.containerId);
    const g = placementGroup(e);
    if (g) {
      const first = firstOfGroup.get(g);
      if (first) union(e.id, first);
      else firstOfGroup.set(g, e.id);
    }
  }
  return new Map(els.map((e) => [e.id, find(e.id)]));
}

/** Point a bound arrow's ends at the shapes it is bound to, from where those are now. */
function reroute(arrow: Element, get: (id: string) => Element | undefined): Partial<Element> | null {
  const abs = linearAbs(arrow);
  if (abs.length < 2) return null;
  const shape = (b: unknown) => {
    const id = (b as { elementId?: string } | null | undefined)?.elementId;
    const el = id ? get(id) : undefined;
    return el && !el.isDeleted ? boxOf(el) : null;
  };
  const sb = shape(arrow.startBinding);
  const eb = shape(arrow.endBinding);
  if (!sb && !eb) return null;
  const last = abs.length - 1;
  const next = [...abs];
  if (sb) next[0] = boundaryPoint(sb, abs.length === 2 && eb ? centerOf(eb) : abs[1]);
  if (eb) next[last] = boundaryPoint(eb, abs.length === 2 && sb ? centerOf(sb) : abs[last - 1]);
  const draft: Record<string, unknown> = { ...arrow };
  setLinearAbs(draft, next);
  return { x: draft.x, y: draft.y, points: draft.points, width: draft.width, height: draft.height };
}

/**
 * Undo `changes` on `scene`. Elements the change made are removed, unless they
 * (or the shape or icon they are part of) changed since; elements it changed or
 * deleted get their old fields back, except fields that changed since.
 */
export function revert(scene: Scene, changes: readonly ElementChange[]): RevertResult {
  const cur = new Map(scene.elements.map((e) => [e.id, e]));
  const next = new Map<string, Element>(); // replacements, already bumped
  const get = (id: string) => next.get(id) ?? cur.get(id);
  const live = (id: string) => {
    const e = get(id);
    return Boolean(e && !e.isDeleted);
  };
  const removed = new Set<string>();
  const restored = new Set<string>();
  const reverted = new Set<string>();
  const kept = new Set<string>();
  const geometry = new Set<string>(); // shapes whose position or size went back
  const paths = new Set<string>(); // arrows and lines whose path went back
  /** A further fix to an element: one bump per revert, however many fixes. */
  const amend = (id: string, changes: Partial<Element>) => {
    const e = get(id)!;
    next.set(id, next.has(id) ? { ...e, ...changes } : bump(e, changes));
  };

  // What the change made: removed whole, unless any part of a piece changed since.
  const made = changes.filter((c) => c.before === null);
  const pieceOf = piecesOf(made.map((c) => c.after));
  const touchedPieces = new Set<string>();
  for (const c of made) {
    const e = cur.get(c.id);
    if (e && !e.isDeleted && changedSince(e, c.after)) touchedPieces.add(pieceOf.get(c.id)!);
  }
  for (const c of made) {
    const e = cur.get(c.id);
    if (!e || e.isDeleted) continue;
    if (touchedPieces.has(pieceOf.get(c.id)!)) kept.add(c.id);
    else {
      next.set(c.id, bump(e, { isDeleted: true }));
      removed.add(c.id);
    }
  }

  // What it changed or deleted: put back field by field.
  for (const { id, before, after } of changes) {
    if (!before) continue;
    const e = cur.get(id);
    if (!e) {
      // Deleted by the change and since pruned from the board (tombstones go after a week).
      if (!before.isDeleted && after.isDeleted) {
        next.set(id, bump({ ...before, version: Math.max(before.version, after.version) }));
        restored.add(id);
      }
      continue;
    }
    if (e.isDeleted && !after.isDeleted) {
      kept.add(id); // deleted since: stays deleted
      continue;
    }
    const { patch, reverted: units, conflict } = fieldPatch(e, before, after);
    if (conflict) kept.add(id);
    if (Object.keys(patch).length === 0) continue;
    next.set(id, bump(e, patch));
    if (after.isDeleted && !before.isDeleted) restored.add(id);
    else if ([...units].some((u) => !LINKS.has(u))) reverted.add(id);
    if (units.has(GEOMETRY)) (LINEAR.has(e.type) ? paths : geometry).add(id);
  }

  const touched = () => new Set(next.keys());
  const all = () => [...scene.elements.map((e) => next.get(e.id) ?? e), ...[...next.values()].filter((e) => !cur.has(e.id))];

  // References to what is gone now: what this revert removed, or (for what it
  // touched) anything not on the board. Arrows come loose, labels go with their shape.
  const changedNow = touched();
  for (const e of all()) {
    if (e.isDeleted) continue;
    const gone = (id: string) => removed.has(id) || (changedNow.has(e.id) && !live(id));
    const fix: Partial<Element> = {};
    const refs = boundRefs(e);
    if (refs.some((r) => gone(r.id))) {
      const rest = refs.filter((r) => !gone(r.id));
      fix.boundElements = rest.length ? rest : null;
    }
    for (const end of ["startBinding", "endBinding"] as const) {
      const b = e[end] as { elementId?: string } | null | undefined;
      if (b?.elementId && gone(b.elementId)) fix[end] = null;
    }
    if (typeof e.frameId === "string" && gone(e.frameId)) fix.frameId = null;
    if (typeof e.containerId === "string" && gone(e.containerId)) fix.isDeleted = true;
    if (Object.keys(fix).length) amend(e.id, fix);
  }

  // Arrows bound to a shape that moved back follow it, unless their own path went back too.
  const rerouted = new Set<string>();
  for (const e of all()) {
    if (e.isDeleted || !LINEAR.has(e.type) || paths.has(e.id)) continue;
    const ends = [e.startBinding, e.endBinding].map((b) => (b as { elementId?: string } | null | undefined)?.elementId);
    if (!ends.some((id) => id && geometry.has(id))) continue;
    const fix = reroute(e, get);
    if (fix) {
      amend(e.id, fix);
      rerouted.add(e.id);
    }
  }

  // Labels sit centred on their shape or arrow.
  const moved = touched();
  for (const e of all()) {
    if (e.isDeleted || e.type !== "text" || typeof e.containerId !== "string") continue;
    const container = get(e.containerId);
    if (!container || container.isDeleted) continue;
    if (!moved.has(e.id) && !geometry.has(container.id) && !paths.has(container.id) && !rerouted.has(container.id)) continue;
    const draft: Record<string, unknown> = { ...e };
    centerLabel(draft, container);
    if (!same(draft.x, e.x) || !same(draft.y, e.y)) amend(e.id, { x: draft.x as number, y: draft.y as number });
  }

  const elements = all();
  const lookup = new Map(elements.map((e) => [e.id, e]));
  const main = (ids: Iterable<string>) => mainIds([...ids], lookup);
  return {
    scene: { ...scene, elements },
    removed: main(removed),
    restored: main(restored),
    reverted: main([...reverted].filter((id) => !restored.has(id))),
    kept: main(kept),
    focus: [...next.values()].filter((e) => !e.isDeleted).map((e) => e.id),
  };
}

// ------------------------------------------------------------------ naming

/** The whole thing an element is part of: a label's shape, a library icon's main element. */
function mainOf(e: Element, lookup: Map<string, Element>): Element {
  if (e.type === "text" && typeof e.containerId === "string") {
    const c = lookup.get(e.containerId);
    if (c) return mainOf(c, lookup);
  }
  const g = placementGroup(e);
  if (g && !isLibraryMain(e)) {
    for (const x of lookup.values()) if (isLibraryMain(x) && placementGroup(x) === g) return x;
  }
  return e;
}

export function mainIds(ids: string[], lookup: Map<string, Element>): string[] {
  const out = new Set<string>();
  for (const id of ids) {
    const e = lookup.get(id);
    out.add(e ? mainOf(e, lookup).id : id);
  }
  return [...out];
}

const clip = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 32 ? `${one.slice(0, 31)}…` : one;
};

/** What a person would call an element: its label or text, an icon's caption. Null for a plain shape or arrow. */
export function displayName(e: Element, lookup: Map<string, Element>): string | null {
  const text = (t: Element) => clip(String(t.originalText ?? t.text ?? "")) || null;
  if (isLibraryMain(e)) {
    const g = placementGroup(e);
    for (const x of lookup.values()) {
      if (x.type === "text" && !x.containerId && !x.isDeleted && g && placementGroup(x) === g) return text(x);
    }
    return clip(String((e.customData as { library?: string }).library ?? "")) || null;
  }
  const label = boundRefs(e).find((r) => r.type === "text");
  const t = label && lookup.get(label.id);
  if (t && !t.isDeleted) return text(t);
  if (e.type === "text") return text(e);
  if (e.type === "frame" && typeof e.name === "string" && e.name) return clip(e.name);
  return null;
}

const KIND: Record<string, [string, string]> = {
  arrow: ["arrow", "arrows"],
  line: ["line", "lines"],
  rectangle: ["box", "boxes"],
  ellipse: ["ellipse", "ellipses"],
  diamond: ["diamond", "diamonds"],
  text: ["text", "texts"],
  frame: ["frame", "frames"],
  freedraw: ["drawing", "drawings"],
  image: ["image", "images"],
};

/** "“Redis”, “Orders API” and 2 arrows": named things first, then counts of unnamed ones. */
export function describeIds(ids: string[], lookup: Map<string, Element>): string {
  const names: string[] = [];
  const counts = new Map<string, number>();
  for (const id of mainIds(ids, lookup)) {
    const e = lookup.get(id);
    if (!e) continue;
    const name = displayName(e, lookup);
    if (name) names.push(LINEAR.has(e.type) ? `${KIND[e.type][0]} “${name}”` : `“${name}”`);
    else counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  }
  const parts = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
  for (const [type, n] of counts) {
    const [one, many] = KIND[type] ?? ["element", "elements"];
    parts.push(`${n} ${n === 1 ? one : many}`);
  }
  if (parts.length <= 1) return parts[0] ?? "nothing";
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** Of the ids an agent named, those the change really touched (directly or through a label or icon part). */
export function touchedIds(ids: string[], changes: readonly ElementChange[], scene: Scene): string[] {
  const lookup = new Map(scene.elements.map((e) => [e.id, e]));
  const touched = new Set(mainIds(changes.map((c) => c.id), lookup));
  return ids.filter((id) => touched.has(mainIds([id], lookup)[0]));
}

/** The one line the Activity panel shows for a change. */
export function summarize(verb: Verb, ids: string[], changes: readonly ElementChange[], scene: Scene): string {
  const lookup = new Map(scene.elements.map((e) => [e.id, e]));
  // A deleted element is described as it was.
  if (verb === "Deleted") for (const c of changes) if (c.before) lookup.set(c.id, c.before);
  return `${verb} ${describeIds(ids, lookup)}`;
}

/** What an undo (or redo) did, for the person or agent who asked: "Removed “Redis” and 1 arrow. Kept “Postgres”: it changed since." */
export function revertMessage(r: RevertResult, before: Scene): string {
  // Names as things looked before the revert, so removed shapes still have their labels.
  const lookup = new Map(before.elements.map((e) => [e.id, e]));
  for (const e of r.scene.elements) if (!e.isDeleted) lookup.set(e.id, e);
  const say = (ids: string[]) => describeIds(ids, lookup);
  const parts: string[] = [];
  if (r.removed.length) parts.push(`Removed ${say(r.removed)}.`);
  if (r.restored.length) parts.push(`Brought back ${say(r.restored)}.`);
  if (r.reverted.length) parts.push(`Put back ${say(r.reverted)} as ${r.reverted.length === 1 ? "it was" : "they were"}.`);
  if (r.kept.length) {
    const what = say(r.kept);
    parts.push(`${parts.length ? "Kept" : "Nothing to undo: kept"} ${what} as ${r.kept.length === 1 ? "it is: it" : "they are: they"} changed since.`);
  }
  return parts.join(" ") || "Nothing to undo: it is already gone.";
}
