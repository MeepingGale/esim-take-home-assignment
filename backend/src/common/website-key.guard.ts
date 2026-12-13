import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import type { AppConfig } from "../config/app-config.js";
import { keyMatches } from "./admin-key.guard.js";
import { APP_CONFIG } from "./tokens.js";

/** `POST /orders` is called by the shop's backend after payment capture; header `x-website-key` proves it. */
@Injectable()
export class WebsiteKeyGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (keyMatches(ctx.switchToHttp().getRequest<Request>().header("x-website-key"), this.config.websiteApiKey)) return true;
    throw new UnauthorizedException();
  }
}
