// Agent changes, and undoing them.
//
// Every MCP edit is recorded as the before and after copy of each element it
// touched (store.ts keeps them in data/changes/, never in a board file). Undo
// puts back what one change did, field by field, and leaves alone anything that
// changed since: an edit the user made after the agent always stays. Every
// element it touches gets a version bump, so the result merges into open tabs
// like any other edit, and no element ever leaves a board except as a tombstone.
import { randomBytes } from "node:crypto";
import { boundRefs, boxOf, linearAbs, placeLabel, setLinearAbs } from "./edit.ts";
import { ARROW_GAP, type Point, anchorPoint, boundaryPoint, centerOf, distanceToOutline, rotate } from "./geometry.ts";
import { placementGroup } from "./library.ts";
import { type BinaryFile, type Element, type Scene, bump } from "./scene.ts";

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
  /** The pictures of images it deleted: a board drops those a week after the image. */
  files?: Scene["files"];
  /** Set once undone: when, and what the undo changed, which a redo puts back. */
  undone?: { at: number; elements: ElementChange[]; files?: Scene["files"] };
};

/** A change without its element copies, for the browser and for agents. */
export type ChangeInfo = Omit<Change, "elements" | "files" | "undone"> & { undone: number | null };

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

export const changeInfo = ({ elements: _e, files: _f, undone, ...rest }: Change): ChangeInfo => ({ ...rest, undone: undone?.at ?? null });

/** What an edit did: every element with a changed field, and every new one. A version bump alone is no change. */
export function diffElements(before: readonly Element[], after: readonly Element[]): ElementChange[] {
  const prev = new Map(before.map((e) => [e.id, e]));
  const out: ElementChange[] = [];
  for (const el of after) {
    const p = prev.get(el.id);
    if (!p) {
      if (!el.isDeleted) out.push({ id: el.id, before: null, after: el });
    } else if ((p.version !== el.version || p.versionNonce !== el.versionNonce) && changedFields(p, el).length) {
      out.push({ id: el.id, before: p, after: el });
    }
  }
  return out;
}

const changedFields = (a: Element, b: Element) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !BOOKKEEPING.has(k) && !same(a[k], b[k]));

