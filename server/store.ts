// Boards are plain .excalidraw files in nested folders. Every write goes through
// one queue, so a browser save, an MCP edit and a move can never interleave.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { type Change, type ChangeInfo, type Verb, changeInfo, deletedFiles, diffElements, newChangeId, revert, revertMessage, summarize, touchedIds } from "./changes.ts";
import { HttpError } from "./errors.ts";
import { BOARD_EXT, parentOf } from "./paths.ts";
import { type Element, type Scene, emptyScene, mergeElements, orderByIndex, parseScene, prune, serializeScene } from "./scene.ts";

export type Kind = "board" | "folder";

export type StoreEvent =
  | { type: "board"; id: string; etag: string; by: string; focus?: string[] }
  | { type: "tree" }
  | { type: "moved"; kind: Kind; from: string; to: string }
  | { type: "deleted"; kind: Kind; id: string }
  | { type: "changes"; id: string };

export type Tree = {
  folders: string[];
  boards: { id: string; updated: number; size: number }[];
};

export type SaveInput = {
  elements: Element[];
  appState?: Record<string, unknown>;
  files?: Scene["files"];
};

// Before a board is overwritten, its previous version is copied to history/<board>/,
// at most once per SNAPSHOT_EVERY_MS, keeping the newest HISTORY_KEEP. A safety net
// for a bad write: restore by copying a snapshot back over the board.
const SNAPSHOT_EVERY_MS = 10 * 60 * 1000;
const HISTORY_KEEP = 50;

// Agent changes are logged per board in changes/<hash of the board id>.json (the
// newest CHANGES_KEEP), so the user can undo one later. See changes.ts.
const CHANGES_KEEP = 50;

/** What an edit callback of update() returns. `change` names what an agent did, for the change log. */
export type EditResult<T> = { scene: Scene; result: T; focus?: string[]; change?: { verb: Verb; ids: string[] } };

/** Undoing or redoing a change: what happened, as counts of whole things, and a sentence for people. */
export type RevertOutcome = {
  change: ChangeInfo;
  removed: number;
  restored: number;
  reverted: number;
  kept: number;
  message: string;
};

const etagOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export class Store {
  readonly events = new EventEmitter();
  readonly boardsDir: string;
  readonly trashDir: string;
  readonly libraryFile: string;
  readonly historyDir: string;
  readonly changesDir: string;
  readonly source: string;
  private queue: Promise<unknown> = Promise.resolve();
  private lastSnapshot = new Map<string, number>();

  constructor(dataDir: string, source: string) {
    this.boardsDir = path.join(dataDir, "boards");
    this.trashDir = path.join(dataDir, "trash");
    this.historyDir = path.join(dataDir, "history");
    this.changesDir = path.join(dataDir, "changes");
    this.libraryFile = path.join(dataDir, "library.excalidrawlib");
    this.source = source;
    this.events.setMaxListeners(0);
  }

  async init() {
    await fs.mkdir(this.boardsDir, { recursive: true });
    await fs.mkdir(this.trashDir, { recursive: true });
  }

  private file(id: string) {
    return path.join(this.boardsDir, ...id.split("/")) + BOARD_EXT;
  }

  private dir(id: string) {
    return id ? path.join(this.boardsDir, ...id.split("/")) : this.boardsDir;
  }

  private emit(event: StoreEvent) {
    this.events.emit("event", event);
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op);
    this.queue = run.catch(() => {});
    return run;
  }

  private async snapshot(id: string) {
    const now = Date.now();
    if (now - (this.lastSnapshot.get(id) ?? 0) < SNAPSHOT_EVERY_MS) return;
    const dir = path.join(this.historyDir, ...id.split("/"));
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.copyFile(this.file(id), path.join(dir, `${new Date(now).toISOString().replace(/[:.]/g, "-")}${BOARD_EXT}`));
      this.lastSnapshot.set(id, now);
      const old = (await fs.readdir(dir)).filter((f) => f.endsWith(BOARD_EXT)).sort();
      for (const f of old.slice(0, -HISTORY_KEEP)) await fs.rm(path.join(dir, f));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("history snapshot of %j failed:", id, err);
    }
  }

  async tree(): Promise<Tree> {
    const tree: Tree = { folders: [], boards: [] };
    const walk = async (dirId: string) => {
      const entries = await fs.readdir(this.dir(dirId), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const id = dirId ? `${dirId}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          tree.folders.push(id);
          await walk(id);
        } else if (entry.isFile() && entry.name.endsWith(BOARD_EXT)) {
          const stat = await fs.stat(path.join(this.dir(dirId), entry.name));
          tree.boards.push({ id: id.slice(0, -BOARD_EXT.length), updated: stat.mtimeMs, size: stat.size });
        }
      }
    };
    await walk("");
    return tree;
  }

  async exists(id: string): Promise<boolean> {
    return fs.stat(this.file(id)).then(
      (s) => s.isFile(),
      () => false,
    );
  }

  async read(id: string): Promise<{ scene: Scene; etag: string }> {
    let text: string;
    try {
      text = await fs.readFile(this.file(id), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, `no board "${id}"`);
      throw err;
    }
    return { scene: parseScene(text), etag: etagOf(text) };
  }

  private async write(id: string, scene: Scene): Promise<string> {
    const text = serializeScene(scene);
    const target = this.file(id);
    await this.snapshot(id);
    // Write a hidden temp file next to the target, then rename: a reader sees the old file or the new one, never half.
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
    await fs.writeFile(tmp, text);
    await fs.rename(tmp, target);
    return etagOf(text);
  }

  create(id: string, by: string, scene: Scene = emptyScene(this.source)): Promise<{ etag: string }> {
    return this.serial(async () => {
      if (await this.exists(id)) throw new HttpError(409, `a board named "${id}" already exists`);
      await fs.mkdir(this.dir(parentOf(id)), { recursive: true });
      await this.writeChanges(id, []); // a log left by an earlier board of this name
      const etag = await this.write(id, scene);
      this.emit({ type: "tree" });
      this.emit({ type: "board", id, etag, by });
      return { etag };
    });
  }

  /** A browser save, merged per element. Returns the merged scene when it differs from what the browser sent. */
  save(id: string, input: SaveInput, by: string): Promise<{ etag: string; merged: Scene | null }> {
    return this.serial(async () => {
      const current = await this.read(id);
      const { elements, tookStored } = mergeElements(current.scene.elements, input.elements);
      const next = prune({
        ...current.scene,
        source: this.source,
        elements,
        appState: input.appState ?? current.scene.appState,
        files: { ...current.scene.files, ...input.files },
      });
      const etag = await this.write(id, next);
      if (etag !== current.etag) this.emit({ type: "board", id, etag, by });
      return { etag, merged: tookStored ? next : null };
    });
  }

  /**
   * A read-modify-write of one board (the MCP tools use this). With `agent`, what
   * the edit changed goes into the board's change log, so it can be undone.
   */
  update<T>(
    id: string,
    by: string,
    edit: (scene: Scene) => Promise<EditResult<T>>,
    agent?: { name: string; tool: string },
  ): Promise<{ etag: string; scene: Scene; result: T; change: ChangeInfo | null }> {
    return this.serial(async () => {
      const current = await this.read(id);
      const { scene, result, focus, change } = await edit(current.scene);
      const next = prune({ ...scene, source: this.source });
      const etag = await this.write(id, next);
      if (etag !== current.etag) this.emit({ type: "board", id, etag, by, focus });
      let logged: Change | null = null;
      const elements = agent && change ? diffElements(current.scene.elements, next.elements) : [];
      if (agent && change && elements.length) {
        const ids = touchedIds(change.ids, elements, next);
        logged = {
          id: newChangeId(),
          agent: agent.name,
          tool: agent.tool,
          summary: summarize(change.verb, ids, elements, next),
          at: Date.now(),
          ids,
          elements,
          files: deletedFiles(elements, current.scene.files),
        };
        const log = [...(await this.readChanges(id)), logged];
        // If this fails the edit stands; it just cannot be undone.
        if (await this.tryLog(id, () => this.writeChanges(id, log))) this.emit({ type: "changes", id });
        else logged = null;
      }
      return { etag, scene: next, result, change: logged && changeInfo(logged) };
    });
  }

  /** The board's agent changes, newest first. */
  async changes(id: string): Promise<ChangeInfo[]> {
    if (!(await this.exists(id))) throw new HttpError(404, `no board "${id}"`);
    return (await this.readChanges(id)).map(changeInfo).reverse();
  }

  /**
   * Undo one agent change: by default the newest not yet undone, of `agent` if
   * given. Only what that change did goes back; whatever changed since stays
   * (changes.ts revert).
   */
  undo(id: string, changeId: string | null, by: string, agent?: string): Promise<RevertOutcome> {
    return this.serial(async () => {
      const log = await this.readChanges(id);
      const candidates = changeId
        ? log.filter((c) => c.id === changeId)
        : log.filter((c) => !c.undone && (agent === undefined || c.agent === agent)).reverse();
      if (!candidates.length) {
        if (changeId) throw new HttpError(404, `no change "${changeId}" on "${id}"`);
        throw new HttpError(404, agent === undefined ? `nothing to undo on "${id}"` : `no change by ${agent} to undo on "${id}"; to undo another agent's, give its change id`);
      }
      if (candidates[0].undone) throw new HttpError(409, "that change is already undone");
      let first: RevertOutcome | undefined;
      for (const change of candidates) {
        const { outcome, diff, files } = await this.applyRevert(id, change, "undo", by);
        if (diff.length) {
          change.undone = { at: Date.now(), elements: diff, files };
          await this.tryLog(id, () => this.writeChanges(id, log));
          this.emit({ type: "changes", id });
          return { change: changeInfo(change), ...outcome };
        }
        // Nothing to put back: the change stays as it is, not "undone". If that is because
        // it is all gone already, the one before is the latest; if because it was changed
        // since, stop here rather than undo something older than was asked for.
        first ??= { change: changeInfo(change), ...outcome };
        if (outcome.kept) return { change: changeInfo(change), ...outcome };
      }
      return first!;
    });
  }

  /** Put an undone change back: undo the undo, again keeping whatever changed since. */
  redo(id: string, changeId: string, by: string): Promise<RevertOutcome> {
    return this.serial(async () => {
      const log = await this.readChanges(id);
      const change = log.find((c) => c.id === changeId);
      if (!change) throw new HttpError(404, `no change "${changeId}" on "${id}"`);
      if (!change.undone) throw new HttpError(409, "that change is not undone");
      const { outcome, diff } = await this.applyRevert(id, change.undone, "redo", by);
      // Nothing to put back: it is still undone, and can be redone later.
      if (diff.length) {
        delete change.undone;
        await this.tryLog(id, () => this.writeChanges(id, log));
        this.emit({ type: "changes", id });
      }
      return { change: changeInfo(change), ...outcome };
    });
  }

  private async applyRevert(id: string, change: Pick<Change, "elements" | "files">, how: "undo" | "redo", by: string) {
    if (!(await this.exists(id))) throw new HttpError(404, `no board "${id}"`);
    const current = await this.read(id);
    const r = revert(current.scene, change.elements);
    // Pictures of images that come back; prune drops those no element uses.
    const files = { ...change.files, ...current.scene.files };
    const next = prune({ ...r.scene, elements: orderByIndex(r.scene.elements), files, source: this.source });
    const diff = diffElements(current.scene.elements, next.elements);
    if (diff.length) {
      const etag = await this.write(id, next);
      if (etag !== current.etag) this.emit({ type: "board", id, etag, by, focus: r.focus });
    }
    const outcome = {
      removed: r.removed.length,
      restored: r.restored.length,
      reverted: r.reverted.length,
      kept: r.kept.length,
      message: revertMessage(r, current.scene, how),
    };
    return { outcome, diff, files: deletedFiles(diff, files) };
  }

  /** Write to a change log. By then the board itself has changed, so a failure is reported, not thrown. */
  private async tryLog(id: string, op: () => Promise<void>): Promise<boolean> {
    try {
      await op();
      return true;
    } catch (err) {
      console.error("could not write the change log of %j:", id, err);
      return false;
    }
  }

  private changesFile(id: string) {
    return path.join(this.changesDir, `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`);
  }

  private async readChanges(id: string): Promise<Change[]> {
    try {
      const data = JSON.parse(await fs.readFile(this.changesFile(id), "utf8"));
      return data?.board === id && Array.isArray(data.changes) ? data.changes : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("change log of %j is unreadable:", id, err);
      return [];
    }
  }

  private async writeChanges(id: string, changes: Change[]) {
    const file = this.changesFile(id);
    if (changes.length === 0) {
      await fs.rm(file, { force: true });
      return;
    }
    await fs.mkdir(this.changesDir, { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ board: id, changes: changes.slice(-CHANGES_KEEP) }));
    await fs.rename(tmp, file);
  }

  private async moveChanges(kind: Kind, from: string, to: string) {
    // Logs left under the new name by boards that are no longer there.
    for (const board of await this.loggedBoards(kind, to)) await this.writeChanges(board, []);
    for (const board of await this.loggedBoards(kind, from)) {
      const changes = await this.readChanges(board);
      if (changes.length === 0) continue;
      await this.writeChanges(to + board.slice(from.length), changes); // the new one first: a failure loses nothing
      await this.writeChanges(board, []);
    }
  }

  /** Boards with a change log: `id` itself, or every board inside folder `id`. */
  private async loggedBoards(kind: Kind, id: string): Promise<string[]> {
    if (kind === "board") return [id];
    const names = await fs.readdir(this.changesDir).catch(() => [] as string[]);
    const out: string[] = [];
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      try {
        const { board } = JSON.parse(await fs.readFile(path.join(this.changesDir, name), "utf8"));
        if (typeof board === "string" && board.startsWith(id + "/")) out.push(board);
      } catch {
        // unreadable: belongs to no board we can name
      }
    }
    return out;
  }

  createFolder(id: string): Promise<void> {
    return this.serial(async () => {
      const dir = this.dir(id);
      const exists = await fs.stat(dir).then(
        () => true,
        () => false,
      );
      if (exists) throw new HttpError(409, `a folder named "${id}" already exists`);
      await fs.mkdir(dir, { recursive: true });
      this.emit({ type: "tree" });
    });
  }

  move(kind: Kind, from: string, to: string): Promise<void> {
    return this.serial(async () => {
      if (from === to) return;
      if (kind === "folder" && (to + "/").startsWith(from + "/")) {
        throw new HttpError(400, "a folder cannot be moved into itself");
      }
      const src = kind === "board" ? this.file(from) : this.dir(from);
      const dst = kind === "board" ? this.file(to) : this.dir(to);
      await fs.stat(src).catch(() => {
        throw new HttpError(404, `no ${kind} "${from}"`);
      });
      const taken = await fs.stat(dst).then(
        () => true,
        () => false,
      );
      // On a case-insensitive disk (macOS) a rename that only changes case finds itself.
      if (taken && from.toLowerCase() !== to.toLowerCase()) {
        throw new HttpError(409, `a ${kind} named "${to}" already exists`);
      }
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.rename(src, dst);
      // The change log follows the board, so a moved board can still be undone.
      await this.tryLog(to, () => this.moveChanges(kind, from, to));
      this.emit({ type: "moved", kind, from, to });
      this.emit({ type: "tree" });
    });
  }

  /** Deleting moves the board or folder into trash/, named with the time it was deleted. */
  remove(kind: Kind, id: string): Promise<void> {
    return this.serial(async () => {
      const src = kind === "board" ? this.file(id) : this.dir(id);
      await fs.stat(src).catch(() => {
        throw new HttpError(404, `no ${kind} "${id}"`);
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const name = `${stamp} ${id.replaceAll("/", " ∕ ")}${kind === "board" ? BOARD_EXT : ""}`;
      await fs.rename(src, path.join(this.trashDir, name));
      await this.tryLog(id, async () => {
        for (const board of await this.loggedBoards(kind, id)) await this.writeChanges(board, []);
      });
      this.emit({ type: "deleted", kind, id });
      this.emit({ type: "tree" });
    });
  }

  async readLibrary(): Promise<unknown[]> {
    try {
      const data = JSON.parse(await fs.readFile(this.libraryFile, "utf8"));
      return Array.isArray(data.libraryItems) ? data.libraryItems : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  writeLibrary(libraryItems: unknown[]): Promise<void> {
    return this.serial(async () => {
      const text = JSON.stringify({ type: "excalidrawlib", version: 2, source: this.source, libraryItems }, null, 2);
      const tmp = `${this.libraryFile}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, text);
      await fs.rename(tmp, this.libraryFile);
    });
  }
}
