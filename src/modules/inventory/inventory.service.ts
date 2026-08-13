import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../common/database.service';
import { conflict, notFound } from '../../common/http-error';

@Injectable()
export class InventoryService {
  constructor(private readonly db: DatabaseService) {}

  async add(dto: { productId: string; locationId: string; stock: number }) {
    const exists = await this.db.query('SELECT 1 FROM products WHERE id=$1 UNION ALL SELECT 1 FROM locations WHERE id=$2', [dto.productId, dto.locationId]);
    if (exists.rows.length < 2) throw notFound('Product or location not found');

    const { rows } = await this.db.query(
      `INSERT INTO inventory(product_id,location_id,stock) VALUES($1,$2,$3)
        ON CONFLICT(product_id,location_id) DO UPDATE SET stock=EXCLUDED.stock
        WHERE inventory.reserved <= EXCLUDED.stock
        RETURNING product_id,location_id,stock,reserved,sold,(stock-reserved)::int AS available`,
      [dto.productId, dto.locationId, dto.stock],
    );

    if (!rows[0]) throw conflict('STOCK_BELOW_COMMITTED', 'New stock cannot be below currently reserved units');
    return rows[0];
  }

  async byLocation(locationId: string) {
    const location = await this.db.query('SELECT id FROM locations WHERE id=$1', [locationId]);
    if (!location.rows[0]) throw notFound('Location not found');

    const { rows } = await this.db.query(
      `SELECT i.product_id AS "productId", p.name AS "productName", i.stock, i.reserved, i.sold,
      (i.stock-i.reserved)::int AS available FROM inventory i JOIN products p ON p.id=i.product_id WHERE i.location_id=$1 ORDER BY p.name`,
      [locationId],
    );
    return { locationId, items: rows };
  }
}
