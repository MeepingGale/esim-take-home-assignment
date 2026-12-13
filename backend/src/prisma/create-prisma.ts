import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";

/** Single source of the pg adapter options; PrismaService (which must extend PrismaClient) reuses it. */
export function createPrismaAdapter(url: string): PrismaPg {
  return new PrismaPg({ connectionString: url, max: 20, connectionTimeoutMillis: 5000 });
}

export function createPrismaClient(url: string): PrismaClient {
  return new PrismaClient({ adapter: createPrismaAdapter(url) });
}
