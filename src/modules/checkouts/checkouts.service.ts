import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { PoolClient } from 'pg';
import { DatabaseService } from '../../common/database.service';
import { conflict, notFound } from '../../common/http-error';

export type CheckoutStatus = 'RESERVED' | 'PAID' | 'FAILED' | 'ABANDONED' | 'EXPIRED';

@Injectable()
export class CheckoutsService {
  private readonly retryWindowMinutes = Number(process.env.RETRY_WINDOW_MINUTES || 15);
  constructor(private readonly db: DatabaseService) {}

  private hashPayload(dto: {productId:string;quantity:number;deliveryPincode:string;city:string;state:string}) {
    return createHash('sha256').update(JSON.stringify(dto)).digest('hex');
  }

  async start(dto: {productId:string;quantity:number;deliveryPincode:string;city:string;state:string;idempotencyKey:string}) {
    const payload = { productId: dto.productId, quantity: dto.quantity, deliveryPincode: dto.deliveryPincode, city: dto.city, state: dto.state };
    const hash = this.hashPayload(payload);

    try {
      return await this.db.transaction(async (client) => {
        const existing = await client.query('SELECT * FROM checkouts WHERE idempotency_key=$1 FOR UPDATE', [dto.idempotencyKey]);
        if (existing.rows[0]) {
          if (existing.rows[0].payload_hash !== hash) throw conflict('IDEMPOTENCY_PAYLOAD_MISMATCH', 'Idempotency key was already used with a different payload');
          return { checkout: existing.rows[0], idempotent: true };
        }

        const product = await client.query('SELECT id FROM products WHERE id=$1', [dto.productId]);
        if (!product.rows[0]) throw notFound('Product not found');

        // Lock all active inventory rows for this product in deterministic order.
        // This makes concurrent checkout transactions serialize before choosing a location.
        const candidates = await client.query(`
          SELECT i.product_id AS "productId", i.location_id AS "locationId", i.stock, i.reserved, i.sold,
                 l.name AS "locationName", l.city, l.state, l.priority, l.service_pincodes AS "servicePincodes",
                 (i.stock-i.reserved)::int AS available
          FROM inventory i
          JOIN locations l ON l.id=i.location_id
          WHERE i.product_id=$1 AND l.active=true
          ORDER BY i.location_id
          FOR UPDATE OF i`, [dto.productId]);

        const ranked = candidates.rows
          .map((row) => ({ ...row, rank: this.locationRank(row, dto) }))
          .filter((row) => row.available >= dto.quantity)
          .sort((a,b) => a.rank - b.rank || a.priority - b.priority || a.locationId.localeCompare(b.locationId));

        const selected = ranked[0];
        if (!selected) throw conflict('INSUFFICIENT_INVENTORY', 'No active location can fulfill the requested quantity');

        const updated = await client.query(`UPDATE inventory SET reserved=reserved+$1
          WHERE product_id=$2 AND location_id=$3 AND stock-reserved >= $1
          RETURNING *`, [dto.quantity, dto.productId, selected.locationId]);
        if (!updated.rows[0]) throw conflict('INVENTORY_CHANGED', 'Inventory changed while reserving; please retry');

        const expiresAt = new Date(Date.now() + this.retryWindowMinutes * 60_000);
        const inserted = await client.query(`INSERT INTO checkouts
          (product_id,quantity,delivery_pincode,city,state,location_id,status,idempotency_key,payload_hash,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,'RESERVED',$7,$8,$9) RETURNING *`,
          [dto.productId,dto.quantity,dto.deliveryPincode,dto.city,dto.state,selected.locationId,dto.idempotencyKey,hash,expiresAt]);
        return { checkout: inserted.rows[0], idempotent: false };
      });
    } catch (error: any) {
      if (error?.code === '23505') {
        const existing = await this.db.query('SELECT * FROM checkouts WHERE idempotency_key=$1', [dto.idempotencyKey]);
        if (existing.rows[0]) {
          if (existing.rows[0].payload_hash !== hash) throw conflict('IDEMPOTENCY_PAYLOAD_MISMATCH', 'Idempotency key was already used with a different payload');
          return { checkout: existing.rows[0], idempotent: true };
        }
      }
      throw error;
    }
  }

