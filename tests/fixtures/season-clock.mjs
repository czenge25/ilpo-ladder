// Non-season integration tests use a single uninterrupted quarter.
export async function holdInitialSeason(db) {
  await db.exec(
    "update private.seasons set ends_at=null where name='Fall 2026'",
  );
}
