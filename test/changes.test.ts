// Undoing agent changes. Uses Excalidraw's real converter, so it needs the server
// build (npm run build) first, like edit.test.ts.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("keeps the board file plain: no change data in it", async () => {
    await store.create("b", "tab");
    await draw("b", [{ type: "rectangle", id: "r", x: 0, y: 0, width: 100, height: 60 }]);
    const file = JSON.parse(await fsp.readFile(path.join(dir, "boards", "b.excalidraw"), "utf8"));
    expect(Object.keys(file).sort()).toEqual(["appState", "elements", "files", "source", "type", "version"]);
  });
});
