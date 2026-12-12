import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  QuestStore,
  QuestlogError,
  parseQuest,
  resolveStoreDir,
  serializeQuest,
  slugify,
} from "../src/store.js";

/** @type {string[]} */
const temps = [];

afterEach(async () => {
  await Promise.all(
    temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function tempStore() {
  const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
  temps.push(dir);
  const store = new QuestStore(path.join(dir, ".questlog"));
  await store.init();
  return store;
}

test("init scaffolds a quests directory and readme", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
  temps.push(dir);
  const root = path.join(dir, ".questlog");
  const store = new QuestStore(root);

  const created = await store.init();
  assert.equal(created, path.resolve(root));

  const names = await readdir(root);
  assert.ok(names.includes("quests"));
  assert.ok(names.includes("README.md"));

  const again = await store.init();
  assert.equal(again, path.resolve(root));
});

test("add creates a markdown quest with open status", async () => {
  const store = await tempStore();
  const quest = await store.add("Drink water", { notes: "eight glasses" });

  assert.equal(quest.id, "1");
  assert.equal(quest.status, "open");
  assert.equal(quest.title, "Drink water");
  assert.equal(quest.notes, "eight glasses");
  assert.ok(quest.created);
  assert.equal(quest.completed, null);
  assert.equal(quest.filename, "1-drink-water.md");

  const raw = await readFile(
    path.join(store.questsDir, quest.filename),
    "utf8",
  );
  assert.match(raw, /^---\n/);
  assert.match(raw, /id: 1/);
  assert.match(raw, /status: open/);
  assert.match(raw, /# Drink water/);
  assert.match(raw, /eight glasses/);
});

test("list returns created quests and hides completed by default", async () => {
  const store = await tempStore();
  await store.add("Drink water");
  await store.add("Stretch");
  await store.complete("1");

  const open = await store.list();
  assert.deepEqual(
    open.map((q) => q.id),
    ["2"],
  );

  const all = await store.list({ includeCompleted: true });
  assert.deepEqual(
    all.map((q) => q.id),
    ["1", "2"],
  );
  assert.equal(all[0].status, "completed");
  assert.ok(all[0].completed);
});

test("complete marks a quest done and persists it", async () => {
  const store = await tempStore();
  await store.add("Ship v1");
  const done = await store.complete("1");

  assert.equal(done.status, "completed");
  assert.ok(done.completed);

  const loaded = await store.get("1");
  assert.equal(loaded.status, "completed");
  assert.equal(loaded.completed, done.completed);

  const raw = await readFile(path.join(store.questsDir, loaded.filename ?? ""), "utf8");
  const parsed = parseQuest(raw);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.completed, done.completed);
});

test("ids increment across adds", async () => {
  const store = await tempStore();
  const a = await store.add("One");
  const b = await store.add("Two");
  const c = await store.add("Three");
  assert.deepEqual([a.id, b.id, c.id], ["1", "2", "3"]);
});

test("add rejects an empty title", async () => {
  const store = await tempStore();
  await assert.rejects(() => store.add("   "), (err) => {
    assert.ok(err instanceof QuestlogError);
    assert.equal(err.code, "EMPTY_TITLE");
    return true;
  });
});

test("complete rejects missing and already-done quests", async () => {
  const store = await tempStore();
  await store.add("Only one");

  await assert.rejects(() => store.complete("99"), (err) => {
    assert.ok(err instanceof QuestlogError);
    assert.equal(err.code, "NOT_FOUND");
    return true;
  });

  await store.complete("1");
  await assert.rejects(() => store.complete("1"), (err) => {
    assert.ok(err instanceof QuestlogError);
    assert.equal(err.code, "ALREADY_COMPLETE");
    return true;
  });
});

test("loadAll skips non-quest markdown so list and add still work", async () => {
  const store = await tempStore();
  await store.add("Keep me");
  await writeFile(
    path.join(store.questsDir, "notes.md"),
    "# stray notes\nthis is not a quest file\n",
    "utf8",
  );

  const listed = await store.list();
  assert.deepEqual(
    listed.map((q) => q.id),
    ["1"],
  );
  assert.equal(listed[0].title, "Keep me");

  const added = await store.add("Still works");
  assert.equal(added.id, "2");
  const after = await store.list();
  assert.deepEqual(
    after.map((q) => q.id),
    ["1", "2"],
  );
});

test("store methods fail before init", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
  temps.push(dir);
  const store = new QuestStore(path.join(dir, ".questlog"));

  await assert.rejects(() => store.list(), (err) => {
    assert.ok(err instanceof QuestlogError);
    assert.equal(err.code, "NOT_INITIALIZED");
    return true;
  });
});

test("parse and serialize round-trip a quest", () => {
  const quest = {
    id: "4",
    status: /** @type {const} */ ("open"),
    created: "2026-09-16T17:00:00.000Z",
    completed: null,
    title: "Write tests",
    notes: "cover create/list/complete",
  };
  const parsed = parseQuest(serializeQuest(quest));
  assert.deepEqual(parsed, quest);
});

test("slugify keeps filenames readable", () => {
  assert.equal(slugify("Drink water!"), "drink-water");
  assert.equal(slugify("   "), "quest");
});

test("resolveStoreDir prefers --dir then QUESTLOG_DIR then cwd default", () => {
  const cwd = "/tmp/project";
  assert.equal(
    resolveStoreDir(cwd, "custom-log"),
    path.resolve(cwd, "custom-log"),
  );
  assert.equal(
    resolveStoreDir(cwd, undefined, { QUESTLOG_DIR: "from-env" }),
    path.resolve(cwd, "from-env"),
  );
  assert.equal(resolveStoreDir(cwd, undefined, {}), path.join(cwd, ".questlog"));
});

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../bin/questlog.js", import.meta.url));

test("concurrent add calls with identical titles produce unique IDs without overwriting", async () => {
  const store = await tempStore();
  const count = 10;

  const created = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      store.add("Same Title", { notes: `note-${i}` }),
    ),
  );

  const ids = created.map((q) => Number(q.id)).sort((a, b) => a - b);
  assert.deepEqual(
    ids,
    Array.from({ length: count }, (_, i) => i + 1),
  );

  const filenames = new Set(created.map((q) => q.filename));
  assert.equal(filenames.size, count);

  const listed = await store.list();
  assert.equal(listed.length, count);
  assert.deepEqual(
    listed.map((q) => q.notes).sort(),
    Array.from({ length: count }, (_, i) => `note-${i}`).sort(),
  );
});

