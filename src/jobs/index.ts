import type { JobHandler } from "../core/types.js";
import { relearnMapHandler } from "./relearn-map.js";

export { relearnMapHandler } from "./relearn-map.js";

export const handlers: JobHandler[] = [relearnMapHandler];
