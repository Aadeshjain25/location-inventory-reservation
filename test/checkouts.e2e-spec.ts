import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/common/database.service';
import { configureApp } from '../src/configure-app';

const productId = '31111111-1111-1111-1111-111111111111';
const pincodeLocation = '32111111-1111-1111-1111-111111111111';
const sameCityLocation = '32222222-2222-2222-2222-222222222222';
const sameStateLocation = '32333333-3333-3333-3333-333333333333';
const anyLocation = '32444444-4444-4444-4444-444444444444';
const inactiveLocation = '32555555-5555-5555-5555-555555555555';
const otherProductId = '41111111-1111-1111-1111-111111111111';
const missingUuid = '99999999-9999-9999-9999-999999999999';

type SeedRow = {
  productId: string;
  locationId: string;
  stock: number;
};

describe('Location inventory reservation', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    process.env.DATABASE_URL ||= 'postgresql://postgres:MyLocalPassword123@localhost:5432/inventory';
    process.env.RETRY_WINDOW_MINUTES = '15';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.listen(0);
    db = app.get(DatabaseService);
  });

  beforeEach(async () => {
    await db.query('TRUNCATE checkouts, inventory, locations, products CASCADE');
    await db.query(`INSERT INTO products(id,name) VALUES ($1,'Test Product'), ($2,'Backup Product')`, [productId, otherProductId]);
    await db.query(
      `INSERT INTO locations(id,name,city,state,priority,service_pincodes,active) VALUES
        ($1,'Pincode Hub','Bangalore','Karnataka',5,ARRAY['560001'],true),
        ($2,'City Hub','Bangalore','Karnataka',1,ARRAY['560099'],true),
        ($3,'State Hub','Mysore','Karnataka',3,ARRAY['570001'],true),
        ($4,'National Hub','Mumbai','Maharashtra',2,ARRAY['400001'],true),
        ($5,'Inactive Hub','Bangalore','Karnataka',0,ARRAY['560001'],false)`,
      [pincodeLocation, sameCityLocation, sameStateLocation, anyLocation, inactiveLocation],
    );
  });

  afterAll(async () => {
    await app.close();
  });

  async function seedInventory(levels: {
    pincode?: number;
    city?: number;
    state?: number;
    any?: number;
    inactive?: number;
  }) {
    await db.query('DELETE FROM checkouts');
    await db.query('DELETE FROM inventory');

    const inserts: SeedRow[] = [
      { productId, locationId: pincodeLocation, stock: levels.pincode ?? 0 },
      { productId, locationId: sameCityLocation, stock: levels.city ?? 0 },
      { productId, locationId: sameStateLocation, stock: levels.state ?? 0 },
      { productId, locationId: anyLocation, stock: levels.any ?? 0 },
      { productId, locationId: inactiveLocation, stock: levels.inactive ?? 0 },
    ].filter((row) => row.stock > 0);

    for (const row of inserts) {
      await db.query('INSERT INTO inventory(product_id,location_id,stock,reserved,sold) VALUES($1,$2,$3,0,0)', [row.productId, row.locationId, row.stock]);
    }
  }

  function checkoutBody(quantity: number, overrides: Partial<Record<string, string | number>> = {}) {
    return {
      productId,
      quantity,
      deliveryPincode: '560001',
      city: 'Bangalore',
      state: 'Karnataka',
      idempotencyKey: `key-${Date.now()}-${Math.random()}`,
      ...overrides,
    };
  }

  async function start(quantity: number, overrides: Partial<Record<string, string | number>> = {}) {
    return post('/checkouts', checkoutBody(quantity, overrides));
  }

  async function post(route: string, body?: any) {
    const response = await fetch(base() + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(JSON.stringify(json)), { status: response.status, body: json });
    }
    return json;
  }

  async function request(route: string, options?: RequestInit) {
    const response = await fetch(base() + route, options);
    const json = await response.json();
    return { status: response.status, body: json };
  }

  async function getJson(route: string) {
    const response = await request(route);
    return response.body;
  }

  function base() {
    return `http://127.0.0.1:${(app.getHttpServer().address() as any).port}`;
  }

  it('reserves stock and reduces availability', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(3);
    const availability = await getJson(`/products/${productId}/availability`);

    expect(checkout.status).toBe('RESERVED');
    expect(availability).toMatchObject({ stock: 10, reserved: 3, sold: 0, available: 7 });
  });

  it('payment success deducts stock and clears reserved stock', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(3);
    const paid = await post(`/checkouts/${checkout.id}/payment/success`);
    const location = await getJson(`/inventory/locations/${pincodeLocation}`);

    expect(paid.status).toBe('PAID');
    expect(location.items[0]).toMatchObject({ stock: 7, reserved: 0, sold: 3, available: 7 });
  });

  it('payment failure releases reserved stock', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(4);
    const failed = await post(`/checkouts/${checkout.id}/payment/failed`);
    const availability = await getJson(`/products/${productId}/availability`);

    expect(failed.status).toBe('FAILED');
    expect(availability.available).toBe(10);
    expect(availability.reserved).toBe(0);
  });

  it('abandoned payment keeps stock reserved before expiry', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(4);
    const abandoned = await post(`/checkouts/${checkout.id}/payment/abandoned`);
    const availability = await getJson(`/products/${productId}/availability`);

    expect(abandoned.status).toBe('ABANDONED');
    expect(availability.available).toBe(6);
    expect(availability.reserved).toBe(4);
  });

  it('expired abandoned checkout releases the reservation', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(4);
    await post(`/checkouts/${checkout.id}/payment/abandoned`);
    await db.query(`UPDATE checkouts SET expires_at=NOW()-INTERVAL '1 minute' WHERE id=$1`, [checkout.id]);

    const expired = await post('/checkouts/expire');
    const availability = await getJson(`/products/${productId}/availability`);

    expect(expired.expired).toBe(1);
    expect(expired.items[0].status).toBe('EXPIRED');
    expect(availability.available).toBe(10);
    expect(availability.reserved).toBe(0);
  });

  it('prefers a matching pincode location', async () => {
    await seedInventory({ pincode: 5, city: 10, state: 10, any: 10 });

    const checkout = await start(3);

    expect(checkout.location_id).toBe(pincodeLocation);
  });

  it('falls back to the same city when pincode match cannot fulfill quantity', async () => {
    await seedInventory({ pincode: 2, city: 10, state: 10, any: 10 });

    const checkout = await start(3);

    expect(checkout.location_id).toBe(sameCityLocation);
  });

  it('falls back to the same state when city locations cannot fulfill quantity', async () => {
    await seedInventory({ pincode: 2, city: 2, state: 10, any: 10 });

    const checkout = await start(3);

    expect(checkout.location_id).toBe(sameStateLocation);
  });

  it('falls back to any active location when state locations cannot fulfill quantity', async () => {
    await seedInventory({ pincode: 2, city: 2, state: 2, any: 10 });

    const checkout = await start(3);

    expect(checkout.location_id).toBe(anyLocation);
  });

  it('uses lower priority first within the same selection tier deterministically', async () => {
    await seedInventory({ city: 10, state: 10 });

    const checkout = await start(1, { deliveryPincode: '560500' });

    expect(checkout.location_id).toBe(sameCityLocation);
  });

  it('ignores inactive locations even when their service zone matches', async () => {
    await seedInventory({ inactive: 10 });

    const response = await request('/checkouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(checkoutBody(1)),
    });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('INSUFFICIENT_INVENTORY');
  });

  it('returns the existing checkout for idempotent retries without reserving twice', async () => {
    await seedInventory({ pincode: 10 });

    const body = checkoutBody(3, { idempotencyKey: 'same-key' });
    const first = await post('/checkouts', body);
    const second = await post('/checkouts', body);
    const availability = await getJson(`/products/${productId}/availability`);

    expect(second.id).toBe(first.id);
    expect(availability.available).toBe(7);
    expect(availability.reserved).toBe(3);
  });

  it('rejects the same idempotency key when the payload changes', async () => {
    await seedInventory({ pincode: 10 });

    await post('/checkouts', checkoutBody(3, { idempotencyKey: 'changed-key' }));
    const response = await request('/checkouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(checkoutBody(4, { idempotencyKey: 'changed-key' })),
    });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
  });

  it('is safe when identical idempotent requests race concurrently', async () => {
    await seedInventory({ pincode: 10 });

    const body = checkoutBody(3, { idempotencyKey: 'racing-key' });
    const results = await Promise.all([post('/checkouts', body), post('/checkouts', body)]);
    const availability = await getJson(`/products/${productId}/availability`);

    expect(results[0].id).toBe(results[1].id);
    expect(availability.reserved).toBe(3);
  });

  it('concurrent checkouts cannot reserve more than available stock', async () => {
    await seedInventory({ pincode: 5 });

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        request('/checkouts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(checkoutBody(1, { idempotencyKey: `concurrent-${index}` })),
        }),
      ),
    );

    const successes = results.filter((result) => result.status === 201);
    const conflicts = results.filter((result) => result.status === 409);
    const inventory = await getJson(`/inventory/locations/${pincodeLocation}`);

    expect(successes).toHaveLength(5);
    expect(conflicts).toHaveLength(5);
    expect(inventory.items[0]).toMatchObject({ stock: 5, reserved: 5, sold: 0, available: 0 });
  });

  it('rejects invalid quantity with a structured validation error', async () => {
    await seedInventory({ pincode: 10 });

    const response = await request('/checkouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(checkoutBody(0)),
    });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 404 for nonexistent products during checkout', async () => {
    await seedInventory({ pincode: 10 });

    const response = await request('/checkouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(checkoutBody(1, { productId: missingUuid })),
    });

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('NOT_FOUND');
  });

  it('returns 404 for missing locations in location inventory lookup', async () => {
    const response = await request(`/inventory/locations/${missingUuid}`);

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('NOT_FOUND');
  });

  it('rejects inventory updates below reserved units', async () => {
    await seedInventory({ pincode: 10 });
    await start(4);

    const response = await request('/inventory', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productId, locationId: pincodeLocation, stock: 3 }),
    });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('STOCK_BELOW_COMMITTED');
  });

  it('rejects checkouts when no location can fulfill the full quantity', async () => {
    await seedInventory({ pincode: 2, city: 2, state: 2, any: 2 });

    const response = await request('/checkouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(checkoutBody(3)),
    });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('INSUFFICIENT_INVENTORY');
  });

  it('prevents invalid checkout state transitions', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(2);
    await post(`/checkouts/${checkout.id}/payment/failed`);
    const response = await request(`/checkouts/${checkout.id}/payment/success`, { method: 'POST' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('INVALID_CHECKOUT_STATE');
  });

  it('does not allow payment success to be performed twice', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(2);
    await post(`/checkouts/${checkout.id}/payment/success`);
    const response = await request(`/checkouts/${checkout.id}/payment/success`, { method: 'POST' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('INVALID_CHECKOUT_STATE');
  });

  it('cannot abandon a checkout repeatedly once already abandoned', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(2);
    await post(`/checkouts/${checkout.id}/payment/abandoned`);
    const response = await request(`/checkouts/${checkout.id}/payment/abandoned`, { method: 'POST' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('INVALID_CHECKOUT_STATE');
  });

  it('cannot pay an expired checkout', async () => {
    await seedInventory({ pincode: 10 });

    const checkout = await start(2);
    await post(`/checkouts/${checkout.id}/payment/abandoned`);
    await db.query(`UPDATE checkouts SET expires_at=NOW()-INTERVAL '1 minute' WHERE id=$1`, [checkout.id]);

    const response = await request(`/checkouts/${checkout.id}/payment/success`, { method: 'POST' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('CHECKOUT_EXPIRED');

    const persisted = await getJson(`/checkouts/${checkout.id}`);
    expect(persisted.status).toBe('EXPIRED');
  });
});
