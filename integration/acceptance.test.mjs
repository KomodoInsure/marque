// Runs the shared acceptance suite against the smallest possible adapter built on
// the real core (core/index.mjs): fetch upstream, then let core decide.
import { registerAcceptanceSuite } from "./acceptance/harness.mjs";
import { ENROLLED_PATHS } from "./site/origin.mjs";
import * as core from "../core/index.mjs";

const createHandler = (upstream) => async (request) =>
  core.optimize(request, await upstream(request), ENROLLED_PATHS);

registerAcceptanceSuite({ name: "core", createHandler, core });