test("concurrent add calls with different titles produce distinct IDs", async () => {
  const store = await tempStore();
  const titles = [
    "Alpha",
    "Beta",
    "Gamma",
    "Delta",
    "Epsilon",
    "Zeta",
    "Eta",
    "Theta",
    "Iota",
    "Kappa",
  ];

  const created = await Promise.all(titles.map((title) => store.add(title)));
  const ids = created.map((q) => Number(q.id)).sort((a, b) => a - b);
  assert.deepEqual(
    ids,
    Array.from({ length: titles.length }, (_, i) => i + 1),
  );

  for (const quest of created) {
    const fetched = await store.get(quest.id);
    assert.equal(fetched.title, quest.title);
    assert.equal(fetched.filename, quest.filename);
  }
});

test("concurrent CLI add processes do not race on IDs or overwrite files", async () => {
  const store = await tempStore();
  const titles = [
    "Shared Slug",
    "Shared Slug",
    "Shared Slug",
    "Unique One",
    "Unique Two",
    "Unique Three",
  ];

  await Promise.all(
    titles.map((title) =>
      execFileAsync(process.execPath, [CLI_PATH, "--dir", store.rootDir, "add", title]),
    ),
  );

  const listed = await store.list();
  assert.equal(listed.length, titles.length);
  assert.deepEqual(
    listed.map((q) => Number(q.id)),
    [1, 2, 3, 4, 5, 6],
  );
  assert.deepEqual(listed.map((q) => q.title).sort(), [...titles].sort());
});

test("add skips IDs of unparseable numeric-prefix files and never overwrites them", async () => {
  const store = await tempStore();
  await store.add("First quest");

  const corruptPath = path.join(store.questsDir, "2-drink-water.md");
  const corruptContent = "temporarily corrupted quest without frontmatter\n";
  await writeFile(corruptPath, corruptContent, "utf8");

  const emptyPath = path.join(store.questsDir, "5-empty.md");
  await writeFile(emptyPath, "", "utf8");

  const added = await store.add("Drink water");
  assert.equal(added.id, "6");
  assert.equal(added.filename, "6-drink-water.md");

  assert.equal(await readFile(corruptPath, "utf8"), corruptContent);
  assert.equal(await readFile(emptyPath, "utf8"), "");
});

