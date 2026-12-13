import { Module } from "@nestjs/common";
import { DeliveryModule } from "../delivery/delivery.module.js";
import { OrdersModule } from "../orders/orders.module.js";
import { RefundsModule } from "../refunds/refunds.module.js";
import { ProviderEventsService } from "./provider-events.service.js";
import { ProviderWebhookController } from "./provider-webhook.controller.js";
import { ReconcileService } from "./reconcile.service.js";

@Module({
  imports: [OrdersModule, RefundsModule, DeliveryModule],
  controllers: [ProviderWebhookController],
  providers: [ProviderEventsService, ReconcileService],
  exports: [ProviderEventsService, ReconcileService],
})
export class IssuanceModule {}
