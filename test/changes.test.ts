// Undoing agent changes. Uses Excalidraw's real converter, so it needs the server
// build (npm run build) first, like edit.test.ts.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diffElements, revert, revertMessage, summarize } from "../server/changes.ts";
import { createConverter } from "../server/convert.ts";
import { addElements, deleteElements, updateElements } from "../server/edit.ts";
import { type Element, type Scene, bump, emptyScene } from "../server/scene.ts";
import { Store, type StoreEvent } from "../server/store.ts";

const WORKER = path.resolve("dist/server/convert-worker.js");
const built = fs.existsSync(WORKER);
const convert = built ? createConverter(WORKER) : async () => [];

const byId = (scene: Scene) => new Map(scene.elements.map((e) => [e.id, e]));
const boundIds = (e: Element | undefined) => ((e?.boundElements as { id: string }[] | null) ?? []).map((b) => b.id);
const labelOf = (scene: Scene, id: string) => scene.elements.find((e) => e.containerId === id)!;

/** What the user does in the editor: change an element, with the version bump the editor gives it. */
const user = (scene: Scene, id: string, changes: Partial<Element>): Scene => ({
  ...scene,
  elements: scene.elements.map((e) => (e.id === id ? bump(e, changes) : e)),
});

const diagram = [
  { type: "rectangle", id: "web", x: 0, y: 0, width: 200, height: 100, label: "Web" },
  { type: "rectangle", id: "api", x: 400, y: 0, width: 200, height: 100, backgroundColor: "#d0bfff", label: "API" },
  { type: "arrow", id: "a1", start: { id: "web" }, end: { id: "api" }, label: "REST" },
];

/** The user's board, then one agent edit on it, and that edit's change. */
async function agentOn(base: Scene, edit: (scene: Scene) => Promise<Scene> | Scene) {
  const scene = await edit(base);
  return { scene, changes: diffElements(base.elements, scene.elements) };
}

