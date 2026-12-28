import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a missing file without an error, and the types of `original-fs`.
import * as NodeFS from "node:fs";

const errorTag = (code: unknown): PlatformError.SystemErrorTag => {
  switch (code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    case "EEXIST":
      return "AlreadyExists";
    case "EISDIR":
    case "ENOTDIR":
    case "ELOOP":
      return "BadResource";
    case "EBUSY":
      return "Busy";
    case "ENOTEMPTY":
      return "DirectoryNotEmpty";
    default:
      return "Unknown";
  }
};

/**
 * Node's file system, except that `exists` answers a missing file without building a PlatformError,
 * `realPath` on Linux is one system call instead of an `lstat` for every folder in the path (macOS
 * would answer with the letter case on disk), and recursive deletes under Electron use `original-fs`: its `node:fs` treats `.asar` files as
 * folders and never unlinks them, so deleting a folder holding one fails with ENOTEMPTY.
 */
export const layer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const originalFs = process.getBuiltinModule("original-fs") as typeof NodeFS | undefined;
    const exists: FileSystem.FileSystem["exists"] = (path) =>
      // Node throws at once on a path holding a NUL, which Effect's reports as an error.
      path.includes("\0")
        ? fileSystem.exists(path)
        : Effect.callback((resume) => {
            NodeFS.access(path, (error) => {
              if (error === null) resume(Effect.succeed(true));
              else if (error.code === "ENOENT") resume(Effect.succeed(false));
              else resume(fileSystem.exists(path));
            });
          });
    const realPath: FileSystem.FileSystem["realPath"] = (path) =>
      platform !== "linux" || path.includes("\0")
        ? fileSystem.realPath(path)
        : Effect.callback((resume) => {
            NodeFS.realpath.native(path, (error, resolved) => {
              // Asked again only to report the failure as Effect's file system does.
              resume(error === null ? Effect.succeed(resolved) : fileSystem.realPath(path));
            });
          });
    if (originalFs === undefined) {
      return FileSystem.FileSystem.of({ ...fileSystem, exists, realPath });
    }
    const unpatched = FileSystem.make({
      ...fileSystem,
      remove: (path, options) =>
        options?.recursive
          ? Effect.tryPromise({
              try: () =>
                originalFs.promises.rm(path, { recursive: true, force: options.force ?? false }),
              catch: (cause) =>
                PlatformError.systemError({
                  _tag: errorTag(
                    cause instanceof Error && "code" in cause ? cause.code : undefined,
                  ),
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: path,
                  cause,
                }),
            })
          : fileSystem.remove(path, options),
    });
    return FileSystem.FileSystem.of({ ...unpatched, exists });
  }),
);