  private locationRank(row: any, dto: {deliveryPincode:string;city:string;state:string}) {
    if (Array.isArray(row.servicePincodes) && row.servicePincodes.includes(dto.deliveryPincode)) return 0;
    if (String(row.city).toLowerCase() === dto.city.toLowerCase()) return 1;
    if (String(row.state).toLowerCase() === dto.state.toLowerCase()) return 2;
    return 3;
  }

  async get(id: string) {
    const { rows } = await this.db.query(`SELECT c.*, p.name AS "productName", l.name AS "locationName"
      FROM checkouts c JOIN products p ON p.id=c.product_id JOIN locations l ON l.id=c.location_id WHERE c.id=$1`, [id]);
    if (!rows[0]) throw notFound('Checkout not found');
    return rows[0];
  }

  async outcome(id: string, outcome: 'success'|'failed'|'abandoned') {
    const result = await this.db.transaction(async (client) => {
      const checkoutResult = await client.query('SELECT * FROM checkouts WHERE id=$1 FOR UPDATE', [id]);
      const checkout = checkoutResult.rows[0];
      if (!checkout) throw notFound('Checkout not found');

      if (checkout.status === 'ABANDONED' && new Date(checkout.expires_at).getTime() <= Date.now()) {
        await this.releaseLockedReservation(client, checkout);
        const { rows } = await client.query(`UPDATE checkouts SET status='EXPIRED', updated_at=NOW() WHERE id=$1 RETURNING *`, [id]);
        return { checkout: rows[0], expired: true };
      }

      if (outcome === 'abandoned') {
        if (!['RESERVED'].includes(checkout.status)) throw conflict('INVALID_CHECKOUT_STATE', `Checkout cannot be abandoned from ${checkout.status}`);
        const { rows } = await client.query(`UPDATE checkouts SET status='ABANDONED', updated_at=NOW() WHERE id=$1 RETURNING *`, [id]);
        return rows[0];
      }

      if (outcome === 'success') {
        if (!['RESERVED','ABANDONED'].includes(checkout.status)) throw conflict('INVALID_CHECKOUT_STATE', `Checkout cannot be paid from ${checkout.status}`);
        const updated = await client.query(`UPDATE inventory SET stock=stock-$1, reserved=reserved-$1, sold=sold+$1
          WHERE product_id=$2 AND location_id=$3 AND reserved >= $1 AND stock >= $1 RETURNING *`, [checkout.quantity,checkout.product_id,checkout.location_id]);
        if (!updated.rows[0]) throw conflict('RESERVATION_INCONSISTENT', 'Reserved inventory could not be finalized safely');
        const { rows } = await client.query(`UPDATE checkouts SET status='PAID', updated_at=NOW() WHERE id=$1 RETURNING *`, [id]);
        return rows[0];
      }

      if (!['RESERVED','ABANDONED'].includes(checkout.status)) throw conflict('INVALID_CHECKOUT_STATE', `Checkout cannot fail from ${checkout.status}`);
      await this.releaseLockedReservation(client, checkout);
      const { rows } = await client.query(`UPDATE checkouts SET status='FAILED', updated_at=NOW() WHERE id=$1 RETURNING *`, [id]);
      return rows[0];
    });
    if ((result as any)?.expired) throw conflict('CHECKOUT_EXPIRED', 'The payment retry window has expired');
    return (result as any).checkout ?? result;
  }

  private async releaseLockedReservation(client: PoolClient, checkout: any) {
    const updated = await client.query(`UPDATE inventory SET reserved=reserved-$1
      WHERE product_id=$2 AND location_id=$3 AND reserved >= $1 RETURNING *`, [checkout.quantity,checkout.product_id,checkout.location_id]);
    if (!updated.rows[0]) throw conflict('RESERVATION_INCONSISTENT', 'Reservation could not be released safely');
  }

  async expireAbandoned() {
    return this.db.transaction(async (client) => {
      const expired = await client.query(`SELECT * FROM checkouts WHERE status='ABANDONED' AND expires_at <= NOW() ORDER BY id FOR UPDATE`);
      const items = [];
      for (const checkout of expired.rows) {
        await this.releaseLockedReservation(client, checkout);
        const { rows } = await client.query(`UPDATE checkouts SET status='EXPIRED', updated_at=NOW() WHERE id=$1 RETURNING *`, [checkout.id]);
        items.push(rows[0]);
      }
      return { expired: items.length, items };
    });
  }
}
