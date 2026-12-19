// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as categoriesApi from '../../server/api/categories';
import { createMigratedDb, insertRow, jsonRequest, type TestDatabase } from './testDatabase';

const open: TestDatabase[] = [];

afterEach(() => {
  for (const handle of open.splice(0)) handle.cleanup();
});

function ctx(db: DatabaseHandle, request: Request, params: Record<string, string> = {}) {
  return {
    request,
    env: { DB: db },
    params,
    data: { actor: { email: 'tester', source: 'password' as const } },
  };
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface CategoryDto {
  id: number;
  nameEn: string | null;
  nameAr: string | null;
  active: boolean;
  color: string;
  icon: string;
  sortOrder: number;
  parentId: number | null;
}

async function createCategory(
  db: DatabaseHandle,
  body: Record<string, unknown>,
): Promise<Response> {
  return categoriesApi.onRequestPost(
    ctx(db, jsonRequest('http://127.0.0.1/api/categories', 'POST', body)),
  );
}

async function patchCategory(
  db: DatabaseHandle,
  id: number,
  body: Record<string, unknown>,
): Promise<Response> {
  return categoriesApi.onRequestPatch(
    ctx(
      db,
      jsonRequest(`http://127.0.0.1/api/categories/${id}`, 'PATCH', body),
      { id: String(id) },
    ),
  );
}

async function deleteCategory(db: DatabaseHandle, id: number): Promise<Response> {
  return categoriesApi.onRequestDelete(
    ctx(
      db,
      jsonRequest(`http://127.0.0.1/api/categories/${id}`, 'DELETE', {}),
      { id: String(id) },
    ),
  );
}

async function listCategories(db: DatabaseHandle, query = ''): Promise<CategoryDto[]> {
  const response = await categoriesApi.onRequestGet(
    ctx(db, new Request(`http://127.0.0.1/api/categories${query}`)),
  );
  return readJson<CategoryDto[]>(response);
}

describe('categories tree (parentId)', () => {
  it('creates a parent/child/grandchild tree, exposes parentId and rejects cycles', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const rootRes = await createCategory(db, { nameEn: 'Root', nameAr: 'جذر' });
    expect(rootRes.status).toBe(201);
    const root = await readJson<CategoryDto>(rootRes);
    expect(root.parentId).toBeNull();

    const childRes = await createCategory(db, {
      nameEn: 'Child',
      parentId: root.id,
    });
    expect(childRes.status).toBe(201);
    const child = await readJson<CategoryDto>(childRes);
    expect(child.parentId).toBe(root.id);

    const grandRes = await createCategory(db, {
      nameAr: 'حفيد',
      parentId: child.id,
    });
    expect(grandRes.status).toBe(201);
    const grand = await readJson<CategoryDto>(grandRes);
    expect(grand.parentId).toBe(child.id);

    const listed = await listCategories(db);
    expect(listed.find((row) => row.id === root.id)?.parentId).toBeNull();
    expect(listed.find((row) => row.id === child.id)?.parentId).toBe(root.id);
    expect(listed.find((row) => row.id === grand.id)?.parentId).toBe(child.id);

    // Non-existent parent on create → 422 INVALID_PARENT.
    const missingParent = await createCategory(db, { nameEn: 'Orphan', parentId: 99999 });
    expect(missingParent.status).toBe(422);
    expect((await readJson<any>(missingParent)).error.code).toBe('INVALID_PARENT');

    // Invalid parentId shape → 400 from the shared schema.
    const zeroParent = await createCategory(db, { nameEn: 'Zero', parentId: 0 });
    expect(zeroParent.status).toBe(400);

    // Self parent → 422 INVALID_PARENT.
    const selfParent = await patchCategory(db, child.id, { parentId: child.id });
    expect(selfParent.status).toBe(422);
    expect((await readJson<any>(selfParent)).error.code).toBe('INVALID_PARENT');

    // Descendant as parent → cycle, rejected.
    const cycle = await patchCategory(db, child.id, { parentId: grand.id });
    expect(cycle.status).toBe(422);
    expect((await readJson<any>(cycle)).error.code).toBe('INVALID_PARENT');
    const rootCycle = await patchCategory(db, root.id, { parentId: grand.id });
    expect(rootCycle.status).toBe(422);
    expect((await readJson<any>(rootCycle)).error.code).toBe('INVALID_PARENT');

    // Non-existent parent on patch → 422 INVALID_PARENT.
    const unknownPatch = await patchCategory(db, child.id, { parentId: 99999 });
    expect(unknownPatch.status).toBe(422);
    expect((await readJson<any>(unknownPatch)).error.code).toBe('INVALID_PARENT');

    // Detach with null, then re-attach a valid parent.
    const detachRes = await patchCategory(db, child.id, { parentId: null });
    expect(detachRes.status).toBe(200);
    expect((await readJson<CategoryDto>(detachRes)).parentId).toBeNull();
    const reattachRes = await patchCategory(db, child.id, { parentId: root.id });
    expect(reattachRes.status).toBe(200);
    expect((await readJson<CategoryDto>(reattachRes)).parentId).toBe(root.id);

    // Omitting parentId on patch leaves the existing parent untouched.
    const renameRes = await patchCategory(db, child.id, { nameEn: 'Child Renamed' });
    expect(renameRes.status).toBe(200);
    const renamed = await readJson<CategoryDto>(renameRes);
    expect(renamed.nameEn).toBe('Child Renamed');
    expect(renamed.parentId).toBe(root.id);

    // Archiving a parent keeps children active and listed.
    const archiveRes = await patchCategory(db, root.id, { active: false });
    expect(archiveRes.status).toBe(200);
    const activeList = await listCategories(db);
    expect(activeList.map((row) => row.id)).toContain(child.id);
    expect(activeList.map((row) => row.id)).toContain(grand.id);
    expect(activeList.map((row) => row.id)).not.toContain(root.id);
    const allList = await listCategories(db, '?includeInactive=1');
    expect(allList.map((row) => row.id)).toContain(root.id);
  });

  it('blocks deleting a category that still has children and keeps in-use/product behavior', async () => {
    const testDb = await createMigratedDb();
    open.push(testDb);
    const db = testDb.db;

    const parentRes = await createCategory(db, { nameEn: 'Parent' });
    const parent = await readJson<CategoryDto>(parentRes);
    const childRes = await createCategory(db, { nameEn: 'Child', parentId: parent.id });
    const child = await readJson<CategoryDto>(childRes);

    // Parent with child → 422 CATEGORY_HAS_CHILDREN.
    const blocked = await deleteCategory(db, parent.id);
    expect(blocked.status).toBe(422);
    const blockedBody = await readJson<any>(blocked);
    expect(blockedBody.error.code).toBe('CATEGORY_HAS_CHILDREN');
    expect(blockedBody.error.details).toEqual({ children: 1 });

    // Detach the child, then the parent deletes cleanly.
    expect((await patchCategory(db, child.id, { parentId: null })).status).toBe(200);
    const deletedParent = await deleteCategory(db, parent.id);
    expect(deletedParent.status).toBe(200);
    expect(await readJson<any>(deletedParent)).toEqual({ deleted: parent.id });

    // Child with product → existing 409 CATEGORY_IN_USE preserved.
    await insertRow(db, 'products', {
      sku: 'CAT-TREE-1',
      name_en: 'Product in child',
      category_id: child.id,
      cost_usd_cents: 100,
      on_hand: 0,
      active: 1,
    });
    const inUse = await deleteCategory(db, child.id);
    expect(inUse.status).toBe(409);
    expect((await readJson<any>(inUse)).error.code).toBe('CATEGORY_IN_USE');

    // A category with both products and children still reports CATEGORY_IN_USE first.
    const grandRes = await createCategory(db, { nameEn: 'Grand', parentId: child.id });
    expect(grandRes.status).toBe(201);
    const inUseWithChild = await deleteCategory(db, child.id);
    expect(inUseWithChild.status).toBe(409);
    expect((await readJson<any>(inUseWithChild)).error.code).toBe('CATEGORY_IN_USE');

    // Missing category → 404.
    const missing = await deleteCategory(db, 99999);
    expect(missing.status).toBe(404);
  });
});
