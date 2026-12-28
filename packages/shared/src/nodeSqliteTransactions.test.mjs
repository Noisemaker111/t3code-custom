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
      NodeAssert.deepEqual(yield* trips(read), { exit: "Success", trips: 2 });
      NodeAssert.equal(yield* NodeSqliteClient.readOnly(count), 1);
    }),
  ),
);

NodeTest.test("writes that need no answer go with the next statement or the commit", (t) =>
  withDatabase(
    t,
    Effect.fnUntraced(function* ({ sql, trips, ids }) {
      const add = (id) => sql`INSERT INTO item (id) VALUES (${id})`;
      const held = (effect) => NodeSqliteClient.sendWithNext(sql, effect);
      const all = (...effects) => Effect.all(effects, { discard: true });
      const boom = Effect.fail("boom");
      const one = (effect) => trips(sql.withTransaction(effect));
      NodeAssert.deepEqual(yield* one(all(held(add(1)), held(sql.batch([add(2), add(3)])))), {
        exit: "Success",
        trips: 1,
      });
      NodeAssert.deepEqual(yield* one(all(add(4), held(add(5)))), { exit: "Success", trips: 2 });
      // Read back in the same transaction.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* held(add(6));
          NodeAssert.equal((yield* sql`SELECT id FROM item WHERE id = 6`).length, 1);
        }),
      );
      NodeAssert.deepEqual(ids(), [1, 2, 3, 4, 5, 6]);

      // One that fails undoes everything, and the next transaction works.
      NodeAssert.equal((yield* one(all(add(7), held(add(1))))).exit, "Failure");
      NodeAssert.equal((yield* one(held(add(1)))).exit, "Failure");
      NodeAssert.equal((yield* one(all(held(add(7)), boom))).exit, "Failure");
      NodeAssert.equal((yield* one(all(add(7), held(add(8)), boom))).exit, "Failure");
      yield* sql.withTransaction(
        all(
          add(7),
          Effect.exit(sql.withTransaction(all(held(add(8)), boom))),
          Effect.exit(sql.withTransaction(all(add(8), held(add(9)), boom))),
          held(add(10)),
        ),
      );
      NodeAssert.deepEqual(ids(), [1, 2, 3, 4, 5, 6, 7, 10]);
      // Outside a transaction there is no next statement to wait for.
      yield* held(add(11));
      NodeAssert.deepEqual(ids(), [1, 2, 3, 4, 5, 6, 7, 10, 11]);
    }),
  ),
);

NodeTest.test("a reader answers a group of queries in one trip", (t) =>
  withDatabase(
    t,
    Effect.fnUntraced(function* ({ sql, outside, trips }) {
      outside.exec("INSERT INTO item (id) VALUES (1), (2), (3)");
      const above = (id) => sql`SELECT id FROM item WHERE id > ${id} ORDER BY id`;
      const read = NodeSqliteClient.readOnly(
        sql.withTransaction(sql.batch([above(1), above(3), above(2)])),
      );
      NodeAssert.deepEqual(yield* trips(read), { exit: "Success", trips: 1 });
      NodeAssert.deepEqual(
        (yield* read).map((rows) => rows.map(({ id }) => id)),
        [[2, 3], [], [3]],
      );
      const broken = NodeSqliteClient.readOnly(
        sql.withTransaction(sql.batch([above(1), sql`INSERT INTO item (id) VALUES (9)`])),
      );
      NodeAssert.equal((yield* trips(broken)).exit, "Failure");
      NodeAssert.equal((yield* read).length, 3);
    }),
  ),
);

NodeTest.test("statements that stay prepared answer as they were written", (t) =>
  withDatabase(
    t,
    Effect.fnUntraced(function* ({ sql, outside }) {
      outside.exec(`CREATE TABLE note (id INTEGER, kind TEXT, text TEXT);
        CREATE INDEX note_open ON note (id) WHERE kind = 'open';
        INSERT INTO note VALUES (1, 'open', 'x = ?'), (2, 'done', NULL), (3, 'open', '7')`);
      const ids = (query) => Effect.map(query, (rows) => rows.map(({ id }) => id));
      const byKind = (kind) => ids(sql`SELECT id FROM note WHERE kind = ${kind} ORDER BY id`);
      for (let round = 0; round < 3; round += 1) {
        NodeAssert.deepEqual(yield* byKind("open"), [1, 3]);
        NodeAssert.deepEqual(yield* byKind("done"), [2]);
        const quoted = sql`SELECT id FROM note -- it's = ?
          WHERE text = 'x = ?' AND id = ${1}`;
        NodeAssert.deepEqual(yield* ids(quoted), [1]);
        NodeAssert.deepEqual(yield* ids(sql`SELECT id FROM note WHERE text IS ${null}`), [2]);
        const others = sql`SELECT id FROM note WHERE text IS NOT ${null} ORDER BY id`;
        NodeAssert.deepEqual(yield* ids(others), [1, 3]);
        // A text still finds a number, as the column decides.
        NodeAssert.deepEqual(yield* ids(sql`SELECT id FROM note WHERE text = ${"7"}`), [3]);
        NodeAssert.deepEqual(yield* ids(sql`SELECT id FROM note WHERE id = ${"3"}`), [3]);
        NodeAssert.deepEqual(yield* sql`SELECT id = ${1} FROM note WHERE id = ${1}`, [
          { "id = ?": 1 },
        ]);
      }
      yield* sql`UPDATE note SET text = ${"after"} WHERE id = ${2}`;
      NodeAssert.deepEqual(yield* ids(sql`SELECT id FROM note WHERE text = ${"after"}`), [2]);
    }),
  ),
);
