import { RefundValidUserController } from './refund-valid-user.controller';
import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { OrderUpdatesModule } from './modules/order-updates/order-updates.module';
import { OrderPersistenceModule } from './order-persistence.module';
import { OrderListPresenter } from './responses/order-list.presenter';
import { OrderResponsePresenter } from './responses/order-response.presenter';
import { StorePosPaymentsController } from './store-pos-payments.controller';
import { CompletedOrdersController } from './completed-orders.controller';
import { CompletedOrderPresenter } from './responses/completed-order.presenter';
import { RefundAmountController } from './refund-amount.controller';
import { RefundAmountService } from './refund-amount.service';
import { FullOrderRefundController } from './full-order-refund.controller';
import { FullOrderRefundService } from './full-order-refund.service';
import { PartialOrderRefundController } from './partial-order-refund.controller';
import { PartialOrderRefundService } from './partial-order-refund.service';
import { OrderWebsiteSyncService } from './website-sync/order-website-sync.service';
import { LoyaltyModule } from './loyalty/loyalty.module';
import { CreatePaymentController } from './payments/create-payment.controller';
import { CreatePaymentService } from './payments/create-payment.service';
import { PaymentGatewayClient } from './payments/payment-gateway.client';
import { PayLaterConnectorController, PayLaterController } from './pay-later.controller';
import { VoidPaymentController } from './payments/void-payment.controller';
import { VoidPaymentService } from './payments/void-payment.service';
import { FnbModule } from './fnb/fnb.module';

@Module({
  imports: [OrderPersistenceModule, OrderUpdatesModule, LoyaltyModule, FnbModule],
  // Register fixed order paths before AppController's dynamic GET /:id route.
  controllers: [CompletedOrdersController, RefundValidUserController, RefundAmountController, FullOrderRefundController, PartialOrderRefundController, CreatePaymentController, VoidPaymentController, AppController, StorePosPaymentsController, PayLaterController, PayLaterConnectorController],
  providers: [OrderResponsePresenter, OrderListPresenter, CompletedOrderPresenter, RefundAmountService, FullOrderRefundService, PartialOrderRefundService, OrderWebsiteSyncService, CreatePaymentService, VoidPaymentService, PaymentGatewayClient],
})
export class AppModule {}