test("writeQuest exclusive mode rejects existing files and add retries on EEXIST", async () => {
  const store = await tempStore();
  const first = await store.add("Collide me", { notes: "original" });

  await assert.rejects(
    () =>
      store.writeQuest(first.filename ?? "", first, { exclusive: true }),
    (err) => err && err.code === "EEXIST",
  );

  // Simulate an external race where nextAvailableId initially returns an already-taken ID.
  const originalNext = store.nextAvailableId.bind(store);
  let forcedStale = true;
  store.nextAvailableId = async () => {
    if (forcedStale) {
      forcedStale = false;
      return 1;
    }
    return originalNext();
  };

  const second = await store.add("Collide me", { notes: "retried" });
  assert.equal(second.id, "2");
  assert.equal(second.filename, "2-collide-me.md");

  const firstReloaded = await store.get("1");
  assert.equal(firstReloaded.notes, "original");
});

test("complete replaces quest file atomically via rename and leaves no temp or lock files", async () => {
  const store = await tempStore();
  const added = await store.add("Atomic quest", { notes: "preserve me" });
  const questPath = path.join(store.questsDir, added.filename ?? "");
  const beforeStat = await stat(questPath);

  const done = await store.complete("1");
  assert.equal(done.status, "completed");

  const afterStat = await stat(questPath);
  assert.notEqual(
    afterStat.ino,
    beforeStat.ino,
    "expected complete() to replace file via atomic rename (new inode)",
  );

  const questFiles = await readdir(store.questsDir);
  assert.deepEqual(questFiles, [added.filename]);

  const rootEntries = await readdir(store.rootDir);
  assert.ok(!rootEntries.includes(".lock"), "lock file should be removed");
});

test("concurrent complete calls allow only one completion", async () => {
  const store = await tempStore();
  await store.add("Finish once");

  const results = await Promise.allSettled([
    store.complete("1"),
    store.complete("1"),
  ]);

  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof QuestlogError);
  assert.equal(rejected[0].reason.code, "ALREADY_COMPLETE");
});

test("stale lock files are recovered automatically", async () => {
  const store = await tempStore();
  const lockPath = path.join(store.rootDir, ".lock");
  await writeFile(lockPath, "999999\n0\n", "utf8");
  const staleTime = new Date(Date.now() - 60_000);
  await utimes(lockPath, staleTime, staleTime);

  const quest = await store.add("Recovered after crash");
  assert.equal(quest.id, "1");

  const rootEntries = await readdir(store.rootDir);
  assert.ok(!rootEntries.includes(".lock"));
});

test("multiline titles normalize to single line and round-trip cleanly through complete()", async () => {
  const store = await tempStore();
  const added = await store.add("Ship release\nwith changelog\r\nnotes", {
    notes: "Original body",
  });
  assert.equal(added.title, "Ship release with changelog notes");
  assert.equal(added.notes, "Original body");

  const reloaded = await store.get(added.id);
  assert.equal(reloaded.title, "Ship release with changelog notes");
  assert.equal(reloaded.notes, "Original body");

  const completed = await store.complete(added.id);
  assert.equal(completed.title, "Ship release with changelog notes");
  assert.equal(completed.notes, "Original body");

  const afterComplete = await store.get(added.id);
  assert.equal(afterComplete.title, "Ship release with changelog notes");
  assert.equal(afterComplete.notes, "Original body");
});

test("parseQuest strips UTF-8 BOM and preserves unknown frontmatter keys across complete()", async () => {
  const store = await tempStore();
  await store.init();
  const bomFile = path.join(store.questsDir, "7-bom-quest.md");
  await writeFile(
    bomFile,
    "\uFEFF---\r\nid: 7\r\nstatus: open\r\ncreated: 2026-01-01T00:00:00.000Z\r\ncompleted:\r\npriority: high\r\nowner: alice\r\n---\r\n\r\n# UTF-8 BOM quest\r\n\r\nSaved on Windows\r\n",
    "utf8",
  );

  const loaded = await store.get("7");
  assert.equal(loaded.id, "7");
  assert.equal(loaded.title, "UTF-8 BOM quest");
  assert.equal(loaded.notes, "Saved on Windows");
  assert.deepEqual(loaded.extraMeta, { priority: "high", owner: "alice" });

  await store.complete("7");
  const afterComplete = await store.get("7");
  assert.equal(afterComplete.status, "completed");
  assert.deepEqual(afterComplete.extraMeta, { priority: "high", owner: "alice" });
});

