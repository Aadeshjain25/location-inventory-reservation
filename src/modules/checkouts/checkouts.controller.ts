import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { CheckoutsService } from './checkouts.service';
import { StartCheckoutDto } from './dto';

@Controller('checkouts')
export class CheckoutsController {
  constructor(private readonly service: CheckoutsService) {}

  @Post()
  async start(@Body() dto: StartCheckoutDto) {
    const result = await this.service.start(dto);
    return result.checkout;
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Post(':id/payment/success')
  success(@Param('id') id: string) {
    return this.service.outcome(id, 'success');
  }

  @Post(':id/payment/failed')
  failed(@Param('id') id: string) {
    return this.service.outcome(id, 'failed');
  }

  @Post(':id/payment/abandoned')
  abandoned(@Param('id') id: string) {
    return this.service.outcome(id, 'abandoned');
  }

  @Post('/expire')
  expire() {
    return this.service.expireAbandoned();
  }
}
