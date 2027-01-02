import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { confirmDreamingBatch, readDreamingBatch } from "../src/durable/repos/dreaming";
import { getConfigRow, setConfig } from "../src/durable/repos/settings";
import type { Env } from "../src/env";

const configPort = { getConfigRow, setConfig };

it("retains overflow, ties, and arrivals during Dreaming across retries and out-of-order completions", async () => {
  const { USER_HUB } = env as unknown as Env;
  await runInDurableObject(
    USER_HUB.get(USER_HUB.idFromName("dreaming-batch")),
    async (hub, state) => {
      await hub.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(
        `INSERT INTO moments(id,happened_at,created_at,updated_at) VALUES ('old',10,10,10)`,
      );
      const initial = await readDreamingBatch(db, configPort);
      expect(initial.newMoments.map((m) => m.id)).toEqual(["old"]);
      await confirmDreamingBatch(db, initial.progress, 10, configPort);
      await db.run(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<201)
      INSERT INTO moments(id,happened_at,created_at,updated_at) SELECT printf('s%03d',i),1,11,11 FROM seq`);
      await db.run(
        `INSERT INTO tasks(id,kind,title,created_at,updated_at) VALUES ('t','one_off','test',1,1)`,
      );
      await db.run(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<21)
      INSERT INTO task_runs(id,task_id,started_at,updated_at,conclusion_json)
      SELECT printf('r%02d',i),'t',1,11+i,'{"summary":"ok"}' FROM seq`);
      const first = await readDreamingBatch(db, configPort);
      expect(first.newMoments).toHaveLength(200);
      expect(first.taskConclusions).toHaveLength(20);
      // No acknowledgement on failure: retry must see the same batch.
      expect(await readDreamingBatch(db, configPort)).toEqual(first);
      await db.run(
        `INSERT INTO moments(id,happened_at,created_at,updated_at) VALUES ('a',1,11,11),('new',2,55,55)`,
      );
      await confirmDreamingBatch(db, first.progress, 100, configPort);
      const second = await readDreamingBatch(db, configPort);
      expect(second.newMoments.map((entry) => entry.id)).toEqual(["a", "s201", "new"]);
      expect(second.taskConclusions.map((run) => run.runId)).toEqual(["r21"]);
      await confirmDreamingBatch(db, second.progress, 110, configPort);
      await confirmDreamingBatch(db, first.progress, 120, configPort);
      expect(await readDreamingBatch(db, configPort)).toMatchObject({
        newMoments: [],
        taskConclusions: [],
      });
    },
  );
});