test("parseQuest rejects frontmatter missing id and list() skips such files", async () => {
  assert.throws(
    () =>
      parseQuest(
        "---\ntitle: Not a quest\nstatus: open\n---\n\n# Just a note\n",
      ),
    (err) => err instanceof QuestlogError && err.code === "INVALID_FILE",
  );

  const store = await tempStore();
  await store.add("Real quest");
  await writeFile(
    path.join(store.questsDir, "notes.md"),
    "---\ntags: scratch\n---\n\n# Scratchpad\n",
    "utf8",
  );

  const quests = await store.list({ includeCompleted: true });
  assert.equal(quests.length, 1);
  assert.equal(quests[0].id, "1");
});

test("withLock does not steal a live-PID lock and never unlinks a replaced lock", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
  temps.push(dir);
  const store = new QuestStore(path.join(dir, ".questlog"), {
    lockTimeoutMs: 120,
    staleLockMs: 40,
  });
  await store.init();

  // Live PID lock with old mtime must not be stolen
  const lockPath = path.join(store.rootDir, ".lock");
  const livePayload = `${process.pid}\n${Date.now() - 60_000}\nforeign-token\n`;
  await writeFile(lockPath, livePayload, "utf8");
  const oldTime = new Date(Date.now() - 60_000);
  await utimes(lockPath, oldTime, oldTime);

  await assert.rejects(() => store.add("Blocked by live owner"), (err) => {
    assert.ok(err instanceof QuestlogError);
    assert.equal(err.code, "LOCK_TIMEOUT");
    return true;
  });
  assert.equal(await readFile(lockPath, "utf8"), livePayload);

  // Release must not unlink `.lock` if its ownership token changed
  await rm(lockPath);
  const replacement = `${process.pid}\n${Date.now()}\nother-holder\n`;
  await store.withLock(async () => {
    await writeFile(lockPath, replacement, "utf8");
  });
  assert.equal(await readFile(lockPath, "utf8"), replacement);
});

test("withLock cleans up lock file when writeFile or close throws after open", async () => {
  const { open: realOpen } = await import("node:fs/promises");
  for (const failPhase of ["writeFile", "close"]) {
    const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
    temps.push(dir);
    let injected = false;
    const store = new QuestStore(path.join(dir, ".questlog"), {
      fs: {
        async open(filePath, flags) {
          const handle = await realOpen(filePath, flags);
          if (!injected && path.basename(String(filePath)) === ".lock") {
            injected = true;
            return {
              async writeFile(...args) {
                if (failPhase === "writeFile") {
                  const err = new Error("simulated write failure");
                  err.code = "EIO";
                  throw err;
                }
                return handle.writeFile(...args);
              },
              async close() {
                await handle.close();
                if (failPhase === "close") {
                  const err = new Error("simulated close failure");
                  err.code = "EIO";
                  throw err;
                }
              },
            };
          }
          return handle;
        },
      },
    });
    await store.init();

    await assert.rejects(() => store.add("Fails lock write"), (err) => err && err.code === "EIO");
    const entries = await readdir(store.rootDir);
    assert.ok(!entries.includes(".lock"), `lock file leaked after ${failPhase} failure`);

    const quest = await store.add("Succeeds after cleanup");
    assert.equal(quest.id, "1");
  }
});

