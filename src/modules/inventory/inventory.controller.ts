import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { InventoryService } from './inventory.service';
import { AddInventoryDto } from './dto';

@Controller('inventory')
export class InventoryController {
  constructor(private readonly service: InventoryService) {}

  @Post()
  add(@Body() dto: AddInventoryDto) {
    return this.service.add(dto);
  }

  @Get('locations/:locationId')
  byLocation(@Param('locationId') locationId: string) {
    return this.service.byLocation(locationId);
  }
}
