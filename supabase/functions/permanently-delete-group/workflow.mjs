import { drainGroupStorage, listGroupObjects } from './storage-listing.mjs';

export async function executeGroupDeletion({
  admin,
  roomId,
  actorId,
  reason,
  listDatabasePaths,
  assertDeletionAllowed
}) {
  const storagePaths = await listGroupObjects(admin.storage, roomId);
  const databasePaths = await listDatabasePaths();
  const objectPaths = [...new Set([...storagePaths, ...databasePaths])].sort();
  const { error: beginError } = await admin.rpc('begin_group_permanent_delete', {
    target_room: roomId,
    actor: actorId,
    paths: objectPaths,
    deletion_reason: reason
  });
  if (beginError) throw new Error(`Unable to begin group cleanup: ${beginError.message}`);

  await assertDeletionAllowed();
  await drainGroupStorage({
    storage: admin.storage,
    roomId,
    listDatabasePaths,
    beforeBatch: assertDeletionAllowed
  });
  await assertDeletionAllowed();
  const remaining = await listGroupObjects(admin.storage, roomId);
  if (remaining.length) throw new Error(`Storage verification found ${remaining.length} remaining objects.`);

  const { error: cleanedError } = await admin.rpc('mark_group_permanent_delete_cleaned', {
    target_room: roomId,
    actor: actorId
  });
  if (cleanedError) throw new Error(`Unable to mark group storage cleanup complete: ${cleanedError.message}`);
  const { error: completeError } = await admin.rpc('complete_group_permanent_delete', {
    target_room: roomId,
    actor: actorId
  });
  if (completeError) throw new Error(`Unable to complete group deletion: ${completeError.message}`);
}
