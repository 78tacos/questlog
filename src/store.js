import { randomBytes } from "node:crypto";
import {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

const DEFAULT_DIRNAME = ".questlog";
const QUESTS_DIRNAME = "quests";
const LOCK_FILENAME = ".lock";
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 5_000;
const LOCK_RETRY_BASE_MS = 5;
const LOCK_RETRY_JITTER_MS = 15;
const MAX_CREATE_ATTEMPTS = 1000;
const MAX_RENAME_RETRIES = 5;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const STANDARD_META_KEYS = new Set(["id", "status", "created", "completed"]);

const defaultFs = {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
};

const INIT_README = `# questlog

This folder is your local quest store. Each file in \`quests/\` is one quest.

Keep the YAML-ish frontmatter keys (\`id\`, \`status\`, \`created\`, \`completed\`) intact if you edit by hand.

Managed by questlog — https://github.com/78tacos/questlog
`;

export class QuestlogError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message);
    this.name = "QuestlogError";
    this.code = code;
  }
}

/**
 * @typedef {object} Quest
 * @property {string} id
 * @property {"open" | "completed"} status
 * @property {string} created
 * @property {string | null} completed
 * @property {string} title
 * @property {string} notes
 * @property {Record<string, string>} [extraMeta]
 * @property {string} [filename]
 */

export class QuestStore {
  /**
   * @param {string} rootDir
   * @param {{ lockTimeoutMs?: number, staleLockMs?: number, fs?: Partial<typeof defaultFs> }} [options]
   */
  constructor(rootDir, options = {}) {
    this.rootDir = path.resolve(rootDir);
    this.questsDir = path.join(this.rootDir, QUESTS_DIRNAME);
    this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? STALE_LOCK_MS;
    this.fs = options.fs ? { ...defaultFs, ...options.fs } : defaultFs;
  }

  async init() {
    await this.fs.mkdir(this.questsDir, { recursive: true });
    const readmePath = path.join(this.rootDir, "README.md");
    try {
      await this.fs.writeFile(readmePath, INIT_README, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      if (!isErrorCode(err, "EEXIST")) {
        throw err;
      }
    }
    return this.rootDir;
  }

  /**
   * @param {string} title
   * @param {{ notes?: string }} [options]
   * @returns {Promise<Quest>}
   */
  async add(title, options = {}) {
    await this.ensureReady();
    const trimmed = normalizeTitle(title);
    if (!trimmed) {
      throw new QuestlogError("Quest title cannot be empty.", "EMPTY_TITLE");
    }

    const notes = normalizeNotes(options.notes);
    const slug = slugify(trimmed);

    return this.withLock(async () => {
      let candidate = await this.nextAvailableId();
      for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
        const id = String(candidate);
        const created = new Date().toISOString();
        const quest = {
          id,
          status: /** @type {const} */ ("open"),
          created,
          completed: null,
          title: trimmed,
          notes,
        };
        const filename = `${id}-${slug}.md`;
        try {
          await this.writeQuest(filename, quest, { exclusive: true });
          return { ...quest, filename };
        } catch (err) {
          if (isErrorCode(err, "EEXIST")) {
            const latest = await this.nextAvailableId();
            candidate = Math.max(candidate + 1, latest);
            continue;
          }
          throw err;
        }
      }
      throw new QuestlogError(
        "Failed to allocate a unique quest ID after multiple attempts.",
        "ID_ALLOCATION_FAILED",
      );
    });
  }

  /**
   * @param {{ includeCompleted?: boolean }} [options]
   * @returns {Promise<Quest[]>}
   */
  async list(options = {}) {
    await this.ensureReady();
    const quests = await this.loadAll();
    if (options.includeCompleted) {
      return quests;
    }
    return quests.filter((quest) => quest.status === "open");
  }

  /**
   * @param {string} id
   * @returns {Promise<Quest>}
   */
  async get(id) {
    await this.ensureReady();
    const quest = await this.findById(id);
    if (!quest) {
      throw new QuestlogError(`No quest with id ${id}.`, "NOT_FOUND");
    }
    return quest;
  }