test("crash recovery reclaims fresh dead-PID lock immediately and empty lock before LOCK_TIMEOUT", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
  temps.push(dir);
  const defaultStore = new QuestStore(path.join(dir, ".questlog-defaults"));
  assert.ok(
    defaultStore.staleLockMs < defaultStore.lockTimeoutMs,
    "default staleLockMs must be shorter than lockTimeoutMs",
  );

  const store = new QuestStore(path.join(dir, ".questlog"), {
    lockTimeoutMs: 600,
    staleLockMs: 60,
  });
  await store.init();
  const lockPath = path.join(store.rootDir, ".lock");

  // Fresh lock file left behind by a crashed/dead PID recovers immediately
  await writeFile(lockPath, "99999999\n" + Date.now() + "\ncrash\n", "utf8");
  const startDead = Date.now();
  const q1 = await store.add("Recovered from dead PID");
  assert.equal(q1.id, "1");
  assert.ok(Date.now() - startDead < 400);

  // Fresh empty lock file becomes stale after staleLockMs and recovers before lockTimeoutMs
  await writeFile(lockPath, "", "utf8");
  const q2 = await store.add("Recovered from empty lock");
  assert.equal(q2.id, "2");
});

test("unremovable stale lock sleeps and exits with LOCK_TIMEOUT instead of busy-looping", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
  temps.push(dir);
  const { rename: realRename, unlink: realUnlink } = await import("node:fs/promises");
  let unlinkAttempts = 0;

  const store = new QuestStore(path.join(dir, ".questlog"), {
    lockTimeoutMs: 80,
    staleLockMs: 10,
    fs: {
      async rename(src, dst) {
        if (path.basename(String(src)) === ".lock") {
          const err = new Error("simulated EPERM rename");
          err.code = "EPERM";
          throw err;
        }
        return realRename(src, dst);
      },
      async unlink(target) {
        if (path.basename(String(target)) === ".lock") {
          unlinkAttempts += 1;
          const err = new Error("simulated EPERM unlink");
          err.code = "EPERM";
          throw err;
        }
        return realUnlink(target);
      },
    },
  });
  await store.init();
  const lockPath = path.join(store.rootDir, ".lock");
  await writeFile(lockPath, "99999999\n0\nstuck\n", "utf8");

  const start = Date.now();
  await assert.rejects(() => store.add("Cannot remove lock"), (err) => {
    assert.ok(err instanceof QuestlogError);
    assert.equal(err.code, "LOCK_TIMEOUT");
    return true;
  });
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 70, `expected timeout wait, got ${elapsed}ms`);
  assert.ok(unlinkAttempts < 40, `expected backoff rather than busy-loop, got ${unlinkAttempts} attempts`);
});

test("complete retries transient rename EPERM/EBUSY and falls back to in-place write on persistent Windows lock", async () => {
  const { rename: realRename } = await import("node:fs/promises");

  // Case 1: transient EPERM/EBUSY succeeds via retry and keeps atomic rename
  {
    const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
    temps.push(dir);
    let renameCalls = 0;
    const store = new QuestStore(path.join(dir, ".questlog"), {
      fs: {
        async rename(src, dst) {
          renameCalls += 1;
          if (renameCalls <= 2) {
            const err = new Error("transient scanner lock");
            err.code = renameCalls === 1 ? "EPERM" : "EBUSY";
            throw err;
          }
          return realRename(src, dst);
        },
      },
    });
    await store.init();
    const added = await store.add("Transient rename lock");
    const questPath = path.join(store.questsDir, added.filename ?? "");
    const beforeIno = (await stat(questPath)).ino;

    const done = await store.complete(added.id);
    assert.equal(done.status, "completed");
    assert.equal(renameCalls, 3);
    assert.notEqual((await stat(questPath)).ino, beforeIno);
    assert.deepEqual(await readdir(store.questsDir), [added.filename]);
  }

  // Case 2: persistent EBUSY (open file without delete sharing on Windows) falls back to in-place write
  {
    const dir = await mkdtemp(path.join(tmpdir(), "questlog-"));
    temps.push(dir);
    let renameCalls = 0;
    const store = new QuestStore(path.join(dir, ".questlog"), {
      fs: {
        async rename() {
          renameCalls += 1;
          const err = new Error("open in editor");
          err.code = "EBUSY";
          throw err;
        },
      },
    });
    await store.init();
    const added = await store.add("Open in editor", { notes: "keep notes" });
    const done = await store.complete(added.id);
    assert.equal(done.status, "completed");
    assert.ok(renameCalls >= 2);

    const reloaded = await store.get(added.id);
    assert.equal(reloaded.status, "completed");
    assert.equal(reloaded.notes, "keep notes");
    assert.deepEqual(await readdir(store.questsDir), [added.filename]);
  }
});
