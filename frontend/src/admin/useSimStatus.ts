import { useQuery } from "@tanstack/react-query";
import { ApiError } from "../api";
import { aGet } from "./call";
import type { SimStatus } from "./types";

/** The simulator's set-up, or null when it is disabled (the route answers 404). */
export function useSimStatus() {
  return useQuery({
    queryKey: ["sim-status"],
    queryFn: async () => {
      try {
        return await aGet<SimStatus>("/admin/simulate/status");
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
}