  /**
   * @param {string} id
   * @returns {Promise<Quest>}
   */
  async complete(id) {
    await this.ensureReady();
    return this.withLock(async () => {
      const quest = await this.get(id);
      if (quest.status === "completed") {
        throw new QuestlogError(
          `Quest ${quest.id} is already completed.`,
          "ALREADY_COMPLETE",
        );
      }
      const updated = {
        ...quest,
        status: /** @type {const} */ ("completed"),
        completed: new Date().toISOString(),
      };
      await this.writeQuest(quest.filename, updated);
      return updated;
    });
  }

  async ensureReady() {
    try {
      await this.fs.access(this.questsDir);
    } catch {
      throw new QuestlogError(
        `No questlog found at ${this.rootDir}. Run \`questlog init\` first.`,
        "NOT_INITIALIZED",
      );
    }
  }

  /** @returns {Promise<Quest[]>} */
  async loadAll() {
    const names = await this.fs.readdir(this.questsDir);
    /** @type {Quest[]} */
    const quests = [];
    for (const name of names) {
      if (!name.endsWith(".md")) {
        continue;
      }
      const raw = await this.fs.readFile(path.join(this.questsDir, name), "utf8");
      try {
        quests.push({ ...parseQuest(raw), filename: name });
      } catch (err) {
        if (err instanceof QuestlogError && err.code === "INVALID_FILE") {
          process.stderr.write(`questlog: skipping invalid quest file ${name}\n`);
          continue;
        }
        throw err;
      }
    }
    return quests.sort((a, b) => Number(a.id) - Number(b.id));
  }

  /** @returns {Promise<number>} */
  async nextAvailableId() {
    const [names, quests] = await Promise.all([
      this.fs.readdir(this.questsDir),
      this.loadAll(),
    ]);
    return nextId(quests, names);
  }

  /**
   * @param {string} id
   * @returns {Promise<Quest | undefined>}
   */
  async findById(id) {
    const wanted = String(id).trim();
    const quests = await this.loadAll();
    return quests.find((quest) => quest.id === wanted);
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withLock(fn) {
    const lockPath = path.join(this.rootDir, LOCK_FILENAME);
    const deadline = Date.now() + this.lockTimeoutMs;
    const token = randomBytes(12).toString("hex");
    const lockPayload = `${process.pid}\n${Date.now()}\n${token}\n`;

    while (true) {
      let handle;
      try {
        handle = await this.fs.open(lockPath, "wx");
      } catch (err) {
        if (!isErrorCode(err, "EEXIST")) {
          throw err;
        }
        let reclaimed = false;
        try {
          const info = await this.fs.stat(lockPath);
          const raw = await this.fs.readFile(lockPath, "utf8");
          if (isStaleLock(raw, info.mtimeMs, this.staleLockMs)) {
            const stalePath = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
            try {
              await this.fs.rename(lockPath, stalePath);
              await this.fs.unlink(stalePath).catch(() => {});
              reclaimed = true;
            } catch (reclaimErr) {
              if (isErrorCode(reclaimErr, "ENOENT")) {
                reclaimed = true;
              } else {
                try {
                  await this.fs.unlink(lockPath);
                  reclaimed = true;
                } catch (unlinkErr) {
                  if (isErrorCode(unlinkErr, "ENOENT")) {
                    reclaimed = true;
                  }
                }
              }
            }
          }
        } catch (statErr) {
          if (isErrorCode(statErr, "ENOENT")) {
            reclaimed = true;
          }
        }
        if (Date.now() >= deadline) {
          throw new QuestlogError(
            `Timed out waiting for questlog lock at ${lockPath}.`,
            "LOCK_TIMEOUT",
          );
        }
        if (reclaimed) {
          continue;
        }
        await sleep(
          LOCK_RETRY_BASE_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS),
        );
        continue;
      }

      try {
        await handle.writeFile(lockPayload, "utf8");
      } catch (err) {
        await handle.close().catch(() => {});
        await this.fs.unlink(lockPath).catch(() => {});
        throw err;
      }
      try {
        await handle.close();
      } catch (err) {
        await this.fs.unlink(lockPath).catch(() => {});
        throw err;
      }
      break;
    }

    try {
      return await fn();
    } finally {
      await this.releaseLock(lockPath, lockPayload);
    }
  }

