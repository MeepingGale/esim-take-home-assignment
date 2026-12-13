import { Module } from "@nestjs/common";
import { PricingModule } from "../pricing/pricing.module.js";
import { CatalogueController } from "./catalogue.controller.js";
import { CatalogueService } from "./catalogue.service.js";

/** The provider client comes from the global ProviderModule; Pricing never imports Catalogue. */
@Module({ imports: [PricingModule], controllers: [CatalogueController], providers: [CatalogueService], exports: [CatalogueService] })
export class CatalogueModule {}
