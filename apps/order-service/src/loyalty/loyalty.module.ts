import { Module } from '@nestjs/common';
import { OrderPersistenceModule } from '../order-persistence.module';
import { LoyaltyController } from './loyalty.controller';
import { LoyaltyRepository } from './loyalty.repository';
import { LoyaltyService } from './loyalty.service';
import { PayLaterCustomerRepository } from '../pay-later-customer.repository';

@Module({
  imports: [OrderPersistenceModule],
  controllers: [LoyaltyController],
  providers: [LoyaltyRepository, LoyaltyService, PayLaterCustomerRepository],
  exports: [LoyaltyService, PayLaterCustomerRepository],
})
export class LoyaltyModule {}
