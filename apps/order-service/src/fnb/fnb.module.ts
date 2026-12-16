import { OrderListPresenter } from '../responses/order-list.presenter';
import { Module } from '@nestjs/common';
import { OrderPersistenceModule } from '../order-persistence.module';
import { FnbOrderRepository } from './fnb-order.repository';
import { FnbOrdersService } from './fnb-orders.service';
import { FnbOrdersController } from './fnb-orders.controller';

@Module({
    imports: [OrderPersistenceModule],
    controllers: [FnbOrdersController],
    providers: [FnbOrderRepository, FnbOrdersService, OrderListPresenter],
})
export class FnbModule {}