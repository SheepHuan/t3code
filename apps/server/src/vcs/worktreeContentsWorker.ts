// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
const unpatchedFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

/** Restores owner permissions without following symlinks so read-only caches (e.g. 0500) can be removed. */
export async function makeTreeWritable(
  fs: Pick<typeof NodeFS.promises, "lstat" | "chmod" | "readdir">,
  targetPath: string,
): Promise<void> {
  let stats: Awaited<ReturnType<typeof NodeFS.promises.lstat>>;
  try {
    stats = await fs.lstat(targetPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    if ((stats.mode & 0o700) !== 0o700) {
      await fs.chmod(targetPath, (stats.mode & 0o7777) | 0o700).catch(() => {});
    }
    let children: string[];
    try {
      children = await fs.readdir(targetPath);
    } catch {
      return;
    }
    for (const child of children) {
      await makeTreeWritable(fs, NodePath.join(targetPath, child));
    }
    return;
  }
  if (stats.isFile() && (stats.mode & 0o200) === 0) {
    await fs.chmod(targetPath, (stats.mode & 0o7777) | 0o200).catch(() => {});
  }
}

function makeTreeWritableSync(fs: typeof NodeFS, targetPath: string): void {
  let stats: NodeFS.Stats;
  try {
    stats = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    if ((stats.mode & 0o700) !== 0o700) {
      try {
        fs.chmodSync(targetPath, (stats.mode & 0o7777) | 0o700);
      } catch {}
    }
    let children: string[];
    try {
      children = fs.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const child of children) {
      makeTreeWritableSync(fs, NodePath.join(targetPath, child));
    }
    return;
  }
  if (stats.isFile() && (stats.mode & 0o200) === 0) {
    try {
      fs.chmodSync(targetPath, (stats.mode & 0o7777) | 0o200);
    } catch {}
  }
}

function prepareTreeRemovableSync(
  fs: Pick<typeof NodeFS, "accessSync" | "lstatSync" | "chmodSync" | "readdirSync" | "constants">,
  targetPath: string,
  makeWritable: boolean,
): () => void {
  fs.accessSync(NodePath.dirname(targetPath), fs.constants.W_OK | fs.constants.X_OK);
  const rootStats = fs.lstatSync(targetPath);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return () => {};
  const chmodded: Array<readonly [string, number]> = [];
  const recordedDirs = new Set<string>();
  const restore = () => {
    for (let index = chmodded.length - 1; index >= 0; index -= 1) {
      const [dir, mode] = chmodded[index]!;
      try {
        fs.chmodSync(dir, mode);
      } catch {}
    }
  };
  const ensureWritable = (dir: string, modeBits: number) => {
    try {
      fs.accessSync(dir, modeBits);
    } catch (error) {
      if (!makeWritable) throw error;
      const stats = fs.lstatSync(dir);
      if (!stats.isSymbolicLink() && stats.isDirectory()) {
        const originalMode = stats.mode & 0o7777;
        try {
          fs.chmodSync(dir, originalMode | 0o700);
          if (!recordedDirs.has(dir)) {
            recordedDirs.add(dir);
            chmodded.push([dir, originalMode]);
          }
        } catch {}
      }
      fs.accessSync(dir, modeBits);
    }
  };
  const stack = [targetPath];
  try {
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: NodeFS.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (!makeWritable) throw error;
        ensureWritable(dir, fs.constants.R_OK | fs.constants.X_OK);
        entries = fs.readdirSync(dir, { withFileTypes: true });
      }
      if (entries.length > 0 || dir === targetPath) {
        ensureWritable(dir, fs.constants.W_OK | fs.constants.X_OK);
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          stack.push(NodePath.join(dir, entry.name));
        }
      }
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

// A bind mount has the folder's own device number, and deleting would empty the folder it shows.
function refuseMountPoints(fs: typeof NodeFS, targetPath: string) {
  const mounts = "/proc/self/mountinfo";
  if (!fs.existsSync(mounts)) {
    // Only Linux lists its mounts. Elsewhere the device number shows a mounted volume.
    if (fs.lstatSync(targetPath).dev !== fs.lstatSync(NodePath.dirname(targetPath)).dev)
      throw new Error(`'${targetPath}' is on another filesystem`);
    return;
  }
  const real = fs.realpathSync(targetPath);
  const root = `${real}/`;
  for (const line of fs.readFileSync(mounts, "utf8").split("\n")) {
    const mountPoint = line
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (mountPoint === real || mountPoint?.startsWith(root))
      throw new Error(`'${mountPoint}' is a mount point`);
  }
}

// Setting the mode a path already has fails for an immutable or append-only one and for another
// user's, such as a sticky folder. Folder access does not show that these cannot be deleted.
function refuseProtected(fs: typeof NodeFS, path: string, dev: number) {
  const stat = fs.lstatSync(path);
  if (stat.dev !== dev) throw new Error(`'${path}' is on another filesystem`);
  fs.chmodSync(path, stat.mode);
}

/**
 * Removes a worktree's folder, or leaves it as it was. On POSIX, once directories are confirmed
 * removable, one atomic directory rename detaches the whole tree in O(1) instead of moving every
 * file inside `node_modules` one by one; Windows moves files into a sibling folder so any
 * mid-flight failure can move them back.
 */
function removeAside(fs: typeof NodeFS, aside: string) {
  try {
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    makeTreeWritableSync(fs, aside);
    fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function removeWorktreeContents(
  worktreePath: string,
  options?: {
    readonly makeWritable?: boolean;
    readonly fs?: typeof NodeFS;
    readonly mark?: string;
    readonly serverPid?: number;
  },
) {
  const fs = options?.fs ?? unpatchedFs();
  const mark = options?.mark;
  const serverPid = options?.serverPid;
  // A crashed server does not take this process with it, and its successor may already be undoing
  // the move. Leave the rest to that.
  const stopWithServer = () => {
    if (serverPid === undefined || !Number.isFinite(serverPid)) return;
    try {
      process.kill(serverPid, 0);
    } catch {
      process.exit(1);
    }
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const prefix = `${worktreePath}.removing-`;
  if (NodePath.sep === "/") {
    const restore = prepareTreeRemovableSync(fs, worktreePath, Boolean(options?.makeWritable));
    let aside: string | undefined;
    let movedTo: string | undefined;
    try {
      stopWithServer();
      try {
        aside = fs.mkdtempSync(prefix);
        movedTo = NodePath.join(aside, "tree");
        fs.renameSync(worktreePath, movedTo);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
        if (aside !== undefined) {
          try {
            fs.rmdirSync(aside);
          } catch {}
          aside = undefined;
        }
        // A full disk has no room for a new folder, so rename the tree directly beside itself.
        const directAside = `${prefix}${process.getBuiltinModule("node:crypto").randomUUID()}`;
        stopWithServer();
        fs.renameSync(worktreePath, directAside);
        aside = directAside;
      }
    } catch (cause) {
      if (aside !== undefined) {
        try {
          fs.rmdirSync(aside);
        } catch {}
      }
      restore();
      throw cause;
    }
    removeAside(fs, aside);
    return;
  }
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  let movingBack = false;
  let leftAside = 0;
  const moveTree = (from: string, to: string) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const leftAsideBefore = leftAside;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      stopWithServer();
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      const existing = movingBack ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
      // Only a real directory is entered: a link in its place can lead outside the worktree.
      if (existing && !(entry.isDirectory() && existing.isDirectory())) leftAside++;
      else if (entry.isDirectory()) moveTree(source, target);
      else {
        fs.renameSync(source, target);
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    if (leftAside === leftAsideBefore) fs.rmdirSync(from);
  };
  // A full disk has no room for new folders, but renaming what is left as one piece needs none.
  // Deleting it must not stop partway, so whatever would have refused to move refuses here.
  const moveWhole = (to: string) => {
    refuseMountPoints(fs, worktreePath);
    const { dev } = fs.lstatSync(worktreePath);
    const inspect = (directory: string) => {
      refuseProtected(fs, directory, dev);
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      for (const entry of entries) {
        const source = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) inspect(source);
        else if (entry.isSymbolicLink())
          movedLinks.push(NodePath.join(to, NodePath.relative(worktreePath, source)));
        else refuseProtected(fs, source, dev);
      }
    };
    inspect(worktreePath);
    stopWithServer();
    fs.renameSync(worktreePath, to);
  };
  const asides: string[] = [];
  try {
    try {
      asides.push(fs.mkdtempSync(prefix));
      // Nothing has moved yet, so a full disk that has no room for the mark needs none.
      if (mark !== undefined) fs.writeFileSync(mark, asides[0]!, { flush: true });
      moveTree(worktreePath, asides[0]!);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
      const rest = `${prefix}${process.getBuiltinModule("node:crypto").randomUUID()}`;
      moveWhole(rest);
      asides.push(rest);
    }
  } catch (cause) {
    const aside = asides[0];
    if (aside === undefined) throw cause;
    movingBack = true;
    try {
      // First, because the mark is only found through it.
      const gitFile = NodePath.join(aside, ".git");
      const gitTarget = NodePath.join(worktreePath, ".git");
      if (fs.existsSync(gitFile) && !fs.lstatSync(gitTarget, { throwIfNoEntry: false })) {
        fs.mkdirSync(worktreePath, { recursive: true });
        fs.renameSync(gitFile, gitTarget);
      }
      moveTree(aside, worktreePath);
      if (mark !== undefined) fs.rmSync(mark, { force: true });
    } catch (restoreCause) {
      throw new AggregateError(
        [cause, restoreCause],
        `could not put back the files moved to '${aside}'`,
        { cause: restoreCause },
      );
    }
    throw cause;
  }
  // Unlink moved symlinks before rmSync so broken links inside the moved tree do not block removal.
  for (const link of movedLinks) fs.unlinkSync(link);
  for (const aside of asides) {
    removeAside(fs, aside);
    if (fs.existsSync(aside)) throw new Error(`'${aside}' is still there after deleting it`);
  }
}

/**
 * Deletes ignored folders that an install or build fills again, or leaves them all as they were.
 * Entries first move into a folder inside theirs, so a file in use on Windows loses nothing and
 * the next cleanup finds a delete that was cut short. On a full disk, what cannot move is deleted
 * where it is, after stricter checks.
 */
export function removeRebuildableFolders(folders: ReadonlyArray<string>) {
  const fs = unpatchedFs();
  const asides: string[] = [];
  const plans: Array<{
    readonly folder: string;
    /** What the next cleanup recognizes a cut-short delete by, so it goes last. */
    readonly aside: string | undefined;
    /** Set when the disk was full: all the folder's names, and those that did not move. */
    readonly full?: { readonly names: ReadonlyArray<string>; readonly rest: ReadonlyArray<string> };
  }> = [];
  const moved: Array<{ readonly from: string; readonly to: string }> = [];
  const links: string[] = [];
  // What marks a folder as deletable stays in place until everything else is gone.
  const tags = new Map<string, number>();
  const isTag = (path: string) => {
    const stat = fs.lstatSync(path);
    if (NodePath.basename(path) !== "CACHEDIR.TAG" || !stat.isFile()) return false;
    tags.set(path, stat.mtimeMs);
    return true;
  };
  const move = (from: string, to: string) => {
    fs.renameSync(from, to);
    moved.push({ from, to });
  };
  const refuseRepository = (directory: string, names: ReadonlySet<string>) => {
    if (names.has(".git") || ["head", "objects", "refs"].every((name) => names.has(name)))
      throw new Error(`'${directory}' is a Git repository`);
  };
  // `dev` is set for what is deleted in place: that must not stop partway, so whatever would
  // refuse to be deleted refuses here.
  const inspect = (
    directory: string,
    dev?: number,
    entries = fs.readdirSync(directory, { withFileTypes: true }),
  ) => {
    refuseRepository(directory, new Set(entries.map((entry) => entry.name.toLowerCase())));
    if (dev !== undefined) {
      refuseProtected(fs, directory, dev);
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
    }
    for (const entry of entries) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(target);
      else if (entry.isDirectory()) inspect(target, dev);
      else if (dev !== undefined) refuseProtected(fs, target, dev);
    }
  };
  try {
    for (const folder of folders) {
      // A folder swapped for a link since it was measured leads somewhere else.
      if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder)
        throw new Error(`'${folder}' is not a folder in this worktree`);
      const names = fs.readdirSync(folder);
      let aside: string | undefined;
      let staged = 0;
      try {
        aside = fs.mkdtempSync(NodePath.join(folder, ".removing-"));
        asides.push(aside);
        for (const name of names) {
          const from = NodePath.join(folder, name);
          if (!isTag(from)) move(from, NodePath.join(aside, name));
          staged++;
        }
        plans.push({ folder, aside });
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
        // Sorted, so records of a finished install, such as `.package-lock.json`, go first.
        const rest = names
          .slice(staged)
          .filter((name) => !isTag(NodePath.join(folder, name)))
          .sort();
        // Renaming one entry needs no new folder. The rest stay: in a large folder, renaming them
        // all can run out of space too.
        if (aside === undefined && rest.length > 0) {
          const suffix = process.getBuiltinModule("node:crypto").randomBytes(3).toString("hex");
          const marker = NodePath.join(folder, `.removing-${suffix}`);
          try {
            move(NodePath.join(folder, rest[0]!), marker);
            rest.shift();
            aside = marker;
          } catch (markerCause) {
            // Freeing the disk matters more than marking the folder.
            if ((markerCause as NodeJS.ErrnoException).code !== "ENOSPC") throw markerCause;
          }
        }
        plans.push({ folder, aside, full: { names, rest } });
      }
    }
    // The last look before anything is deleted: a clone made since the folders were measured.
    for (const { folder, aside, full } of plans) {
      if (full === undefined) {
        inspect(aside!);
        continue;
      }
      refuseMountPoints(fs, folder);
      refuseRepository(folder, new Set(full.names.map((name) => name.toLowerCase())));
      fs.accessSync(NodePath.dirname(folder), fs.constants.W_OK | fs.constants.X_OK);
      const deleted = new Set([...full.rest, "CACHEDIR.TAG"]);
      if (aside !== undefined) deleted.add(NodePath.basename(aside));
      inspect(
        folder,
        fs.lstatSync(folder).dev,
        fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => deleted.has(entry.name)),
      );
    }
  } catch (cause) {
    // Something may have written the same name again. That one is newer, so the old one stays aside.
    for (const { from, to } of moved.toReversed())
      if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) fs.renameSync(to, from);
    for (const aside of asides) if (fs.readdirSync(aside).length === 0) fs.rmdirSync(aside);
    throw cause;
  }
  // Unlink moved symlinks before rmSync so broken links inside the moved tree do not block removal.
  for (const link of links) fs.unlinkSync(link);
  for (const { folder, aside, full } of plans) {
    const targets = (full?.rest ?? []).map((name) => NodePath.join(folder, name));
    if (aside !== undefined) targets.push(aside);
    for (const target of targets) {
      removeAside(fs, target);
      if (fs.existsSync(target)) throw new Error(`'${target}' is still there after deleting it`);
    }
    // Anything written since the move is not what was measured, so it stays with its folder.
    const rest = fs.readdirSync(folder).map((name) => NodePath.join(folder, name));
    if (
      !rest.every(
        (entry) => tags.get(entry) === fs.lstatSync(entry, { throwIfNoEntry: false })?.mtimeMs,
      )
    )
      continue;
    for (const entry of rest) fs.rmSync(entry, { force: true });
    try {
      fs.rmdirSync(folder);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
    }
  }
}