describe.skipIf(!built)("revert", () => {
  it("removes what the agent added, with its labels, and unbinds the user's shapes from it", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene, changes } = await agentOn(base, async (s) => {
      const r = await addElements(s, [
        { type: "rectangle", id: "cache", x: 800, y: 0, width: 160, height: 100, label: "Redis" },
        { type: "arrow", id: "a2", start: { id: "api" }, end: { id: "cache" } },
      ], convert);
      return r.scene;
    });
    expect(boundIds(byId(scene).get("api"))).toContain("a2");

    const r = revert(scene, changes);
    const m = byId(r.scene);
    const redisLabel = labelOf(scene, "cache");
    for (const id of ["cache", "a2", redisLabel.id]) {
      expect(m.get(id)!.isDeleted).toBe(true);
      expect(m.get(id)!.version).toBeGreaterThan(byId(scene).get(id)!.version); // a tombstone that wins the merge
    }
    expect(m.get("api")!.isDeleted).toBe(false);
    expect(boundIds(m.get("api"))).not.toContain("a2");
    expect(r.removed.sort()).toEqual(["a2", "cache"]);
    expect(r.kept).toEqual([]);
    expect(revertMessage(r, scene)).toBe("Removed “Redis” and 1 arrow.");
  });

  it("puts back what the agent changed, and keeps what the user changed since", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await agentOn(base, (s) => updateElements(s, [{ id: "api", backgroundColor: "#ffc9c9", label: "API v2" }]).scene);
    // Then the user moves the box (the editor moves its label along).
    const label = labelOf(agent, "api");
    let scene = user(agent, "api", { x: 400, y: 300 });
    scene = user(scene, label.id, { y: (label.y as number) + 300 });

    const r = revert(scene, changes);
    const m = byId(r.scene);
    expect(m.get("api")).toMatchObject({ backgroundColor: "#d0bfff", x: 400, y: 300 }); // colour back, the user's move stays
    const text = m.get(label.id)!;
    expect(text).toMatchObject({ text: "API", originalText: "API" });
    // The old label sits centred on the box where the user put it.
    expect((text.x as number) + (text.width as number) / 2).toBeCloseTo(500);
    expect((text.y as number) + (text.height as number) / 2).toBeCloseTo(350);
    expect(r.reverted).toEqual(["api"]);
    expect(r.kept).toEqual([]);
  });

  it("leaves a field alone when the user changed it after the agent", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await agentOn(base, (s) => updateElements(s, [{ id: "api", backgroundColor: "#ffc9c9", strokeStyle: "dashed" }]).scene);
    const scene = user(agent, "api", { backgroundColor: "#b2f2bb" });

    const r = revert(scene, changes);
    expect(byId(r.scene).get("api")).toMatchObject({ backgroundColor: "#b2f2bb", strokeStyle: "solid" });
    expect(r.kept).toEqual(["api"]);
    expect(revertMessage(r, scene)).toBe("Put back “API” as it was. Kept “API” as it is: it changed since.");
  });

  it("moves a shape back, and re-routes an arrow the user has changed since", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await agentOn(base, (s) => updateElements(s, [{ id: "api", dy: 300 }]).scene);
    // The user drags web a little; the editor re-routes a1 from its new spot.
    const a1 = byId(agent).get("a1")!;
    let scene = user(agent, "web", { x: -50 });
    scene = user(scene, "a1", { x: (a1.x as number) - 50 });

    const r = revert(scene, changes);
    const m = byId(r.scene);
    expect(m.get("api")).toMatchObject({ x: 400, y: 0 });
    expect(m.get("web")).toMatchObject({ x: -50 });
    const arrow = m.get("a1")!;
    const end = (arrow.points as number[][]).at(-1)!;
    const tip = { x: (arrow.x as number) + end[0], y: (arrow.y as number) + end[1] };
    expect(tip.x).toBeLessThan(400); // at api's left edge again, not down where it was
    expect(tip.x).toBeGreaterThan(380);
    expect(tip.y).toBeCloseTo(50, 0);
    expect(arrow.x as number).toBeGreaterThan(150 - 1); // starts at web's right edge (web is 150 wide of x now: -50..150)
  });

  it("brings back what the agent deleted, with labels and arrow bindings", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const label = labelOf(base, "api");
    const { scene, changes } = await agentOn(base, (s) => deleteElements(s, ["api"]).scene);
    expect(byId(scene).get("a1")!.endBinding).toBeNull();

    const r = revert(scene, changes);
    const m = byId(r.scene);
    expect(m.get("api")!.isDeleted).toBe(false);
    expect(m.get(label.id)!.isDeleted).toBe(false);
    expect(m.get("a1")!.endBinding).toMatchObject({ elementId: "api" });
    expect(boundIds(m.get("api"))).toContain("a1");
    expect(r.restored).toEqual(["api"]);
    expect(revertMessage(r, scene)).toBe("Brought back “API”.");
  });

  it("keeps a shape the agent added if the user changed it since, label included", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await agentOn(base, async (s) => {
      const r = await addElements(s, [
        { type: "rectangle", id: "cache", x: 800, y: 0, width: 160, height: 100, label: "Redis" },
        { type: "arrow", id: "a2", start: { id: "api" }, end: { id: "cache" } },
      ], convert);
      return r.scene;
    });
    const scene = user(agent, "cache", { backgroundColor: "#ffd8a8" });

    const r = revert(scene, changes);
    const m = byId(r.scene);
    expect(m.get("cache")!.isDeleted).toBe(false);
    expect(m.get(labelOf(scene, "cache").id)!.isDeleted).toBe(false);
    expect(m.get("a2")!.isDeleted).toBe(true);
    expect(boundIds(m.get("cache"))).not.toContain("a2");
    expect(r.kept).toEqual(["cache"]);
    expect(revertMessage(r, scene)).toBe("Removed 1 arrow. Kept “Redis” as it is: it changed since.");
  });

  const queueOn = (base: Scene) =>
    agentOn(base, async (s) => {
      const r = await addElements(s, [
        { type: "rectangle", id: "queue", x: 800, y: 0, width: 160, height: 100, label: "Queue" },
        { type: "arrow", id: "a2", start: { id: "api" }, end: { id: "queue" } },
      ], convert);
      return r.scene;
    });

  it("does not count a bound arrow following its shape as a user change", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await queueOn(base);
    // The user drags the queue; the editor re-routes the arrow with it.
    let scene = user(agent, "queue", { y: 200 });
    scene = user(scene, "a2", { y: (byId(agent).get("a2")!.y as number) + 100, points: [[0, 0], [190, 100]] });

    const r = revert(scene, changes);
    const m = byId(r.scene);
    expect(m.get("queue")!.isDeleted).toBe(false);
    expect(m.get("a2")!.isDeleted).toBe(true);
    expect(boundIds(m.get("api"))).not.toContain("a2");
    expect(boundIds(m.get("queue"))).not.toContain("a2");
    expect(revertMessage(r, scene)).toBe("Removed 1 arrow. Kept “Queue” as it is: it changed since.");
  });

  it("keeps an added arrow the user changed, still bound, and then changes nothing", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await queueOn(base);
    let scene = user(agent, "queue", { y: 200 });
    scene = user(scene, "a2", { strokeColor: "#e03131" });

    const r = revert(scene, changes);
    expect(boundIds(byId(r.scene).get("api"))).toContain("a2");
    expect(diffElements(scene.elements, r.scene.elements)).toEqual([]);
    expect(r.kept.sort()).toEqual(["a2", "queue"]);
  });

  it("brings back a deleted element whose tombstone has since been pruned", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene, changes } = await agentOn(base, (s) => deleteElements(s, ["web"]).scene);
    const pruned = { ...scene, elements: scene.elements.filter((e) => !e.isDeleted) };
    const r = revert(pruned, changes);
    const web = byId(r.scene).get("web")!;
    expect(web.isDeleted).toBe(false);
    expect(web.version).toBeGreaterThan(byId(scene).get("web")!.version);
  });

  it("does nothing to a board where the change is already gone", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene, changes } = await agentOn(base, (s) => updateElements(s, [{ id: "web", strokeColor: "#e03131" }]).scene);
    const once = revert(scene, changes).scene;
    const twice = revert(once, changes);
    expect(diffElements(once.elements, twice.scene.elements)).toEqual([]);
  });

  it("redoes a deletion only if the shape did not change after the undo", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: gone, changes } = await agentOn(base, (s) => deleteElements(s, ["api"]).scene);
    const back = revert(gone, changes).scene;
    const undo = diffElements(gone.elements, back.elements);

    // Untouched: deleted again, label included, and the arrow comes loose.
    const again = revert(back, undo);
    expect(byId(again.scene).get("api")!.isDeleted).toBe(true);
    expect(byId(again.scene).get(labelOf(base, "api").id)!.isDeleted).toBe(true);
    expect(byId(again.scene).get("a1")!.endBinding).toBeNull();

    // Recoloured by the user since: it stays, whole and still bound.
    const scene = user(back, "api", { backgroundColor: "#b2f2bb" });
    const r = revert(scene, undo);
    expect(byId(r.scene).get("api")).toMatchObject({ isDeleted: false, backgroundColor: "#b2f2bb" });
    expect(byId(r.scene).get("a1")!.endBinding).toMatchObject({ elementId: "api" });
    expect(r.kept).toEqual(["api"]);
    expect(diffElements(scene.elements, r.scene.elements)).toEqual([]);
    expect(revertMessage(r, scene, "redo")).toBe("Nothing to redo: kept “API” as it is: it changed since.");
  });

  it("does not count the editor re-measuring a label as a user change", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram.slice(0, 2), convert);
    const added = await agentOn(base, async (s) => (await addElements(s, [diagram[2]], convert)).scene);
    const rest = labelOf(added.scene, "a1");
    const measured = user(added.scene, rest.id, { width: (rest.width as number) - 5.7, height: 24, text: "RE\nST" });
    expect(byId(revert(measured, added.changes).scene).get("a1")!.isDeleted).toBe(true);
    // What the user types is one.
    const typed = user(added.scene, rest.id, { text: "gRPC", originalText: "gRPC" });
    expect(byId(revert(typed, added.changes).scene).get("a1")!.isDeleted).toBe(false);

    const relabelled = await agentOn(base, (s) => updateElements(s, [{ id: "api", label: "Orders API" }]).scene);
    const label = labelOf(base, "api");
    const wrapped = user(relabelled.scene, label.id, { text: "Orders\nAPI", width: 60, height: 50 });
    expect(byId(revert(wrapped, relabelled.changes).scene).get(label.id)).toMatchObject({ text: "API", originalText: "API" });
  });

  it("does not bring back a label when the user has written a new one", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await agentOn(base, (s) => updateElements(s, [{ id: "api", label: "" }]).scene);
    const scene = updateElements(agent, [{ id: "api", label: "Mine" }]).scene;
    const r = revert(scene, changes);
    const labels = r.scene.elements.filter((e) => e.containerId === "api" && !e.isDeleted);
    expect(labels.map((l) => l.text)).toEqual(["Mine"]);
    expect(boundIds(byId(r.scene).get("api")).filter((id) => id !== "a1")).toEqual([labels[0].id]);
    expect(r.kept).toEqual(["api"]);
  });

  it("puts a label back along the side it is aligned to", async () => {
    const { scene: drawn } = await addElements(emptyScene("t"), diagram, convert);
    const label = labelOf(drawn, "api");
    const base = user(drawn, label.id, { textAlign: "left", verticalAlign: "top", x: 405, y: 5 });
    const deleted = await agentOn(base, (s) => deleteElements(s, ["api"]).scene);
    expect(byId(revert(deleted.scene, deleted.changes).scene).get(label.id)).toMatchObject({ isDeleted: false, x: 405, y: 5 });
    const moved = await agentOn(base, (s) => updateElements(s, [{ id: "api", dx: 100 }]).scene);
    expect(byId(moved.scene).get(label.id)).toMatchObject({ x: 505, y: 5 });
    expect(byId(revert(moved.scene, moved.changes).scene).get(label.id)).toMatchObject({ x: 405, y: 5 });
  });

  it("leaves arrows alone when undoing a resize they still fit, and moves only an end that does not", async () => {
    const { scene: drawn } = await addElements(emptyScene("t"), diagram.map((e) => ({ ...e, label: undefined })), convert);
    // The user's own arrow, near the top edges.
    const base = user(drawn, "a1", { x: 200, y: 10, points: [[0, 0], [200, 0]], width: 200, height: 0 });
    const { scene, changes } = await agentOn(base, (s) => updateElements(s, [{ id: "api", height: 400 }]).scene);
    expect(byId(revert(scene, changes).scene).get("a1")).toMatchObject({ x: 200, y: 10, points: [[0, 0], [200, 0]] });

    // Since then the user attached it low on the taller box.
    const low = user(scene, "a1", { points: [[0, 0], [200, 340]], height: 340 });
    const arrow = byId(revert(low, changes).scene).get("a1")!;
    const tip = (arrow.points as number[][]).at(-1)!;
    expect(arrow).toMatchObject({ x: 200, y: 10 });
    expect(10 + tip[1]).toBeLessThan(110);
  });

  it("keeps an elbow arrow square, at the spot it is pinned to", async () => {
    const { scene: drawn } = await addElements(emptyScene("t"), diagram.map((e) => ({ ...e, label: undefined })), convert);
    const base = user(drawn, "a1", {
      elbowed: true, x: 200, y: 50, points: [[0, 0], [100, 0], [100, 30], [200, 30]], width: 200, height: 30,
      startBinding: { elementId: "web", focus: 0, gap: 0, fixedPoint: [1, 0.5] },
      endBinding: { elementId: "api", focus: 0, gap: 0, fixedPoint: [0, 0.8] },
    });
    const { scene: agent, changes } = await agentOn(base, (s) => updateElements(s, [{ id: "api", height: 400 }]).scene);
    expect(byId(revert(agent, changes).scene).get("a1")!.points).toEqual([[0, 0], [100, 0], [100, 30], [200, 30]]);
    // The editor followed the taller box; undo brings the end back to 80% of the old height.
    const scene = user(agent, "a1", { points: [[0, 0], [100, 0], [100, 270], [200, 270]], height: 270 });
    expect(byId(revert(scene, changes).scene).get("a1")!.points).toEqual([[0, 0], [100, 0], [100, 30], [200, 30]]);
  });

  it("brings back a deleted arrow attached to where its shapes are now", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await agentOn(base, (s) => deleteElements(s, ["a1"]).scene);
    const arrow = byId(revert(user(agent, "web", { y: 500 }), changes).scene).get("a1")!;
    expect(arrow.isDeleted).toBe(false);
    expect(arrow.y as number).toBeGreaterThan(480); // starts at web again
    const tip = (arrow.points as number[][]).at(-1)!;
    expect((arrow.y as number) + tip[1]).toBeCloseTo(50, 0); // and still ends at api
  });

  it("leaves shapes in a frame it keeps", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene: agent, changes } = await agentOn(base, async (s) => {
      const frame: Element = { ...byId(s).get("web")!, id: "f", type: "frame", name: "Backend", version: 1, boundElements: null, width: 700, height: 200, index: "b00" };
      return { ...s, elements: [...s.elements.map((e) => (e.id === "web" || e.id === "api" ? bump(e, { frameId: "f" }) : e)), frame] };
    });
    const scene = user(agent, "f", { name: "My backend" });
    const r = revert(scene, changes);
    expect(byId(r.scene).get("web")!.frameId).toBe("f");
    expect(diffElements(scene.elements, r.scene.elements)).toEqual([]);
    expect(byId(revert(agent, changes).scene).get("web")!.frameId ?? null).toBeNull(); // an unchanged frame goes
  });

  it("summarises a change by what people call things", async () => {
    const { scene: base } = await addElements(emptyScene("t"), diagram, convert);
    const { scene, changes } = await agentOn(base, async (s) => {
      const r = await addElements(s, [
        { type: "ellipse", id: "db", x: 400, y: 300, width: 200, height: 100, label: "Postgres" },
        { type: "arrow", id: "a2", start: { id: "api" }, end: { id: "db" } },
        { type: "arrow", id: "a3", start: { id: "web" }, end: { id: "db" } },
      ], convert);
      return r.scene;
    });
    expect(summarize("Added", ["db", "a2", "a3"], changes, scene)).toBe("Added “Postgres” and 2 arrows");
    const labelled = updateElements(scene, [{ id: "a2", label: "SQL" }]).scene;
    expect(summarize("Changed", ["a2"], diffElements(scene.elements, labelled.elements), labelled)).toBe("Changed arrow “SQL”");
    const del = deleteElements(scene, ["db"]).scene;
    expect(summarize("Deleted", ["db"], diffElements(scene.elements, del.elements), del)).toBe("Deleted “Postgres”");
  });
});

