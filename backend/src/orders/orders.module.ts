import { Module } from "@nestjs/common";
import { RefundsModule } from "../refunds/refunds.module.js";
import { OrdersController } from "./orders.controller.js";
import { OrdersService } from "./orders.service.js";
import { PurchaseService } from "./purchase.service.js";

@Module({
  imports: [RefundsModule],
  controllers: [OrdersController],
  providers: [OrdersService, PurchaseService],
  exports: [OrdersService, PurchaseService],
})
export class OrdersModule {}
