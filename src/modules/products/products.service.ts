import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../common/database.service';
import { notFound } from '../../common/http-error';

@Injectable()
export class ProductsService {
  constructor(private readonly db: DatabaseService) {}
  async create(name: string) {
    const { rows } = await this.db.query('INSERT INTO products(name) VALUES($1) RETURNING *', [name]);
    return rows[0];
  }
  async get(id: string) {
    const { rows } = await this.db.query('SELECT * FROM products WHERE id=$1', [id]);
    if (!rows[0]) throw notFound('Product not found');
    return rows[0];
  }
  async availability(id: string) {
    await this.get(id);
    const { rows } = await this.db.query(`
      SELECT COALESCE(SUM(stock),0)::int AS stock,
             COALESCE(SUM(reserved),0)::int AS reserved,
             COALESCE(SUM(sold),0)::int AS sold,
             COALESCE(SUM(stock - reserved),0)::int AS available
      FROM inventory i JOIN locations l ON l.id=i.location_id
      WHERE i.product_id=$1 AND l.active=true`, [id]);
    return { productId: id, ...rows[0] };
  }
}
