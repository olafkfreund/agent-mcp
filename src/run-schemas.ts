import { z } from "zod";

export const waitSeconds = z.number().min(0).max(50);
