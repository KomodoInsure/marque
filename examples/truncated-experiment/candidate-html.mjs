// Candidate arm (Compact HTML): wraps site.mjs in Marque's core.optimize()
// with Compact HTML (markdown: false) and configured read-only GET actions.
import { createTruncatedExperimentSite } from "./site.mjs";

export default createTruncatedExperimentSite({ mode: "html" });