/** The pictures of the images these changes deleted. */
export function deletedFiles(changes: readonly ElementChange[], files: Scene["files"]): Scene["files"] | undefined {
  const out: Record<string, BinaryFile> = {};
  for (const { before, after } of changes) {
    const id = before && !before.isDeleted && after.isDeleted ? before.fileId : null;
    if (typeof id === "string" && files[id]) out[id] = files[id];
  }
  return Object.keys(out).length ? out : undefined;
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
 * an arrow the change added and the user kept stays bound. `stale`: labels that
 * do not come back, because the shape has another one now.
 */
function mergeRefs(cur: Element, before: Element, after: Element, stale: ReadonlySet<string>): Ref[] | null {
  const has = new Set(boundRefs(after).map((r) => r.id));
  const out = [...boundRefs(cur)] as Ref[];
  for (const r of boundRefs(before) as Ref[]) if (!has.has(r.id) && !stale.has(r.id) && !out.some((o) => o.id === r.id)) out.push(r);
  return out.length ? out : null;
}

/**
 * The fields of `cur` to set to undo before → after. A field (or unit of fields)
 * is put back only while it still has the value the change gave it. A link to an
 * element in `keep` (made by the change, but staying) stays too.
 */
function fieldPatch(cur: Element, before: Element, after: Element, keep: ReadonlySet<string>, stale: ReadonlySet<string>) {
  const changed = new Set(changedFields(before, after));
  // A label's position follows its shape; revert() places it afterwards.
  if (isLabel(cur)) for (const k of ["x", "y"]) changed.delete(k);
  for (const k of LINKS) {
    const target = k === "frameId" ? cur.frameId : boundTo(cur[k]);
    if (typeof target === "string" && keep.has(target)) changed.delete(k);
  }
  const patch: Partial<Element> = {};
  const reverted = new Set<string>();
  let conflict = false;
  if (changed.delete("boundElements")) {
    const refs = mergeRefs(cur, before, after, stale);
    if (!same(refs, cur.boundElements)) patch.boundElements = refs;
  }
  const units = [...unitsOf(cur.type), ...[...changed].map((k) => ({ name: k, keys: [k] }))];
  for (const unit of units) {
    if (!unit.keys.some((k) => changed.has(k))) continue;
    for (const k of unit.keys) changed.delete(k);
    if (unit.keys.every((k) => measured(cur, k) || same(cur[k], after[k]))) {
      for (const k of unit.keys) patch[k] = before[k];
      reverted.add(unit.name);
    } else {
      conflict = true;
    }
  }
  return { patch, reverted, conflict };
}

const boundTo = (b: unknown) => (b as { elementId?: string } | null | undefined)?.elementId ?? null;
const PATH = new Set(["x", "y", "points", "width", "height", "fixedSegments"]);
// The editor re-measures and re-wraps a label whenever its shape or arrow changes.
// What the user typed is in originalText.
const MEASURED = new Set(["text", "width", "height"]);
const measured = (e: Element, key: string) => isLabel(e) && typeof e.originalText === "string" && MEASURED.has(key);

/**
 * Did anyone change this element (made by the change) after it was made? What
 * the editor works out by itself does not count: a label's position, size and
 * line breaks, a bound arrow's path (it follows the shapes it joins), arrows bound to the element.
 * A label added to it, a restyle, or binding an arrow elsewhere does.
 */
function changedSince(cur: Element, after: Element): boolean {
  if (cur.version === after.version && cur.versionNonce === after.versionNonce) return false;
  const boundArrow = LINEAR.has(cur.type) && Boolean(boundTo(cur.startBinding) || boundTo(cur.endBinding));
  for (const k of new Set([...Object.keys(cur), ...Object.keys(after)])) {
    if (BOOKKEEPING.has(k) || k === "boundElements") continue;
    if (isLabel(cur) && (k === "x" || k === "y" || measured(cur, k))) continue;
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

type Binding = { elementId?: string; gap?: number; fixedPoint?: unknown } | null | undefined;
const angleOf = (e: Element) => (typeof e.angle === "number" ? e.angle : 0);
const REACH = 6; // how much further than its gap an arrow may end from a shape and still count as attached

/** The spot on `shape` its binding pins an arrow to (elbow arrows have one), if any. */
function pinnedPoint(shape: Element, binding: Binding): Point | null {
  const p = binding?.fixedPoint;
  if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => typeof n === "number")) return null;
  const box = boxOf(shape);
  return rotate(anchorPoint(box, p as [number, number]), centerOf(box), angleOf(shape));
}

/** Does an arrow bound to `shape` that ends at `p` still reach it? */
function reaches(shape: Element, binding: Binding, p: Point): boolean {
  const pin = pinnedPoint(shape, binding);
  if (pin) return Math.hypot(p.x - pin.x, p.y - pin.y) <= 1;
  const box = boxOf(shape);
  return distanceToOutline(box, rotate(p, centerOf(box), -angleOf(shape))) <= Math.max(binding?.gap ?? 0, ARROW_GAP) + REACH;
}

/** Where an arrow coming from `toward` meets `shape`. */
function meetingPoint(shape: Element, binding: Binding, toward: Point): Point {
  const pin = pinnedPoint(shape, binding);
  if (pin) return pin;
  const box = boxOf(shape);
  const c = centerOf(box);
  return rotate(boundaryPoint(box, rotate(toward, c, -angleOf(shape))), c, angleOf(shape));
}

/** An elbow arrow's path with its ends moved, its segments still horizontal or vertical. */
function squarePath(abs: Point[], start: Point, end: Point): Point[] {
  const flat = (a: Point, b: Point) => Math.abs(a.y - b.y) <= Math.abs(a.x - b.x);
  const last = abs.length - 1;
  if (last === 1) {
    if (Math.abs(start.x - end.x) < 1 || Math.abs(start.y - end.y) < 1) return [start, end];
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    return flat(abs[0], abs[1])
      ? [start, { x: mid.x, y: start.y }, { x: mid.x, y: end.y }, end]
      : [start, { x: start.x, y: mid.y }, { x: end.x, y: mid.y }, end];
  }
  const next = [start, ...abs.slice(1, -1), end];
  for (const [i, j] of [[0, 1], [last, last - 1]]) {
    next[j] = flat(abs[i], abs[j]) ? { ...next[j], y: next[i].y } : { ...next[j], x: next[i].x };
  }
  return next;
}

/**
 * Bring a bound arrow's ends back to the shapes it is bound to, from where those
 * are now. An end that still reaches its shape stays where it is, unless `both`.
 */
function reroute(arrow: Element, get: (id: string) => Element | undefined, both: boolean): Partial<Element> | null {
  const abs = linearAbs(arrow);
  if (abs.length < 2) return null;
  const last = abs.length - 1;
  const shape = (b: Binding) => {
    const el = b?.elementId ? get(b.elementId) : undefined;
    return el && !el.isDeleted ? el : null;
  };
  const [sb, eb] = [arrow.startBinding as Binding, arrow.endBinding as Binding];
  const [from, to] = [shape(sb), shape(eb)];
  const moveStart = from !== null && (both || !reaches(from, sb, abs[0]));
  const moveEnd = to !== null && (both || !reaches(to, eb, abs[last]));
  if (!moveStart && !moveEnd) return null;
  // When both ends of a straight arrow move, each aims at the other's shape.
  const aim = last === 1 && moveStart && moveEnd;
  const start = moveStart ? meetingPoint(from, sb, aim ? centerOf(boxOf(to!)) : abs[1]) : abs[0];
  const end = moveEnd ? meetingPoint(to, eb, aim ? centerOf(boxOf(from!)) : abs[last - 1]) : abs[last];
  const draft: Record<string, unknown> = { ...arrow };
  setLinearAbs(draft, arrow.elbowed ? squarePath(abs, start, end) : [start, ...abs.slice(1, -1), end]);
  const fix: Partial<Element> = { x: draft.x, y: draft.y, points: draft.points, width: draft.width, height: draft.height };
  if (Array.isArray(arrow.fixedSegments)) {
    const pts = draft.points as [number, number][];
    fix.fixedSegments = (arrow.fixedSegments as { index: number }[]).map((s) => ({ ...s, start: pts[s.index - 1], end: pts[s.index] }));
  }
  return fix;
}

/**
 * Undo `changes` on `scene`. Elements the change made are removed, unless they
 * (or the shape or icon they are part of) changed since; elements it changed or
 * deleted get their old fields back, except fields that changed since. For a redo,
 * `changes` is what the undo did: what it brought back counts as made by it.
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

  // What the change made (or, for a redo, brought back): removed whole, unless any part of a piece changed since.
  const isMade = ({ before, after }: ElementChange) => (before === null || before.isDeleted) && !after.isDeleted;
  const made = changes.filter(isMade);
  const pieceOf = piecesOf(made.map((c) => c.after));
  const touchedPieces = new Set<string>();
  for (const c of made) {
    const e = cur.get(c.id);
    if (e && !e.isDeleted && changedSince(e, c.after)) touchedPieces.add(pieceOf.get(c.id)!);
  }
  const stays = new Set<string>(); // made by the change, and staying
  for (const c of made) {
    const e = cur.get(c.id);
    if (!e || e.isDeleted) continue;
    if (touchedPieces.has(pieceOf.get(c.id)!)) {
      kept.add(c.id);
      stays.add(c.id);
    } else {
      next.set(c.id, bump(e, { isDeleted: true }));
      removed.add(c.id);
    }
  }

  // A label it deleted stays deleted if its shape has another one now.
  const labelled = new Map(scene.elements.filter((e) => isLabel(e) && live(e.id)).map((e) => [e.containerId as string, e.id]));
  const stale = new Set<string>();
  for (const { id, before, after } of changes) {
    if (!before || before.isDeleted || !after.isDeleted || !isLabel(before)) continue;
    const now = labelled.get(before.containerId as string);
    if (now === undefined || now === id) continue;
    stale.add(id);
    kept.add(before.containerId as string);
  }

  // What it changed or deleted: put back field by field.
  for (const change of changes) {
    const { id, before, after } = change;
    if (!before || isMade(change) || stale.has(id)) continue;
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
    const { patch, reverted: units, conflict } = fieldPatch(e, before, after, stays, stale);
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

  // Arrows follow a shape that went back, unless their own path went back too. One
  // the change itself had re-routed is routed afresh; any other (the user's, or one
  // just brought back) moves only the ends that no longer reach their shape.
  const routed = new Set(changes.filter((c) => c.before && LINEAR.has(c.after.type) && !same(c.before.points, c.after.points)).map((c) => c.id));
  const rerouted = new Set<string>();
  for (const e of all()) {
    if (e.isDeleted || !LINEAR.has(e.type) || paths.has(e.id)) continue;
    const follows = [e.startBinding, e.endBinding].some((b) => geometry.has(boundTo(b) ?? ""));
    if (!follows && !restored.has(e.id)) continue;
    const fix = reroute(e, get, follows && routed.has(e.id) && !e.elbowed);
    if (fix) {
      amend(e.id, fix);
      rerouted.add(e.id);
    }
  }

  // Labels sit where their shape or arrow is now.
  const moved = touched();
  for (const e of all()) {
    if (e.isDeleted || e.type !== "text" || typeof e.containerId !== "string") continue;
    const container = get(e.containerId);
    if (!container || container.isDeleted) continue;
    if (!moved.has(e.id) && !geometry.has(container.id) && !paths.has(container.id) && !rerouted.has(container.id)) continue;
    const draft: Record<string, unknown> = { ...e };
    placeLabel(draft, container);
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
export function revertMessage(r: RevertResult, before: Scene, how: "undo" | "redo" = "undo"): string {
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
    parts.push(`${parts.length ? "Kept" : `Nothing to ${how}: kept`} ${what} as ${r.kept.length === 1 ? "it is: it" : "they are: they"} changed since.`);
  }
  return parts.join(" ") || (how === "undo" ? "Nothing to undo: it is already gone." : "Nothing to redo: the board already has it.");
}
