-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DAILY_PACK', 'DATA_PACK');

-- CreateEnum
CREATE TYPE "ListingStatus" AS ENUM ('DRAFT', 'LIVE', 'DELISTED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('RECEIVED', 'FULFILLING', 'COMPLETED', 'PARTIALLY_FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "UnitStatus" AS ENUM ('PENDING', 'SUBMITTING', 'AWAITING_ISSUE', 'ISSUED', 'DELIVERED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "AttemptStatus" AS ENUM ('SENT', 'ACCEPTED', 'FAILED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'COMPLETED', 'REJECTED');

-- CreateEnum
CREATE TYPE "RefundCase" AS ENUM ('BEFORE_ACTIVATION', 'AFTER_USE', 'PROVIDER_FAILURE');

-- CreateEnum
CREATE TYPE "EventSource" AS ENUM ('PROVIDER', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "SettlementSource" AS ENUM ('SHOPEE_ESCROW', 'LAZADA_FINANCE');

-- CreateTable
CREATE TABLE "PricingConfig" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "markup" DECIMAL(8,4) NOT NULL,
    "fxUsdMyr" DECIMAL(18,8) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PricingConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Destination" (
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT[],

    CONSTRAINT "Destination_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "productCode" TEXT NOT NULL,
    "destinationKey" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "name" TEXT NOT NULL,
    "allowanceLabel" TEXT NOT NULL,
    "allowanceRank" INTEGER NOT NULL,
    "usageDays" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "netPriceUsd" DECIMAL(28,2) NOT NULL,
    "onSale" BOOLEAN NOT NULL DEFAULT true,
    "cardType" TEXT,
    "periodType" INTEGER,
    "raw" JSONB NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("productCode")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "destinationKey" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier2Name" TEXT NOT NULL,
    "status" "ListingStatus" NOT NULL DEFAULT 'DRAFT',
    "externalItemId" TEXT,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Variation" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "productCode" TEXT NOT NULL,
    "tier1Value" TEXT NOT NULL,
    "tier2Value" TEXT NOT NULL,
    "externalSkuId" TEXT,
    "priceMyr" DECIMAL(12,2) NOT NULL,
    "priceOverrideMyr" DECIMAL(12,2),
    "pushedPriceMyr" DECIMAL(12,2),
    "pushError" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "Variation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "accessToken" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'RECEIVED',
    "buyerEmail" TEXT,
    "buyerName" TEXT,
    "buyerRef" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'MYR',
    "totalPaidMyr" DECIMAL(12,2) NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "raw" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "externalLineId" TEXT NOT NULL,
    "variationId" TEXT,
    "productCode" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceMyr" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "status" "UnitStatus" NOT NULL DEFAULT 'PENDING',
    "productCode" TEXT NOT NULL,
    "costUsd" DECIMAL(28,2) NOT NULL,
    "fxUsdMyr" DECIMAL(18,8) NOT NULL,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "holdReason" TEXT,
    "refundHold" BOOLEAN NOT NULL DEFAULT false,
    "providerOrderNo" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "latestActivationTime" TIMESTAMP(3),
    "providerOrderStatus" TEXT,
    "providerStatusAt" TIMESTAMP(3),
    "profileState" TEXT,
    "profileStateAt" TIMESTAMP(3),
    "issuedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),

    CONSTRAINT "EsimUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseAttempt" (
    "id" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "status" "AttemptStatus" NOT NULL DEFAULT 'SENT',
    "providerOrderNo" TEXT,
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalRefundId" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL,
    "refundCase" "RefundCase" NOT NULL,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "raw" JSONB NOT NULL,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundUnit" (
    "id" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "buyerAmountMyr" DECIMAL(12,2) NOT NULL,
    "providerCreditUsd" DECIMAL(28,2),
    "providerCreditAt" TIMESTAMP(3),
    "providerCreditBy" TEXT,
    "usageAtRefund" TEXT,
    "terminateResult" TEXT,

    CONSTRAINT "RefundUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementLine" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "source" "SettlementSource" NOT NULL,
    "externalRef" TEXT NOT NULL,
    "feeName" TEXT NOT NULL,
    "amountMyr" DECIMAL(12,2) NOT NULL,
    "final" BOOLEAN NOT NULL,
    "raw" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SettlementLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" TEXT NOT NULL,
    "source" "EventSource" NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signatureValid" BOOLEAN NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,

    CONSTRAINT "InboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationKey_productType_idx" ON "ProviderProduct"("destinationKey", "productType");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_title_key" ON "Listing"("channel", "title");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_productCode_key" ON "Variation"("channel", "productCode");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_listingId_tier1Value_tier2Value_key" ON "Variation"("listingId", "tier1Value", "tier2Value");

-- CreateIndex
CREATE UNIQUE INDEX "Order_accessToken_key" ON "Order"("accessToken");

-- CreateIndex
CREATE INDEX "Order_paidAt_idx" ON "Order"("paidAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_externalLineId_key" ON "OrderItem"("orderId", "externalLineId");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_providerOrderNo_key" ON "EsimUnit"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_iccid_key" ON "EsimUnit"("iccid");

-- CreateIndex
CREATE INDEX "EsimUnit_status_nextAttemptAt_idx" ON "EsimUnit"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_idempotencyKey_key" ON "PurchaseAttempt"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_channelOrderNo_key" ON "PurchaseAttempt"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_unitId_attemptNo_key" ON "PurchaseAttempt"("unitId", "attemptNo");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_externalRefundId_key" ON "Refund"("channel", "externalRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundUnit_unitId_key" ON "RefundUnit"("unitId");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementLine_source_externalRef_key" ON "SettlementLine"("source", "externalRef");

-- CreateIndex
CREATE INDEX "InboundEvent_processedAt_idx" ON "InboundEvent"("processedAt");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_source_dedupeKey_key" ON "InboundEvent"("source", "dedupeKey");

-- AddForeignKey
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_destinationKey_fkey" FOREIGN KEY ("destinationKey") REFERENCES "Destination"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_destinationKey_fkey" FOREIGN KEY ("destinationKey") REFERENCES "Destination"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_productCode_fkey" FOREIGN KEY ("productCode") REFERENCES "ProviderProduct"("productCode") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "Variation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseAttempt" ADD CONSTRAINT "PurchaseAttempt_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundUnit" ADD CONSTRAINT "RefundUnit_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundUnit" ADD CONSTRAINT "RefundUnit_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementLine" ADD CONSTRAINT "SettlementLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