describe.skipIf(!built)("Store change log", () => {
  let dir: string;
  let store: Store;
  let events: StoreEvent[];
  const agent = { name: "Claude", tool: "add_elements" };
  const draw = (board: string, elements: Record<string, unknown>[]) =>
    store.update(
      board,
      "mcp",
      async (scene) => {
        const r = await addElements(scene, elements, convert);
        return { scene: r.scene, result: r.ids, change: { verb: "Added" as const, ids: r.ids } };
      },
      agent,
    );
  const live = async (board: string) => (await store.read(board)).scene.elements.filter((e) => !e.isDeleted).map((e) => e.id);

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "boards-"));
    store = new Store(dir, "test");
    await store.init();
    events = [];
    store.events.on("event", (e: StoreEvent) => events.push(e));
  });
  afterEach(() => fsp.rm(dir, { recursive: true, force: true }));

  it("logs agent edits, undoes and redoes them, and tells open tabs", async () => {
    await store.create("b", "tab");
    const first = await draw("b", [{ type: "rectangle", id: "r1", x: 0, y: 0, width: 100, height: 60, label: "One" }]);
    await draw("b", [{ type: "rectangle", id: "r2", x: 200, y: 0, width: 100, height: 60 }]);
    expect(first.change).toMatchObject({ agent: "Claude", tool: "add_elements", summary: "Added “One”", ids: ["r1", expect.any(String)] });

    const log = await store.changes("b");
    expect(log.map((c) => c.summary)).toEqual(["Added 1 box", "Added “One”"]); // newest first
    expect(log[0]).not.toHaveProperty("elements");

    events.length = 0;
    const undone = await store.undo("b", null, "undo:tab"); // the newest
    expect(undone).toMatchObject({ removed: 1, message: "Removed 1 box." });
    expect(await live("b")).not.toContain("r2");
    expect(events).toContainEqual(expect.objectContaining({ type: "board", id: "b", by: "undo:tab" }));
    expect(events).toContainEqual({ type: "changes", id: "b" });
    expect((await store.changes("b"))[0].undone).toEqual(expect.any(Number));
    await expect(store.undo("b", log[0].id, "tab")).rejects.toMatchObject({ status: 409 });

    await store.undo("b", null, "tab"); // the next one not yet undone: r1
    expect(await live("b")).toEqual([]);

    await store.redo("b", log[0].id, "tab");
    expect(await live("b")).toEqual(["r2"]);
    expect((await store.changes("b"))[0].undone).toBeNull();
    await expect(store.redo("b", log[0].id, "tab")).rejects.toMatchObject({ status: 409 });
    await expect(store.undo("b", "nope", "tab")).rejects.toMatchObject({ status: 404 });
  });

  it("names only what a change really touched", async () => {
    await store.create("b", "tab");
    await draw("b", [
      { type: "rectangle", id: "r1", x: 0, y: 0, width: 100, height: 60, label: "One" },
      { type: "rectangle", id: "r2", x: 200, y: 0, width: 100, height: 60, label: "Two" },
    ]);
    const { change } = await store.update(
      "b",
      "mcp",
      async (scene) => {
        const r = updateElements(scene, [{ id: "r1", label: "Uno" }, { id: "r2", bogus: 1 }]);
        return { scene: r.scene, result: null, change: { verb: "Changed" as const, ids: r.ids } };
      },
      { name: "Claude", tool: "update_elements" },
    );
    expect(change).toMatchObject({ summary: "Changed “Uno”", ids: ["r1"] });
  });

  it("leaves a change in place when there is nothing left to undo", async () => {
    await store.create("b", "tab");
    await draw("b", [{ type: "rectangle", id: "r", x: 0, y: 0, width: 100, height: 60 }]);
    // The user restyles the box before undoing: it is theirs now.
    const scene = (await store.read("b")).scene;
    await store.save("b", { elements: scene.elements.map((e) => (e.id === "r" ? bump(e, { backgroundColor: "#ffc9c9" }) : e)) }, "tab");
    const r = await store.undo("b", null, "tab");
    expect(r).toMatchObject({ removed: 0, kept: 1, message: "Nothing to undo: kept 1 box as it is: it changed since." });
    expect((await store.changes("b"))[0].undone).toBeNull();
    expect(await live("b")).toEqual(["r"]);
  });

  it("does not log browser saves or edits without an agent", async () => {
    await store.create("b", "tab");
    await store.update("b", "mcp", async (scene) => ({ scene: (await addElements(scene, [{ type: "text", id: "t", x: 0, y: 0, text: "hi" }], convert)).scene, result: null }));
    expect(await store.changes("b")).toEqual([]);
    await expect(store.undo("b", null, "tab")).rejects.toMatchObject({ status: 404 });
  });

  it("keeps a board's changes when it or its folder moves, and drops them when it is deleted", async () => {
    await store.create("A/x", "tab");
    await draw("A/x", [{ type: "rectangle", id: "r", x: 0, y: 0, width: 100, height: 60 }]);
    await store.move("board", "A/x", "A/y");
    await store.move("folder", "A", "B/A");
    expect(await store.changes("B/A/y")).toHaveLength(1);
    await store.undo("B/A/y", null, "tab");
    expect(await live("B/A/y")).toEqual([]);

    await store.remove("folder", "B");
    await store.create("B/A/y", "tab");
    expect(await store.changes("B/A/y")).toEqual([]); // a new board of the same name starts clean
    expect(await fsp.readdir(path.join(dir, "changes"))).toEqual([]);
  });

  const edit = (board: string, updates: Record<string, unknown>[], who = agent) =>
    store.update(
      board,
      "mcp",
      async (scene) => {
        const r = updateElements(scene, updates);
        return { scene: r.scene, result: null, change: { verb: "Changed" as const, ids: r.ids } };
      },
      who,
    );
  const userSets = async (board: string, id: string, changes: Partial<Element>) => {
    const { scene } = await store.read(board);
    await store.save(board, { elements: scene.elements.map((e) => (e.id === id ? bump(e, changes) : e)) }, "tab");
  };
  const box = (id: string) => ({ type: "rectangle", id, x: 0, y: 0, width: 100, height: 60 });

  it("keeps a change undone when a redo changes nothing", async () => {
    await store.create("b", "tab");
    await draw("b", [box("r")]);
    const { change } = await edit("b", [{ id: "r", strokeColor: "#e03131" }]);
    await store.undo("b", change!.id, "tab");
    await userSets("b", "r", { strokeColor: "#2f9e44" });
    expect((await store.redo("b", change!.id, "tab")).message).toMatch(/^Nothing to redo: kept/);
    expect((await store.changes("b"))[0].undone).toEqual(expect.any(Number));
    await userSets("b", "r", { strokeColor: "#1e1e1e" });
    await store.redo("b", change!.id, "tab"); // still possible
    expect((await store.read("b")).scene.elements[0].strokeColor).toBe("#e03131");
  });

  it("undoes the latest change that did something, but never skips one the user changed", async () => {
    await store.create("b", "tab");
    await draw("b", [box("r1")]);
    expect((await edit("b", [{ id: "r1", strokeColor: "#1e1e1e" }])).change).toBeNull(); // no change, not logged
    await draw("b", [box("r2")]);
    await userSets("b", "r2", { isDeleted: true });
    expect((await store.undo("b", null, "tab")).change.ids).toEqual(["r1"]); // r2 is gone already
    await draw("b", [box("r3")]);
    await draw("b", [box("r4")]);
    await userSets("b", "r4", { x: 50 });
    expect(await store.undo("b", null, "tab")).toMatchObject({ kept: 1, change: { ids: ["r4"], undone: null } });
    expect((await live("b")).sort()).toEqual(["r3", "r4"]);
  });

  it("undoes an agent's own latest change when no id is given", async () => {
    await store.create("b", "tab");
    await draw("b", [box("mine")]);
    await edit("b", [{ id: "mine", strokeColor: "#e03131" }], { name: "Cursor", tool: "update_elements" });
    await expect(store.undo("b", null, "mcp", "Codex")).rejects.toMatchObject({ status: 404 });
    expect((await store.undo("b", null, "mcp", "Claude")).change.agent).toBe("Claude");
  });

  it("brings back a deleted image with its picture, and in its old place, after a week", async () => {
    await store.create("b", "tab");
    await draw("b", [box("r")]);
    const shape = (await store.read("b")).scene.elements[0];
    const image: Element = { ...shape, id: "img", type: "image", fileId: "f1", index: "Zz", version: 1 };
    const file = { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AAAA", created: 1 };
    await store.save("b", { elements: [image, shape], files: { f1: file } }, "tab");
    const { change } = await store.update(
      "b",
      "mcp",
      async (scene) => {
        const r = deleteElements(scene, ["img"]);
        return { scene: r.scene, result: null, change: { verb: "Deleted" as const, ids: ["img"] } };
      },
      agent,
    );
    expect(change).not.toHaveProperty("files");
    // A week on, the tombstone and the picture are pruned.
    const boardFile = path.join(dir, "boards", "b.excalidraw");
    const scene = JSON.parse(await fsp.readFile(boardFile, "utf8"));
    await fsp.writeFile(boardFile, JSON.stringify({ ...scene, elements: scene.elements.filter((e: Element) => !e.isDeleted), files: {} }));
    await store.undo("b", change!.id, "tab");
    const after = (await store.read("b")).scene;
    expect(after.files.f1).toEqual(file);
    expect(after.elements.map((e) => e.id)).toEqual(["img", "r"]); // still behind the box
  });

  it("does not give a moved board the changes of an earlier one with that name", async () => {
    await store.create("a", "tab");
    await draw("a", [box("r")]);
    await store.create("F/x", "tab");
    await draw("F/x", [box("r")]);
    await fsp.rm(path.join(dir, "boards", "a.excalidraw")); // removed outside the app
    await fsp.rm(path.join(dir, "boards", "F"), { recursive: true });
    await store.create("new", "tab");
    await store.move("board", "new", "a");
    expect(await store.changes("a")).toEqual([]);
    await store.create("G/x", "tab");
    await store.move("folder", "G", "F");
    expect(await store.changes("F/x")).toEqual([]);
  });

  it("finishes a move, an undo and a delete when the change log cannot be written", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await store.create("a", "tab");
      await draw("a", [box("r")]);
      const failing = vi.spyOn(store as unknown as { writeChanges(): Promise<void> }, "writeChanges").mockRejectedValue(new Error("disk full"));
      events.length = 0;
      expect(await store.undo("a", null, "tab")).toMatchObject({ removed: 1 });
      await store.move("board", "a", "b");
      await store.remove("board", "b");
      expect(events.map((e) => e.type)).toEqual(["board", "changes", "moved", "tree", "deleted", "tree"]);
      expect(failing).toHaveBeenCalled();
      expect(quiet).toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps the board file plain: no change data in it", async () => {
    await store.create("b", "tab");
    await draw("b", [{ type: "rectangle", id: "r", x: 0, y: 0, width: 100, height: 60 }]);
    const file = JSON.parse(await fsp.readFile(path.join(dir, "boards", "b.excalidraw"), "utf8"));
    expect(Object.keys(file).sort()).toEqual(["appState", "elements", "files", "source", "type", "version"]);
  });
});
