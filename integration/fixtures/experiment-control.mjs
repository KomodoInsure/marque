// Control arm: serves the raw public pages using the shared ground truth and
// transaction boundary in experiment-site.mjs.
import { createExperimentSite } from "./experiment-site.mjs";

export default createExperimentSite({ optimizePages: false, earlyApproval: false });
