// @effect-diagnostics nodeBuiltinImport:off - Walks project folders with lstat and O_NOFOLLOW, which Effect's FileSystem does not expose.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProjectService } from "../project/ProjectService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";

class RoomFileError extends Schema.TaggedError<RoomFileError>()("RoomFileError", {
  message: Schema.String,
}) {}
const isRoomFileError = Schema.is(RoomFileError);

const limit = 256 * 1024;
const validPart = (part: string) =>
  part &&
  part !== "." &&
  part !== ".." &&
  part.toLowerCase() !== ".git" &&
  !(part !== ".env.example" && /^\.env(?:\.|$)/i.test(part)) &&
  !/(?:\.pem$|\.key$|^id_rsa$|^id_ed25519$)/i.test(part) &&
  !/[\\:\u0000-\u001f]/.test(part);

async function resolveEntry(root: string, relative: string, allowMissing = false) {
  const parts = relative ? relative.split("/") : [];
  if (!parts.every(validPart)) throw new RoomFileError({ message: "Invalid project NodePath." });
  let filename = root;
  let info = await NodeFSP.lstat(root);
  for (const part of parts) {
    if (!info.isDirectory()) throw new RoomFileError({ message: "Project path is unavailable." });
    filename = NodePath.join(filename, part);
    try {
      info = await NodeFSP.lstat(filename);
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
        return { filename: NodePath.join(root, ...parts), info: null };
      }
      throw error;
    }
    if (!info.isDirectory() && !info.isFile())
      throw new RoomFileError({ message: "Unsupported project NodePath." });
  }
  if ((await NodeFSP.realpath(filename)) !== filename)
    throw new RoomFileError({ message: "Unsupported project NodePath." });
  return { filename, info };
}

const disk = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      isRoomFileError(error)
        ? error
        : new RoomFileError({ message: "Project path is unavailable." }),
  });

