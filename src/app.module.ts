import { Module } from '@nestjs/common';
import { DatabaseModule } from './common/database.module';
import { ProductsModule } from './modules/products/products.module';
import { LocationsModule } from './modules/locations/locations.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { CheckoutsModule } from './modules/checkouts/checkouts.module';
import { HealthController } from './health.controller';

@Module({ controllers: [HealthController], imports: [DatabaseModule, ProductsModule, LocationsModule, InventoryModule, CheckoutsModule] })
export class AppModule {}
