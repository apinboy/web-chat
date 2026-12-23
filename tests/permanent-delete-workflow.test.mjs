import assert from 'node:assert/strict';
import test from 'node:test';
import { executeGroupDeletion } from '../supabase/functions/permanently-delete-group/workflow.mjs';
import { listGroupObjects, drainGroupStorage } from '../supabase/functions/permanently-delete-group/storage-listing.mjs';
import { SUPER_ADMIN_ID } from '../supabase/functions/permanently-delete-group/authorization.mjs';

const roomId = '00000000-0000-4000-8000-000000000001';
const userId = '00000000-0000-4000-8000-000000000002';

function createStorage(initialPaths = [], failures = 0) {
  const objects = new Set(initialPaths);
  const listCalls = [];
  const removeCalls = [];
  return {
    objects,
    listCalls,
    removeCalls,
    from(bucket) {
      assert.equal(bucket, 'chat-attachments');
      return {
        async list(folder, { limit, offset }) {
          listCalls.push({ folder, limit, offset });
          const prefix = `${folder}/`;
          const entries = new Map();
          for (const path of objects) {
            if (!path.startsWith(prefix)) continue;
            const rest = path.slice(prefix.length);
            const [name, ...remaining] = rest.split('/');
            if (!entries.has(name)) {
              entries.set(name, remaining.length
                ? { name, id: null, metadata: null }
                : { name, id: 'file-id', metadata: { size: 1 } });
            }
          }
          return {
            data: [...entries.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(offset, offset + limit),
            error: null
          };
        },
        async remove(paths) {
          removeCalls.push(paths);
          if (failures > 0) {
            failures--;
            return { error: { message: 'temporary storage failure' } };
          }
          for (const path of paths) objects.delete(path);
          return { error: null };
        }
      };
    },
    failNextRemoval() { failures++; }
  };
}

test('storage listing paginates beyond 1000 objects and descends only validated folders', async () => {
  const paths = Array.from({ length: 1205 }, (_, index) =>
    `${roomId}/${userId}/${String(index).padStart(4, '0')}.pdf`);
  const storage = createStorage(paths);
  const listed = await listGroupObjects(storage, roomId);

  assert.equal(listed.length, 1205);
  assert.ok(storage.listCalls.some(call => call.offset === 1000));
  assert.ok(storage.listCalls.every(call => call.limit === 1000));
  assert.ok(storage.listCalls.every(call => call.folder === roomId || call.folder === `${roomId}/${userId}`));
});

test('storage listing rejects unsafe folder names rather than skipping their contents', async () => {
  const storage = createStorage([`${roomId}/../outside.pdf`]);
  await assert.rejects(listGroupObjects(storage, roomId), /invalid path/i);
});

test('drain removes orphan Storage objects and performs an empty final listing', async () => {
  const orphan = `${roomId}/${userId}/orphan.pdf`;
  const published = `${roomId}/${userId}/published.pdf`;
  const storage = createStorage([orphan, published]);
  await drainGroupStorage({
    storage,
    roomId,
    listDatabasePaths: async () => [published]
  });
  assert.equal(storage.objects.size, 0);
  assert.ok(storage.removeCalls.flat().includes(orphan));
  assert.deepEqual(await listGroupObjects(storage, roomId), []);
});

test('failed cleanup retains a retryable job and retries all remaining orphan files', async () => {
  const orphan = `${roomId}/${userId}/orphan.pdf`;
  const published = `${roomId}/${userId}/published.pdf`;
  const storage = createStorage([orphan, published], 1);
  let job = null;
  let deleted = false;
  const rpcCalls = [];
  const admin = {
    storage,
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (name === 'begin_group_permanent_delete') {
        assert.deepEqual(Object.keys(args).sort(), ['actor', 'deletion_reason', 'paths', 'target_room']);
        assert.equal(args.actor, SUPER_ADMIN_ID);
        if (!job) job = { status: 'pending', actor: args.actor, paths: [...args.paths] };
        else {
          assert.equal(job.status, 'failed');
          job.status = 'pending';
          job.paths = [...new Set([...job.paths, ...args.paths])];
        }
      } else if (name === 'mark_group_permanent_delete_cleaned') {
        assert.deepEqual(Object.keys(args).sort(), ['actor', 'target_room']);
        assert.equal(job.status, 'pending');
        assert.equal(storage.objects.size, 0);
        job.status = 'cleaned';
      } else if (name === 'complete_group_permanent_delete') {
        assert.deepEqual(Object.keys(args).sort(), ['actor', 'target_room']);
        assert.equal(job.status, 'cleaned');
        job = null;
        deleted = true;
      } else if (name === 'fail_group_permanent_delete') {
        assert.deepEqual(Object.keys(args).sort(), ['actor', 'error_message', 'target_room']);
        job.status = 'failed';
      } else {
        assert.fail(`Unexpected RPC ${name}`);
      }
      return { data: null, error: null };
    }
  };
  const run = async () => executeGroupDeletion({
    admin,
    roomId,
    actorId: SUPER_ADMIN_ID,
    reason: 'approved retention end',
    listDatabasePaths: async () => [published],
    assertDeletionAllowed: async () => {}
  });

  await assert.rejects(run(), /Storage removal failed/);
  await admin.rpc('fail_group_permanent_delete', {
    target_room: roomId,
    actor: SUPER_ADMIN_ID,
    error_message: 'temporary storage failure'
  });
  assert.equal(job.status, 'failed');
  assert.equal(deleted, false);
  assert.equal(storage.objects.size, 2);

  await run();
  assert.equal(deleted, true);
  assert.equal(storage.objects.size, 0);
  assert.ok(rpcCalls.some(call => call.name === 'mark_group_permanent_delete_cleaned'));
  assert.equal(rpcCalls.at(-1).name, 'complete_group_permanent_delete');
});
