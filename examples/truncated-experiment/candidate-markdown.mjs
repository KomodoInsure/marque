// Candidate arm (Markdown): wraps site.mjs in Marque's core.optimize() with
// markdown: true and configured read-only GET actions.
import { createTruncatedExperimentSite } from "./site.mjs";

export default createTruncatedExperimentSite({ mode: "markdown" });
