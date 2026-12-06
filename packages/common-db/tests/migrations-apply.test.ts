import { afterAll, beforeAll, describe, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import postgres from "postgres";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import { migrationJournal } from "../src/migrations";

const baseUrl = process.env.DB_CONNECTION_URL;
if (!baseUrl) {
  throw new Error("DB_CONNECTION_URL must point at a Postgres server where this test may create and drop a database");
}

const migrations = readMigrationFiles({ migrationsFolder: join(import.meta.dir, "../db-migration") });
const tags = migrationJournal.entries.map((entry) => entry.tag);
const scratchDb = `migration_check_${randomBytes(4).toString("hex")}`;
const TIMEOUT_MS = 30_000;

let admin: postgres.Sql;
let scratch: postgres.Sql;
let chainBrokenAt: string | undefined;

function connect(database?: string): postgres.Sql {
  const url = new URL(baseUrl!);
  if (database) {
    url.pathname = `/${database}`;
  }
  return postgres(url.toString(), { max: 1, onnotice: () => {} });
}

async function applyMigration(tx: postgres.TransactionSql, migration: MigrationMeta): Promise<void> {
  for (const statement of migration.sql) {
    await tx.unsafe(statement);
  }
  await tx`INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES (${migration.hash}, ${migration.folderMillis})`;
}

const ROLLBACK = Symbol("rollback");

async function applyAllFromInOneTransactionThenRollBack(index: number): Promise<void> {
  await scratch.begin(async (tx) => {
    for (const migration of migrations.slice(index)) {
      await applyMigration(tx, migration);
    }
    throw ROLLBACK;
  }).catch((error: unknown) => {
    if (error !== ROLLBACK) {
      throw error;
    }
  });
}

function failure(tag: string, how: string, error: unknown): Error {
  return new Error(`${tag} ${how}: ${error instanceof Error ? error.message : String(error)}`);
}

function assertChainIntact(tag: string): void {
  if (chainBrokenAt) {
    throw new Error(`not checked for ${tag}, the chain already broke at ${chainBrokenAt}`);
  }
}

beforeAll(async () => {
  admin = connect();
  await admin.unsafe(`CREATE DATABASE "${scratchDb}"`);
  scratch = connect(scratchDb);
  await scratch`CREATE SCHEMA "drizzle"`;
  await scratch`CREATE TABLE "drizzle"."__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`;
});

afterAll(async () => {
  await scratch?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS "${scratchDb}" WITH (FORCE)`);
  await admin?.end();
}, TIMEOUT_MS);

// Drizzle's migrator applies every pending migration in one transaction, the Nix runner each in its own.
// A migration can pass one pattern and fail the other, so each starting point is checked both ways.
tags.forEach((tag, index) => {
  describe(tag, () => {
    test("applies together with every later migration in one transaction", async () => {
      assertChainIntact(tag);
      await applyAllFromInOneTransactionThenRollBack(index).catch((error: unknown) => {
        throw failure(`upgrading from before ${tag}`, "failed in one transaction", error);
      });
    }, TIMEOUT_MS);

    test("applies in its own transaction on top of its committed predecessors", async () => {
      assertChainIntact(tag);
      await scratch.begin((tx) => applyMigration(tx, migrations[index]!)).catch((error: unknown) => {
        chainBrokenAt = tag;
        throw failure(tag, "failed in its own transaction", error);
      });
    }, TIMEOUT_MS);
  });
});
