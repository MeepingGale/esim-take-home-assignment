import { BadRequestException, Controller, Get, Query, UseGuards } from "@nestjs/common";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import type { Channel } from "../generated/prisma/enums.js";
import { ListingsService } from "./listings.service.js";

const CHANNELS = ["WEBSITE", "SHOPEE", "LAZADA"];

function channelOf(channel: string | undefined): Channel {
  if (!channel || !CHANNELS.includes(channel)) throw new BadRequestException("channel must be WEBSITE, SHOPEE or LAZADA");
  return channel as Channel;
}

@Controller()
export class ListingsController {
  constructor(private readonly listings: ListingsService) {}

  @Get("shop/listings")
  shop() {
    return this.listings.shopListings();
  }

  @Get("admin/listings")
  @UseGuards(AdminKeyGuard)
  admin(@Query("channel") channel?: string) {
    return this.listings.adminListings(channelOf(channel));
  }

  /** `{ channel, placed, dropped, unassigned }`: a sibling of /admin/listings, whose response stays the plain listing array. */
  @Get("admin/listings/coverage")
  @UseGuards(AdminKeyGuard)
  coverage(@Query("channel") channel?: string) {
    return this.listings.coverage(channelOf(channel));
  }
}
