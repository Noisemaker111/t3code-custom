import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "./nodeSqliteClient.ts";

const withDatabase = (t, use) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const filename = NodePath.join(dir, "db.sqlite");
  const outside = new NodeSqlite.DatabaseSync(filename);
  t.after(() => outside.close());
  outside.exec("PRAGMA journal_mode = WAL; CREATE TABLE item (id INTEGER PRIMARY KEY)");
  const posts = t.mock.method(NodeWorkerThreads.Worker.prototype, "postMessage");
  const sent = () => posts.mock.calls.filter(({ arguments: [message] }) => message?.id >= 0).length;
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const trips = Effect.fnUntraced(function* (effect) {
      const before = sent();
      const exit = yield* Effect.exit(effect);
      return { exit: exit._tag, trips: sent() - before };
    });
    const ids = () =>
      outside
        .prepare("SELECT id FROM item ORDER BY id")
        .all()
        .map(({ id }) => id);
    return yield* use({ sql, outside, trips, ids });
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename, writerWorker: true, readerWorker: true })),
    Effect.runPromise,
  );
};

NodeTest.test("a transaction begins with its first statement, in one trip", (t) =>
  withDatabase(
    t,
    Effect.fnUntraced(function* ({ sql, trips, ids }) {
      const add = (id) => sql`INSERT INTO item (id) VALUES (${id})`;
      const boom = Effect.fail("boom");
      NodeAssert.deepEqual(yield* trips(sql.withTransaction(Effect.andThen(add(1), add(2)))), {
        exit: "Success",
        trips: 3,
      });
      NodeAssert.deepEqual(ids(), [1, 2]);
      NodeAssert.deepEqual(yield* trips(sql.withTransaction(Effect.andThen(add(3), boom))), {
        exit: "Failure",
        trips: 2,
      });
      for (const [effect, exit] of [
        [Effect.void, "Success"],
        [boom, "Failure"],
      ]) {
        NodeAssert.deepEqual(yield* trips(sql.withTransaction(effect)), { exit, trips: 0 });
      }
      NodeAssert.equal((yield* trips(sql.withTransaction(add(1)))).exit, "Failure");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* Effect.exit(sql.withTransaction(boom));
          yield* Effect.exit(sql.withTransaction(Effect.andThen(add(4), boom)));
          yield* sql.withTransaction(add(5));
        }),
      );
      NodeAssert.deepEqual(ids(), [1, 2, 5]);
    }),
  ),
);

NodeTest.test("a transaction that cannot begin fails, and the next one works", (t) =>
  withDatabase(
    t,
    Effect.fnUntraced(function* ({ sql, outside, trips, ids }) {
      yield* sql`PRAGMA busy_timeout = 20`;
      const add = (id) => sql`INSERT INTO item (id) VALUES (${id})`;
      outside.exec("BEGIN IMMEDIATE");
      NodeAssert.equal((yield* trips(sql.withTransaction(add(1)))).exit, "Failure");
      NodeAssert.equal(
        (yield* trips(sql.withTransaction(sql.withTransaction(add(1))))).exit,
        "Failure",
      );
      outside.exec("ROLLBACK");
      NodeAssert.equal((yield* trips(sql.withTransaction(add(2)))).exit, "Success");
      NodeAssert.deepEqual(ids(), [2]);
    }),
  ),
);

NodeTest.test("a read transaction sees one state of the database", (t) =>
  withDatabase(
    t,
    Effect.fnUntraced(function* ({ sql, outside, trips }) {
      const count = sql`SELECT COUNT(*) AS n FROM item`.pipe(Effect.map(([row]) => row.n));
      const read = NodeSqliteClient.readOnly(
        sql.withTransaction(
          Effect.gen(function* () {
            const before = yield* count;
            outside.exec("INSERT INTO item DEFAULT VALUES");
            NodeAssert.equal(yield* count, before);
          }),
        ),
      );
      NodeAssert.deepEqual(yield* trips(read), { exit: "Success", trips: 3 });
      NodeAssert.equal(yield* NodeSqliteClient.readOnly(count), 1);
    }),
  ),
);