export const makeRoomsFiles = Effect.gen(function* () {
  const projects = yield* ProjectService;
  const git = yield* GitVcsDriver;
  const roots = Effect.fn("RoomsFiles.roots")(function* (projectId: string) {
    const { projects: snapshot } = yield* projects.snapshot;
    const project = snapshot.find((entry) => entry.id === projectId && entry.deletedAt === null);
    if (!project) return yield* new RoomFileError({ message: "Room project is unavailable." });
    const folders = [
      { path: project.workspaceRoot, name: project.title },
      ...(project.trackedFolders ?? []),
    ];
    return folders.map((folder) => ({
      name: folder.name,
      key: NodeCrypto.createHash("sha256")
        .update(projectId)
        .update("\0")
        .update(folder.path)
        .digest("hex"),
      path: folder.path,
    }));
  });

  const browse = Effect.fn("RoomsFiles.browse")(function* (
    projectId: string,
    action: "roots" | "list" | "read" | "git",
    query: URLSearchParams,
  ) {
    const available = yield* roots(projectId);
    if (action === "roots") return available.map(({ key, name }) => ({ key, name }));
    const selected = available.find(({ key }) => key === query.get("root"));
    if (!selected) return yield* new RoomFileError({ message: "Unknown project root." });
    const root = yield* disk(async () => {
      // The project folder may be reached through a symlink (macOS temp folders, a linked
      // drive). Everything below works from its real path; links inside it stay rejected.
      const physical = await NodeFSP.realpath(selected.path);
      if (physical.split(NodePath.sep).some((part) => part.toLowerCase() === ".git")) {
        throw new RoomFileError({ message: "Unsupported project root." });
      }
      return physical;
    });
    const relative = query.get("path") ?? "";
    const entry = yield* disk(() => resolveEntry(root, relative, action === "git"));

    if (action === "list") {
      const cursor = Number(query.get("cursor") ?? "0");
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !entry.info?.isDirectory()) {
        return yield* new RoomFileError({ message: "Invalid directory or cursor." });
      }
      return yield* disk(async () => {
        const children = (await NodeFSP.readdir(entry.filename, { withFileTypes: true }))
          .filter((child) => validPart(child.name) && (child.isFile() || child.isDirectory()))
          .sort(
            (a, b) =>
              Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
          );
        return {
          entries: children.slice(cursor, cursor + 100).map((child) => ({
            name: child.name,
            path: relative ? `${relative}/${child.name}` : child.name,
            kind: child.isDirectory() ? ("directory" as const) : ("file" as const),
          })),
          nextCursor: children.length > cursor + 100 ? cursor + 100 : null,
        };
      });
    }

    if (action === "read") {
      if (!entry.info?.isFile())
        return yield* new RoomFileError({ message: "Choose a text file." });
      return yield* disk(async () => {
        const file = await NodeFSP.open(
          entry.filename,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
        );
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.ino !== entry.info?.ino || stat.dev !== entry.info.dev) {
            throw new RoomFileError({ message: "Project file changed. Try again." });
          }
          const buffer = Buffer.alloc(limit + 1);
          const { bytesRead } = await file.read(buffer);
          const truncated = bytesRead > limit;
          const bytes = buffer.subarray(0, Math.min(bytesRead, limit));
          if (bytes.includes(0)) throw new RoomFileError({ message: "Choose a UTF-8 text file." });
          try {
            return {
              text: new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated }),
              truncated,
            };
          } catch {
            throw new RoomFileError({ message: "Choose a UTF-8 text file." });
          }
        } finally {
          await file.close();
        }
      });
    }

    const execute = (cwd: string, args: string[], maxOutputBytes = limit) =>
      git.execute({
        operation: "room-files",
        cwd,
        args: ["--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
        env: { GIT_OPTIONAL_LOCKS: "0" },
        timeoutMs: 5000,
        maxOutputBytes,
        allowNonZeroExit: true,
      });
    const top = yield* execute(root, ["rev-parse", "--show-toplevel"]);
    const empty = { entries: [], staged: "", unstaged: "", truncated: false };
    if (top.exitCode !== 0) return empty;
    const repo = top.stdout.trimEnd();
    const subtree = NodePath.relative(repo, entry.filename);
    if (subtree.startsWith("../") || NodePath.isAbsolute(subtree)) {
      return yield* new RoomFileError({ message: "Git project is unavailable." });
    }
    const scope = subtree || ".";
    const status = yield* execute(repo, [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignore-submodules=all",
      "--",
      scope,
    ]);
    if (status.exitCode !== 0)
      return yield* new RoomFileError({ message: "Git status is unavailable." });
    const prefix = NodePath.relative(repo, root).split(NodePath.sep).filter(Boolean).join("/");
    const records = status.stdout.split("\0").slice(0, -1);
    const entries = yield* Effect.forEach(
      records,
      (record) => {
        const filename = record.slice(3);
        if (prefix && !filename.startsWith(prefix + "/")) return Effect.succeed(null);
        const itemPath = prefix ? filename.slice(prefix.length + 1) : filename;
        return disk(() => resolveEntry(root, itemPath, true)).pipe(
          Effect.map(({ info }) =>
            info?.isDirectory() ? null : { path: itemPath, status: record.slice(0, 2) },
          ),
          Effect.orElseSucceed(() => null),
        );
      },
      { concurrency: 8 },
    );
    const changed = entries.filter((item) => item !== null);
    const selectedChange = changed.find((item) => item.path === relative);
    if (!selectedChange || selectedChange.status === "??") {
      return { ...empty, entries: changed, truncated: status.stdoutTruncated };
    }

    const diff = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--ignore-submodules=all",
      "--no-relative",
    ];
    const [staged, unstaged] = yield* Effect.all(
      [execute(repo, [...diff, "--cached", "--", scope]), execute(repo, [...diff, "--", scope])],
      { concurrency: 2 },
    );
    if (staged.exitCode !== 0 || unstaged.exitCode !== 0) {
      return yield* new RoomFileError({ message: "Git diff is unavailable." });
    }
    return {
      entries: changed,
      staged: staged.stdout,
      unstaged: unstaged.stdout,
      truncated: status.stdoutTruncated || staged.stdoutTruncated || unstaged.stdoutTruncated,
    };
  });

  return { browse };
});
