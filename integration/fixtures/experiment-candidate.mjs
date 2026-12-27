// Candidate arm: serves the same site through Marque core.optimize with a
// configured read-only lookup and earlier owner-approval copy.
import { createExperimentSite } from "./experiment-site.mjs";

export default createExperimentSite({ optimizePages: true, earlyApproval: true });
