// #498 item 3: the public storefront lists a product only when
// isPublished === true and isActive !== false, but the vendor's private list
// (GET /api/private/products/list) never returned those product flags, so the
// inventory showed a draft or admin-hidden product as plain "In Stock".
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const controllerPath = path.resolve(__dirname, '../../controllers/privateListing.js');

function loadController(variants) {
  const calls = { populate: [] };
  const chain = {
    select() { return chain; },
    populate(pathName, fields) { calls.populate.push({ pathName, fields }); return chain; },
    sort() { return chain; },
    lean: async () => variants,
  };
  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (/models\/ProductVariant$/.test(request)) return { find: () => chain };
    if (/models\/(Product|ProductCategory|Service|Review|ServiceCategory|Food|FoodCategory)$/.test(request)) {
      return { findOne: async () => null, find: () => chain };
    }
    return originalLoad(request, parent, isMain);
  };
  delete require.cache[controllerPath];
  const controller = require(controllerPath);
  Module._load = originalLoad;
  return { controller, calls };
}

function variant(productId, product, overrides = {}) {
  return {
    _id: `var_${productId}_${Math.random().toString(36).slice(2, 7)}`,
    productId: { _id: productId, title: product.title, description: '', coverImage: '', ...product },
    stock: 5,
    sizes: [],
    isPublished: true,
    ...overrides,
  };
}

async function list(variants) {
  const { controller, calls } = loadController(variants);
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await controller.getAllProducts({ query: { businessId: 'biz_1', limit: '50' }, user: { _id: 'owner_1' } }, res);
  return { res, calls };
}

test('private product list populates and returns product-level isPublished/isActive', async () => {
  const { res, calls } = await list([
    variant('p_live', { title: 'Slot Tee', isPublished: true, isActive: true }),
    variant('p_draft', { title: 'Slot Plain 4', isPublished: false }),
    variant('p_hidden', { title: 'Slot Plain 5', isPublished: true, isActive: false }),
  ]);

  assert.equal(res.statusCode, 200);
  const populate = calls.populate.find((c) => c.pathName === 'productId');
  assert.ok(populate, 'productId is populated');
  for (const field of ['isPublished', 'isActive']) {
    assert.ok(populate.fields.split(/\s+/).includes(field), `populate includes ${field}`);
  }

  const byTitle = Object.fromEntries(res.body.data.map((p) => [p.title, p]));
  assert.deepEqual(
    { isPublished: byTitle['Slot Tee'].isPublished, isActive: byTitle['Slot Tee'].isActive },
    { isPublished: true, isActive: true },
  );
  assert.equal(byTitle['Slot Plain 4'].isPublished, false);
  assert.equal(byTitle['Slot Plain 4'].isActive, true, 'missing isActive means active (schema default)');
  assert.equal(byTitle['Slot Plain 5'].isActive, false);
});
