import { Module } from "@nestjs/common";
import { MockMarketplaceStore } from "./mock-marketplace.store.js";

/** Owns the one store shared by the mock APIs and the simulator. */
@Module({ providers: [MockMarketplaceStore], exports: [MockMarketplaceStore] })
export class MockMarketplaceModule {}
