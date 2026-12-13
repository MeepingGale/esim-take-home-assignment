import "reflect-metadata";
import "dotenv/config";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import { APP_CONFIG } from "./common/tokens.js";
import type { AppConfig } from "./config/app-config.js";

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.port, "0.0.0.0");
}

void bootstrap();
