import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../common/database.service';
import { notFound } from '../../common/http-error';

@Injectable()
export class LocationsService {
  constructor(private readonly db: DatabaseService) {}
  async create(dto: {name:string;city:string;state:string;priority:number;servicePincodes:string[];active:boolean}) {
    const { rows } = await this.db.query(`INSERT INTO locations(name,city,state,priority,service_pincodes,active)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [dto.name,dto.city,dto.state,dto.priority,dto.servicePincodes,dto.active]);
    return rows[0];
  }
  async get(id: string) {
    const { rows } = await this.db.query('SELECT * FROM locations WHERE id=$1', [id]);
    if (!rows[0]) throw notFound('Location not found');
    return rows[0];
  }
}
