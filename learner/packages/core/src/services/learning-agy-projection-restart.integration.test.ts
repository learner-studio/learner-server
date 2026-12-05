import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CamelCasePlugin, Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";
import { ownTestDatabaseUrl } from "../db/own-test-database.js";
import { replayLocalAgyCompletions, saveAgyCompletion } from "../lib/learning/learning-agy-completion.js";
import { captureSqliteLogicalSnapshot } from "../lib/learning/lossless-archive-files.js";
import type { DB } from "../types/db.types.js";
import { LearningExposureIngestService } from "./learning-exposure-ingest-service.js";
import { LearningExposureService } from "./learning-exposure-service.js";
import { LearningLosslessArchiveService } from "./learning-lossless-archive-service.js";

const url = await ownTestDatabaseUrl("agyprojection");
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test.skipIf(!url)("retry-safe AGY receipt pairs the exact prompt with the Stop-witnessed final after the archive already projected", async () => {
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const prompt = "How do socket keepalives differ from application heartbeats?";
  const final = "A socket keepalive tests the transport. A heartbeat can test the application.";
  const field = (tag: number, value: string | Buffer) => {
    const bytes = Buffer.from(value);
    const key = tag * 8 + 2;
    return Buffer.concat([Buffer.from(key < 128 ? [key] : [(key & 127) | 128, key >> 7]), Buffer.from([bytes.length]), bytes]);
  };
  const root = await mkdtemp(join(tmpdir(), "agy-projection-"));
  const path = join(root, `${sessionId}.db`);
  const database = new Database(path);
  const kysely = new Kysely<DB>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: url! }) }),
    plugins: [new CamelCasePlugin()],
  });
  try {
    database.exec("CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, has_subtrajectory integer, metadata blob, step_payload blob)");
    const insert = database.query("INSERT INTO steps VALUES (?, ?, 0, ?, ?)");
    const metadata = field(12, turnId);
    insert.run(0, 14, metadata, field(19, field(2, prompt)));
    insert.run(1, 15, metadata, field(20, field(1, "I will call the tool.")));
    insert.run(2, 15, metadata, field(20, field(1, final)));
    database.close();
    const capture = await captureSqliteLogicalSnapshot(path, { approvedRoot: root });
    const archive = new LearningLosslessArchiveService(kysely);
    const source = await archive.registerSource({
      host: "agy-hook-test", provider: "antigravity", rootPath: root, relativePath: `${sessionId}.db`,
      fileKind: "sqlite", observedAt: capture.captureStartedAt, sourceSize: capture.source.size,
      deviceId: capture.source.deviceId, inodeId: capture.source.inodeId,
      sourceMtimeNs: capture.source.mtimeNs, sourceCtimeNs: capture.source.ctimeNs,
      metadata: { rootId: "antigravity-conversations" },
    });
    const claim = await archive.claimSource({ sourceId: source.sourceId, generation: source.generation, ownerId: randomUUID(), leaseMs: 60_000 });
    if (!claim) throw new Error("Could not claim the AGY projection fixture");
    try { await archive.commitCapture({ claim, expectedCursor: 0, checkpointCursorAfter: capture.rawLength, capture }); }
    finally { await archive.releaseClaim(claim); }
    const exposure = new LearningExposureService(kysely);
    const ingest = new LearningExposureIngestService(kysely, archive, exposure, { enabled: true, spoolRoot: root });
    const receipt = {
      sessionId, turnId, promptStep: 0, finalStep: 2,
      promptSha256: digest(Buffer.from(prompt)), finalSha256: digest(Buffer.from(final)),
    };
    const userKey = `antigravity:${sessionId}:user:${turnId}`;
    await ingest.ingestSpool(true);
    expect((await exposure.query({ logicalMessageKey: userKey })).items).toHaveLength(0);
    // The client had no API for the Stop notification and the session never reopened.
    const pending = join(root, `${sessionId}.${turnId}.agy.pending`);
    await writeFile(pending, JSON.stringify(receipt), { mode: 0o600 });
    await replayLocalAgyCompletions(kysely, root);
    expect(await Bun.file(pending).exists()).toBe(false);
    expect(await saveAgyCompletion(kysely, receipt)).toBe(true);
    expect(await saveAgyCompletion(kysely, { ...receipt, finalStep: 1 })).toBe(false);
    for (const signal of ["SIGKILL", "SIGTERM"] as const) {
      const child = Bun.spawn(["bun", "-e", `
        import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
        import { Pool } from "pg";
        import { LearningExposureIngestService } from "./packages/core/src/services/learning-exposure-ingest-service.ts";
        import { LearningExposureService } from "./packages/core/src/services/learning-exposure-service.ts";
        import { LearningLosslessArchiveService } from "./packages/core/src/services/learning-lossless-archive-service.ts";
        const db = new Kysely({
          dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.AGY_PROJECTION_TEST_DB }) }),
          plugins: [new CamelCasePlugin()],
        });
        const original = LearningExposureService.prototype.ingestObservation;
        LearningExposureService.prototype.ingestObservation = async function (observation, version) {
          const result = await original.call(this, observation, version);
          if (observation.correlation?.agyInteractiveHookVerified && observation.authorship === "human") {
            await Bun.write(Bun.stdout, "inside-pair\\n");
            await new Promise(() => {});
          }
          return result;
        };
        const ingest = new LearningExposureIngestService(db, new LearningLosslessArchiveService(db), new LearningExposureService(db),
          { enabled: true, spoolRoot: process.env.AGY_CRASH_SPOOL });
        await ingest.ingestSpool(true);
      `], { cwd: join(import.meta.dir, "../../../.."), env: { ...process.env, AGY_CRASH_SPOOL: root, AGY_PROJECTION_TEST_DB: url! }, stdout: "pipe", stderr: "pipe" });
      try {
        const reader = child.stdout.getReader();
        const progress = await reader.read();
        reader.releaseLock();
        expect(new TextDecoder().decode(progress.value)).toContain("inside-pair");
      } finally {
        child.kill(signal);
        await child.exited;
        await child.stderr.cancel();
      }
      // Neither the first message nor the receipt marker can escape the transaction.
      expect((await exposure.query({ logicalMessageKey: userKey })).items).toHaveLength(0);
    }
    await Promise.all([ingest.ingestSpool(true), ingest.ingestSpool(true)]);
    const exchange = await exposure.queryExchanges({ logicalMessageKey: userKey });
    expect(exchange.items).toHaveLength(1);
    expect(exchange.items[0]).toMatchObject({ linkage: "explicit", user: { text: prompt, meta: { authorship: "human", turnId } },
      agent: [{ text: final, meta: { authorship: "agent", turnId } }] });
    const versions = await sql<{ count: string }>`SELECT count(*) FROM learning_exposure_observations
      WHERE payload->'correlation'->>'turnId'=${turnId}`.execute(kysely);
    expect(Number(versions.rows[0]?.count)).toBe(2);
  } finally {
    database.close();
    await kysely.destroy();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
