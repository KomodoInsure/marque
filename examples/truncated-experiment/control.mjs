// Control arm: serves the raw unmodified public pages from site.mjs.
import { createTruncatedExperimentSite } from "./site.mjs";

export default createTruncatedExperimentSite({ mode: "control" });
