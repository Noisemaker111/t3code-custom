// oxlint-disable effecttsgo/node-builtin-import -- streams byte ranges of files through Node's own HTTP server.
/**
 * Files a project needs that may not go on GitHub, such as a game's own art. They stay in
 * `~/private-files/<owner>/<name>` on this server, in small letters. A box that may read that repository
 * reads them through the gateway at `/files/<owner>/<name>/`, a range at a time, and can change nothing.
 */
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import type { BoxRepositories } from "./BoxGitHub.ts";

const REQUEST = /^\/files\/([a-z0-9_.-]+\/[a-z0-9_.-]+)(\/.*)$/;

/** The bytes a Range header asks for; null when the file has none of them. */
function rangeOf(header: string | undefined, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (match === null || (match[1] === "" && match[2] === "")) {
    return { start: 0, end: size - 1, part: false };
  }
  const start = match[1] === "" ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = match[1] === "" || match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start > end ? null : { start, end, part: true };
}

export async function serveBoxFile(
  home: string,
  allowed: BoxRepositories | undefined,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): Promise<void> {
  const refuse = (status: number, text: string) => {
    response.writeHead(status, { "content-type": "text/plain" });
    response.end(`T3 box gateway: ${text}\n`);
  };
  if (request.method !== "GET" && request.method !== "HEAD") return refuse(405, "read only");
  const match = REQUEST.exec((request.url ?? "").split("?")[0]!);
  if (match === null) return refuse(404, "ask for /files/<owner>/<name>/, in small letters");
  const repository = match[1]!;
  if (!allowed?.own.has(repository) && !allowed?.read.has(repository)) {
    return refuse(403, `this thread's box may not read the files of ${repository}`);
  }
  const missing = () => refuse(404, `${repository} has no such file`);
  let file: string;
  let stat: NodeFS.Stats;
  try {
    const root = await NodeFS.promises.realpath(NodePath.join(home, "private-files", repository));
    // A link out of the folder leads nowhere, and neither do dots.
    file = await NodeFS.promises.realpath(NodePath.join(root, decodeURIComponent(match[2]!)));
    if (file !== root && !file.startsWith(root + NodePath.sep)) return missing();
    stat = await NodeFS.promises.stat(file);
  } catch {
    return missing();
  }
  if (stat.isDirectory()) {
    const entries = await NodeFS.promises.readdir(file, { withFileTypes: true });
    const names = entries.map(
      (entry) => encodeURIComponent(entry.name) + (entry.isDirectory() ? "/" : ""),
    );
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(names.map((name) => `<a href="${name}">${name}</a>\n`).join(""));
    return;
  }
  const range = rangeOf(request.headers.range, stat.size);
  if (range === null) {
    response.setHeader("content-range", `bytes */${stat.size}`);
    return refuse(416, "the file ends before that");
  }
  const { start, end, part } = range;
  response.writeHead(part ? 206 : 200, {
    "accept-ranges": "bytes",
    "content-length": end - start + 1,
    "content-type": "application/octet-stream",
    "last-modified": stat.mtime.toUTCString(),
    ...(part ? { "content-range": `bytes ${start}-${end}/${stat.size}` } : {}),
  });
  if (request.method === "HEAD" || stat.size === 0) {
    response.end();
    return;
  }
  const stream = NodeFS.createReadStream(file, { start, end });
  stream.on("error", () => response.destroy());
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}
