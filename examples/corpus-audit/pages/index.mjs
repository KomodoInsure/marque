// Every page of the corpus. The companies are fictional and the markup is
// written by hand after what each stack really sends.
//
// A page is a plain object:
//   id, stack, url, html
//   decision   why core keeps the original ("html_shell"...), when it should
//   markdown   why the Markdown falls back to compact HTML, when it should
//   facts      text a reader must find in the compact HTML and in the Markdown
//   lines      text the Markdown must have exactly, syntax included
//   forbid     text that neither format may show
//   links      links that both formats must keep
//   actions    endpoints of the forms a reader can submit
//   rejected   why core refuses the page's other visible forms, in page order
//   findings   the review findings `marque check` should report. Any other is noise
//   gaps       { text, why }: facts known to be lost, each with its reason
import commerce from "./commerce.mjs";
import docs from "./docs.mjs";
import edge from "./edge.mjs";
import framer from "./framer.mjs";
import next from "./next.mjs";

export const PAGES = Object.freeze([...next, ...framer, ...commerce, ...docs, ...edge]);