  /**
   * Release `.lock` only if it still contains this holder's payload.
   * @param {string} lockPath
   * @param {string} expectedPayload
   */
  async releaseLock(lockPath, expectedPayload) {
    let delay = 5;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const current = await this.fs.readFile(lockPath, "utf8");
        if (current !== expectedPayload) {
          return;
        }
        await this.fs.unlink(lockPath);
        return;
      } catch (err) {
        if (isErrorCode(err, "ENOENT")) {
          return;
        }
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String(/** @type {{ code?: unknown }} */ (err).code)
            : "";
        if (!RETRYABLE_FS_CODES.has(code)) {
          return;
        }
        await sleep(delay);
        delay = Math.min(40, delay * 2);
      }
    }
  }

  /**
   * @param {string} tmpTarget
   * @param {string} target
   * @param {string} content
   */
  async replaceFile(tmpTarget, target, content) {
    let delay = 10;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.fs.rename(tmpTarget, target);
        return;
      } catch (err) {
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String(/** @type {{ code?: unknown }} */ (err).code)
            : "";
        if (!RETRYABLE_FS_CODES.has(code)) {
          throw err;
        }
        if (attempt < MAX_RENAME_RETRIES) {
          await sleep(delay);
          delay = Math.min(100, delay * 2);
          continue;
        }
        // On Windows, rename cannot replace a file held open without delete sharing;
        // fall back to in-place overwrite after retries are exhausted.
        await this.fs.writeFile(target, content, "utf8");
        await this.fs.unlink(tmpTarget).catch(() => {});
        return;
      }
    }
  }

  /**
   * @param {string} filename
   * @param {Quest} quest
   * @param {{ exclusive?: boolean }} [options]
   */
  async writeQuest(filename, quest, options = {}) {
    const safeName = path.basename(filename);
    const questsRoot = path.resolve(this.questsDir);
    const target = path.resolve(questsRoot, safeName);
    if (path.dirname(target) !== questsRoot) {
      throw new QuestlogError(
        `Refusing to write outside the quests directory: ${filename}`,
        "INVALID_FILENAME",
      );
    }

    const content = serializeQuest(quest);
    if (options.exclusive) {
      await this.fs.writeFile(target, content, { encoding: "utf8", flag: "wx" });
      return;
    }

    const tmpName = `.${safeName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const tmpTarget = path.join(questsRoot, tmpName);
    let replaced = false;
    try {
      const handle = await this.fs.open(tmpTarget, "wx");
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.replaceFile(tmpTarget, target, content);
      replaced = true;
    } finally {
      if (!replaced) {
        await this.fs.unlink(tmpTarget).catch(() => {});
      }
    }
  }
}

/**
 * @param {string} cwd
 * @param {string | undefined} dirFlag
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveStoreDir(cwd, dirFlag, env = process.env) {
  if (dirFlag) {
    return path.resolve(cwd, dirFlag);
  }
  if (env.QUESTLOG_DIR) {
    return path.resolve(cwd, env.QUESTLOG_DIR);
  }
  return path.join(cwd, DEFAULT_DIRNAME);
}

/**
 * Collapse newlines/CRs in quest titles so single-line `# Title` headings always round-trip cleanly.
 * @param {string} title
 */
function normalizeTitle(title) {
  return String(title ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize line endings in quest notes.
 * @param {string | undefined} notes
 */
function normalizeNotes(notes) {
  return String(notes ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
}

/**
 * @param {string} raw
 * @returns {Quest}
 */
export function parseQuest(raw) {
  const cleaned = raw.replace(/^\uFEFF/, "");
  const match = cleaned.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    throw new QuestlogError("Quest file is missing frontmatter.", "INVALID_FILE");
  }

  /** @type {Record<string, string>} */
  const meta = {};
  /** @type {Record<string, string>} */
  const extraMeta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index === -1) {
      continue;
    }
    const key = line.slice(0, index).trim();
    if (!key) {
      continue;
    }
    const value = line.slice(index + 1).trim();
    meta[key] = value;
    if (!STANDARD_META_KEYS.has(key)) {
      extraMeta[key] = value;
    }
  }

  const id = (meta.id ?? "").trim();
  if (!id) {
    throw new QuestlogError("Quest file is missing a valid id.", "INVALID_FILE");
  }

  const body = match[2].replace(/\r\n?/g, "\n").trim();
  const titleMatch = body.match(/^#\s+([^\n]+)$/m);
  const title = titleMatch ? normalizeTitle(titleMatch[1]) : "";
  const notes = titleMatch
    ? body
        .replace(/^#\s+[^\n]+(?:\n|$)/m, "")
        .trim()
    : body;

  const status = meta.status === "completed" ? "completed" : "open";
  const completed = meta.completed && meta.completed !== "null" ? meta.completed : null;

  /** @type {Quest} */
  const quest = {
    id,
    status,
    created: meta.created ?? "",
    completed,
    title,
    notes,
  };
  if (Object.keys(extraMeta).length > 0) {
    quest.extraMeta = extraMeta;
  }
  return quest;
}

/** @param {Quest} quest */
export function serializeQuest(quest) {
  const safeTitle = normalizeTitle(quest.title);
  const safeNotes = normalizeNotes(quest.notes);
  const notesBlock = safeNotes ? `\n${safeNotes}\n` : "\n";
  const extraLines = [];
  if (quest.extraMeta && typeof quest.extraMeta === "object") {
    for (const [rawKey, rawValue] of Object.entries(quest.extraMeta)) {
      const key = String(rawKey).replace(/[\r\n:]+/g, "").trim();
      if (!key || STANDARD_META_KEYS.has(key)) {
        continue;
      }
      const value = String(rawValue ?? "").replace(/[\r\n]+/g, " ").trim();
      extraLines.push(`${key}: ${value}`);
    }
  }
  const frontmatterLines = [
    `id: ${quest.id}`,
    `status: ${quest.status}`,
    `created: ${quest.created}`,
    `completed: ${quest.completed ?? ""}`,
    ...extraLines,
  ];
  return `---
${frontmatterLines.join("\n")}
---

# ${safeTitle}
${notesBlock}`;
}

/**
 * @param {Quest[]} quests
 * @param {string[]} [filenames]
 */
function nextId(quests, filenames = []) {
  let max = 0;
  for (const quest of quests) {
    const n = Number(quest.id);
    if (Number.isSafeInteger(n) && n > max) {
      max = n;
    }
  }
  for (const name of filenames) {
    if (name.startsWith(".") || !name.endsWith(".md")) {
      continue;
    }
    const match = name.match(/^(\d+)(?:-|\.md$)/);
    if (!match) {
      continue;
    }
    const n = Number(match[1]);
    if (Number.isSafeInteger(n) && n > max) {
      max = n;
    }
  }
  return max + 1;
}

/**
 * @param {unknown} err
 * @param {string} code
 */
function isErrorCode(err, code) {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    /** @type {{ code?: unknown }} */ (err).code === code
  );
}

/** @param {number} pid */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isErrorCode(err, "EPERM");
  }
}

/**
 * @param {string} raw
 * @param {number} mtimeMs
 * @param {number} staleLockMs
 */
function isStaleLock(raw, mtimeMs, staleLockMs) {
  const age = Date.now() - mtimeMs;
  const lines = raw.split(/\r?\n/);
  const pid = Number(lines[0]);
  const hasPid =
    Number.isInteger(pid) && pid > 0 && (lines.length >= 2 || age > 500);
  if (hasPid) {
    return !isPidAlive(pid);
  }
  return age > staleLockMs;
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {string} title */
export function slugify(title) {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "quest";
}
