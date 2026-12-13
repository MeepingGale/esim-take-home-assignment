import { Controller, HttpCode, Post, UseGuards } from "@nestjs/common";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import { CatalogueService } from "./catalogue.service.js";

@Controller("admin/catalogue")
@UseGuards(AdminKeyGuard)
export class CatalogueController {
  constructor(private readonly catalogue: CatalogueService) {}

  /** Re-sync now (the worker also runs it every CATALOGUE_SYNC_INTERVAL_MS). */
  @Post("sync")
  @HttpCode(200)
  sync() {
    return this.catalogue.syncFromProvider();
  }
}
